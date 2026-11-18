'use strict';
const fs = require('node:fs'), path = require('node:path');
const {randomBytes, createCipheriv, createDecipheriv, hkdfSync} = require('node:crypto');
const storage = require('./storage'), scope = require('./cloud-scope'), p = require('./sync-v2/primitives');
const same = (a, b) => p.canonical(a) === p.canonical(b);
const file = userId => scope.keys(userId) + '/sync-v2-identity.json';
function read(userId) { return storage.readJSON(file(userId), null); }
function pinOf(repo) {
  return {descriptorOid: repo.descriptorOid, idKeyCommitment: repo.descriptor.body.idKeyCommitment,
    wrappingKeyVersion: repo.descriptor.body.wrappingKeyVersion, scope: p.clone(repo.scope)};
}
function checkPin(saved, pin) {
  if (saved && !same(saved.header.pin, pin)) p.fail('descriptor_pin_conflict');
}
function localKey(key, header) {
  return Buffer.from(hkdfSync('sha256', key, p.jb(header.pin), Buffer.from('wrss.cli.sync-v2/identity-storage'), 32));
}
function install(userId, repo, idKey, wrapKey, check) {
  check(); const old = read(userId), pin = pinOf(repo); checkPin(old, pin);
  const header = {version: 1, accountId: repo.descriptor.body.accountId, backend: scope.backend(), pin,
    deviceId: old?.header.deviceId || randomBytes(16).toString('hex')};
  const key = localKey(wrapKey, header), nonce = randomBytes(12); let ciphertext;
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce); cipher.setAAD(p.jb(header));
    ciphertext = Buffer.concat([cipher.update(idKey), cipher.final(), cipher.getAuthTag()]);
  } finally { key.fill(0); }
  const value = {header, nonce: nonce.toString('base64url'), ciphertext: ciphertext.toString('base64url')};
  // Identity and the complete pin share one atomic, fsynced account-key file.
  // No projection or business writer is held across the network.
  const target = storage.location(file(userId)), dir = path.dirname(target), temp = target + '.' + randomBytes(8).toString('hex') + '.tmp';
  fs.mkdirSync(dir, {recursive: true, mode: 0o700}); let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    check(); checkPin(read(userId), pin); fs.renameSync(temp, target);
    fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd);
  } finally { if (fd !== undefined) fs.closeSync(fd); fs.rmSync(temp, {force: true}); }
  return value;
}
function open(userId, wrapKey) {
  const saved = read(userId); if (!saved) p.fail('key_unavailable');
  const key = localKey(wrapKey, saved.header); let result;
  try {
    if (saved.header.backend !== scope.backend()) p.fail('scope_mismatch');
    const bytes = Buffer.from(saved.ciphertext, 'base64url'), cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(saved.nonce, 'base64url'));
    cipher.setAAD(p.jb(saved.header)); cipher.setAuthTag(bytes.subarray(-16));
    result = Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]);
    if (result.length !== 32) p.fail('invalid_schema'); return result;
  } catch { result?.fill(0); p.fail('authentication_required'); }
  finally { key.fill(0); }
}
module.exports = {file, read, pinOf, checkPin, install, open};
