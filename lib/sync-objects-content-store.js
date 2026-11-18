'use strict';

// Private staging of already sealed object bytes, never original business
// files. A hash-complete object is NOT an AEAD/recipe authenticated body.
const fs = require('node:fs/promises'), path = require('node:path');
const {createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID} = require('node:crypto');
const {setImmediate: yieldIO} = require('node:timers/promises');
const d = require('./sync-objects-dto'), {p} = d;
const FRAME = 65536, MAX = 266264;
async function syncDir(dir) { const f = await fs.open(dir, 'r'); try { await f.sync(); } finally { await f.close(); } }
async function mkdir(dir) {
  try { await fs.mkdir(dir, {mode: 0o700}); await syncDir(path.dirname(dir)); }
  catch (e) { if (e.code === 'ENOENT') { await mkdir(path.dirname(dir)); await mkdir(dir); } else if (e.code !== 'EEXIST') throw e; }
}
function storageContext({root, accountId, scope, mode, authBinding, localKey}) {
  p.hexBytes(accountId, 16); p.scope(scope);
  if (!['hybrid', 'cloud'].includes(mode)) p.fail('invalid_mode');
  if (!authBinding || authBinding.accountId !== accountId) p.fail('scope_mismatch');
  p.exact(authBinding, ['backend', 'accountId', 'deviceId', 'scope', 'legacyDeviceId', 'libraryEpoch', 'contentGeneration']);
  require('./sync-objects-http').isolatedURL(authBinding.backend); p.hexBytes(authBinding.deviceId, 16);
  require('./sync-objects-http').legacyDeviceId(authBinding.legacyDeviceId);
  d.sameScope(authBinding.scope, scope);
  if (!Buffer.isBuffer(localKey) || localKey.length !== 32 || typeof root !== 'string') p.fail('invalid_schema');
  return p.clone({accountId, scope, mode, authBinding});
}
class ContentStore {
  #key; #context;
  constructor({root, accountId, scope, mode, authBinding, localKey, checkIdentity = () => {}, fault = () => {}}) {
    this.#context = storageContext({root, accountId, scope, mode, authBinding, localKey});
    if (mode !== 'hybrid') p.fail('feature_disabled'); // cloud ordinary bodies are memory-only
    this.#key = Buffer.from(localKey);
    this.dir = path.join(path.resolve(root), 'sync-objects-content', p.hash(p.jb(this.#context)));
    this.checkIdentity = checkIdentity; this.fault = fault;
    this.stats = {fileReads: 0, readBytes: 0, fileWrites: 0, writtenBytes: 0, checkpoints: 0, hashBytes: 0, bridgeCalls: 0};
  }
  object(oid, totalBytes) {
    this.checkIdentity(); d.oid(oid, 'blob|recipe');
    if (p.uint(totalBytes, MAX) < 1) p.fail('invalid_schema');
    return path.join(this.dir, p.hash(p.jb([oid, totalBytes])));
  }
  async read(file, max) {
    let f; try {
      f = await fs.open(file, 'r'); if ((await f.stat()).size > max) p.fail('object_too_large');
      const bytes = await f.readFile(); if (bytes.length > max) p.fail('object_too_large');
      this.stats.fileReads++; this.stats.readBytes += bytes.length; return bytes;
    } catch (e) { if (e.code === 'ENOENT') return null; throw e; } finally { await f?.close(); }
  }
  aad(oid, totalBytes, name) { return Buffer.from(p.jb([this.#context, oid, totalBytes, name])); }
  seal(value, aad) {
    const nonce = randomBytes(12), c = createCipheriv('aes-256-gcm', this.#key, nonce); c.setAAD(aad);
    const cipher = Buffer.concat([c.update(p.jb(value)), c.final()]); return Buffer.concat([nonce, c.getAuthTag(), cipher]);
  }
  unseal(raw, aad) {
    try {
      const c = createDecipheriv('aes-256-gcm', this.#key, raw.subarray(0, 12)); c.setAAD(aad); c.setAuthTag(raw.subarray(12, 28));
      const value = require('./sync-v2/envelope').parse(Buffer.concat([c.update(raw.subarray(28)), c.final()]));
      return value;
    } catch { p.fail('checkpoint_invalid'); }
  }
  async record(dir, oid, totalBytes, name) {
    const raw = await this.read(path.join(dir, name), 4096);
    return raw === null ? null : this.unseal(raw, this.aad(oid, totalBytes, name));
  }
  async publish(file, raw, same) {
    this.checkIdentity(); const temp = file + '.' + randomUUID() + '.next';
    const f = await fs.open(temp, 'wx', 0o600);
    try { await f.writeFile(raw); await f.sync(); this.stats.fileWrites++; this.stats.writtenBytes += raw.length; }
    finally { await f.close(); }
    try {
      this.checkIdentity();
      try { await fs.link(temp, file); }
      catch (e) { if (e.code !== 'EEXIST') throw e; if (!await same()) p.fail('part_conflict'); }
      await syncDir(path.dirname(file));
    } finally { await fs.unlink(temp); }
  }
  async publishRecord(dir, oid, totalBytes, name, value) {
    const aad = this.aad(oid, totalBytes, name);
    await this.publish(path.join(dir, name), this.seal(value, aad), async () =>
      p.canonical(await this.record(dir, oid, totalBytes, name)) === p.canonical(value));
  }
  async status(oid, totalBytes) {
    const dir = this.object(oid, totalBytes); let durableOffset = 0;
    for (let offset = 0; offset < totalBytes; offset += FRAME) {
      const record = await this.record(dir, oid, totalBytes, `${offset}.ack`); if (record === null) break;
      p.exact(record, ['offset', 'length', 'sha256']); p.hexBytes(record.sha256, 32);
      if (record.offset !== offset || record.length !== Math.min(FRAME, totalBytes - offset)) p.fail('checkpoint_invalid');
      durableOffset += record.length;
    }
    const hashed = await this.record(dir, oid, totalBytes, 'hashed');
    if (hashed !== null && (durableOffset !== totalBytes || p.canonical(hashed) !== p.canonical({oid, totalBytes}))) p.fail('checkpoint_invalid');
    this.checkIdentity(); return {oid, totalBytes, durableOffset, hashComplete: hashed !== null, authenticated: false};
  }
  async append(oid, totalBytes, offset, bytes) {
    const dir = this.object(oid, totalBytes), state = await this.status(oid, totalBytes);
    if (offset !== state.durableOffset) p.fail('offset_conflict');
    if (!Buffer.isBuffer(bytes) || offset % FRAME || bytes.length !== Math.min(FRAME, totalBytes - offset) || bytes.length < 1) p.fail('invalid_schema');
    await mkdir(dir); const file = path.join(dir, `${offset}.frame`);
    await this.publish(file, bytes, async () => (await this.read(file, FRAME))?.equals(bytes));
    await this.fault('after-frame-fsync'); this.checkIdentity();
    const record = {offset, length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')};
    await this.publishRecord(dir, oid, totalBytes, `${offset}.ack`, record);
    this.stats.checkpoints++; await this.fault('after-checkpoint');
    await yieldIO(); return offset + bytes.length;
  }
  async discard(oid, totalBytes) {
    const dir = this.object(oid, totalBytes);
    // Rename first: a crash during cleanup cannot restore a poisoned cursor.
    // This namespace contains derived staging only, never original bodies.
    const quarantine = dir + '.' + randomUUID() + '.bad';
    try { await fs.rename(dir, quarantine); }
    catch (e) { if (e.code === 'ENOENT') return; throw e; }
    await syncDir(this.dir);
    await fs.rm(quarantine, {recursive: true, force: true}); await syncDir(this.dir);
  }
  async verifyHash(oid, totalBytes) {
    try { return await this.verifyStagedHash(oid, totalBytes); }
    catch (error) {
      if (error.code === 'hash_mismatch') await this.discard(oid, totalBytes);
      throw error;
    }
  }
  async verifyStagedHash(oid, totalBytes) {
    const dir = this.object(oid, totalBytes), state = await this.status(oid, totalBytes);
    if (state.hashComplete) return state;
    if (state.durableOffset !== totalBytes) p.fail('closure_incomplete');
    const hash = createHash('sha256');
    for (let offset = 0; offset < totalBytes; offset += FRAME) {
      const ack = await this.record(dir, oid, totalBytes, `${offset}.ack`), bytes = await this.read(path.join(dir, `${offset}.frame`), FRAME);
      if (!bytes || bytes.length !== ack.length || createHash('sha256').update(bytes).digest('hex') !== ack.sha256) p.fail('hash_mismatch');
      hash.update(bytes); this.stats.hashBytes += bytes.length; await yieldIO(); this.checkIdentity();
    }
    if (oid !== oid.split(':')[0] + ':sha256:' + hash.digest('hex')) p.fail('hash_mismatch');
    await this.fault('after-hash');
    await this.publishRecord(dir, oid, totalBytes, 'hashed', {oid, totalBytes});
    return {...state, hashComplete: true};
  }
}
module.exports = {ContentStore, FRAME, MAX, storageContext};
