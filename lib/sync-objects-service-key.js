'use strict';

// Account-scoped public trust pins live beside the CLI's existing identity
// files, outside mode namespaces. P2 has no overwrite or key rotation path.
const fs = require('node:fs'), path = require('node:path');
const {createPublicKey, randomUUID} = require('node:crypto');
const p = require('./sync-v2/primitives');
const changed = () => Object.assign(Error('云同步服务密钥变化，请更新应用'), {code: 'service_signing_key_changed', retryable: false});
function binding(value) {
  p.exact(value, ['receiptKeyId', 'receiptSigningPublicKey', 'algorithm']); p.hexBytes(value.receiptKeyId, 16);
  if (value.algorithm !== 'ES256') p.fail('invalid_schema');
  const der = Buffer.from(p.base64url(value.receiptSigningPublicKey));
  if (der.length > 256) p.fail('invalid_encoding');
  try {
    const key = createPublicKey({key: der, format: 'der', type: 'spki'});
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' || !key.export({type: 'spki', format: 'der'}).equals(der)) p.fail('invalid_encoding');
  } catch { p.fail('invalid_encoding'); }
  return p.clone(value);
}
function verifyServiceSignature(value, domain, body, signature) {
  binding(value);
  const key = createPublicKey({key: Buffer.from(p.base64url(value.receiptSigningPublicKey)), format: 'der', type: 'spki'}).export({format: 'jwk'});
  const sec1 = Buffer.concat([Buffer.from([4]), Buffer.from(p.base64url(key.x, 32)), Buffer.from(p.base64url(key.y, 32))]);
  return p.checkSignature(sec1.toString('hex'), p.signedMessage(domain, body), signature);
}
function verifyDeviceMapping(serviceKey, value, scope, domain = 'wrss.sync.v2/device-mapping') {
  p.exact(value, ['body', 'signature']);
  const m = value.body; p.exact(m, ['scope', 'deviceId', 'keyId', 'legacyDeviceId', 'approvalRevision']);
  p.scope(m.scope); p.scope(scope);
  if (p.canonical(m.scope) !== p.canonical(scope)) p.fail('scope_mismatch');
  p.hexBytes(m.deviceId, 16); p.hexBytes(m.keyId, 16); p.d64(m.approvalRevision);
  if (!p.text(m.legacyDeviceId, 1024).length) p.fail('invalid_schema');
  if (!verifyServiceSignature(serviceKey, domain, m, value.signature)) p.fail('signature_invalid');
  return true;
}
function syncDir(dir) { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function mkdir(dir) {
  if (fs.existsSync(dir)) return;
  mkdir(path.dirname(dir)); try { fs.mkdirSync(dir, {mode: 0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  syncDir(path.dirname(dir));
}
class ServiceKeyPins {
  #blocked = false;
  constructor({root = require('./storage').root, backend, accountId}) {
    p.hexBytes(accountId, 16); this.accountId = accountId; this.backend = backend;
    this.dir = path.join(path.resolve(root), 'keys', 'sync-objects-service', p.hash(p.jb([backend, accountId])));
    this.file = path.join(this.dir, 'pin.json'); this.stopped = path.join(this.dir, 'blocked');
  }
  read() {
    if (this.#blocked || fs.existsSync(this.stopped)) throw changed();
    let value;
    try {
      if (fs.statSync(this.file).size > 4096) p.fail('service_key_pin_invalid');
      value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) { if (e.code === 'ENOENT') return null; p.fail('service_key_pin_invalid'); }
    p.exact(value, ['version', 'backend', 'accountId', 'binding']);
    if (value.version !== 1 || value.backend !== this.backend || value.accountId !== this.accountId) p.fail('scope_mismatch');
    return binding(value.binding);
  }
  block() {
    this.#blocked = true;
    mkdir(this.dir);
    let fd;
    try { fd = fs.openSync(this.stopped, 'wx', 0o600); fs.writeFileSync(fd, 'service_signing_key_changed'); fs.fsyncSync(fd); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    syncDir(this.dir); throw changed();
  }
  assert(value) {
    const pinned = this.read();
    if (!pinned) p.fail('service_signing_key_unbound');
    if (p.canonical(pinned) !== p.canonical(value)) this.block();
    return pinned;
  }
  pin(value) {
    const existing = this.read();
    if (existing) return this.assert(value);
    value = binding(value); mkdir(this.dir);
    const temporary = path.join(this.dir, randomUUID() + '.next');
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, p.jb({version: 1, backend: this.backend, accountId: this.accountId, binding: value})); fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    try {
      // A hard link publishes complete bytes atomically without replacing a
      // winner from another CLI process. A mismatch latches the account closed.
      try { fs.linkSync(temporary, this.file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      syncDir(this.dir);
    } finally { fs.unlinkSync(temporary); syncDir(this.dir); }
    return this.assert(value);
  }
}
module.exports = {ServiceKeyPins, binding, changed, verifyServiceSignature, verifyDeviceMapping};
