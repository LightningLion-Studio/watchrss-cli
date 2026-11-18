'use strict';

// Explicit Node host ports for the fixed P3 protocol. No command startup hook,
// ordinary cloud-mode body cache, business apply or source replacement.
const fs = require('node:fs/promises'), path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setImmediate: yieldControl} = require('node:timers/promises');
const p = require('./sync-v2/primitives'), policy = require('./sync-v2/content-policy');
const MAX_BYTES = 1048576, MAX_ITEMS = 16;
const identities = new Map();
async function syncDir(dir) { const f = await fs.open(dir, 'r'); try { await f.sync(); } finally { await f.close(); } }
async function mkdir(dir) {
  try { await fs.mkdir(dir, {mode: 0o700}); await syncDir(path.dirname(dir)); }
  catch (e) { if (e.code === 'ENOENT') { await mkdir(path.dirname(dir)); await mkdir(dir); } else if (e.code !== 'EEXIST') throw e; }
}
class ContentFilePort {
  constructor(root, check = () => {}) {
    if (typeof root !== 'string' || !root) p.fail('invalid_schema');
    this.root = path.resolve(root); this.check = check;
    if (!identities.has(this.root)) identities.set(this.root, {});
    this.identity = identities.get(this.root); this.durability = 'host-fsync';
    this.stats = {reads: 0, readBytes: 0, writes: 0, writeBytes: 0, fsyncs: 0, bridgeCalls: 0};
  }
  location(file) {
    this.check(); const name = path.resolve(file);
    if (!name.startsWith(this.root + path.sep)) p.fail('invalid_storage_path');
    return name;
  }
  async mkdir(dir) { await mkdir(this.location(dir)); this.check(); }
  async read(file) {
    const name = this.location(file); let f;
    try {
      f = await fs.open(name, 'r'); if ((await f.stat()).size > MAX_BYTES) p.fail('object_too_large');
      const bytes = await f.readFile(); if (bytes.length > MAX_BYTES) p.fail('object_too_large');
      this.check(); this.stats.reads++; this.stats.readBytes += bytes.length; return new Uint8Array(bytes);
    } catch (e) { if (e.code === 'ENOENT') { this.stats.reads++; return null; } throw e; }
    finally { await f?.close(); }
  }
  async readBatch(names) {
    if (!Array.isArray(names) || names.length > MAX_ITEMS) p.fail('object_too_large');
    const result = []; let total = 0;
    for (const name of names) { const bytes = await this.read(name); total += bytes?.length || 0; if (total > MAX_BYTES) p.fail('object_too_large'); result.push(bytes); }
    return result;
  }
  async write(file, input) {
    if (!(input instanceof Uint8Array) || input.length > MAX_BYTES) p.fail('object_too_large');
    const name = this.location(file), bytes = Buffer.from(input); await mkdir(path.dirname(name));
    const temp = name + '.' + randomUUID() + '.next'; let f;
    try {
      f = await fs.open(temp, 'wx', 0o600); await f.writeFile(bytes); await f.sync(); this.stats.fsyncs++; await f.close(); f = null; this.check();
      if (/^(o-|f-)/.test(path.basename(name))) {
        try { await fs.link(temp, name); }
        catch (e) { if (e.code !== 'EEXIST') throw e; const existing = await this.read(name); if (!existing || !bytes.equals(Buffer.from(existing))) p.fail('part_conflict'); }
      } else await fs.rename(temp, name); // only encrypted derived checkpoints
      await syncDir(path.dirname(name)); this.stats.fsyncs++;
      this.stats.writes++; this.stats.writeBytes += bytes.length; this.check();
    } finally { await f?.close(); await fs.unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
  }
  async writeBatch(items) {
    if (!Array.isArray(items) || items.length > MAX_ITEMS || items.reduce((n, x) => n + (x.bytes?.length || 0), 0) > MAX_BYTES) p.fail('object_too_large');
    for (const item of items) await this.write(item.path, item.bytes);
  }
}
class CLIWindow {
  constructor({now = Date.now, signals = () => ({}), foreground = () => true} = {}) {
    this.now = now; this.signals = signals; this.foreground = foreground; this.started = now(); this.bytes = 0;
  }
  reason(bytes = 0) {
    if (!this.foreground()) return 'hidden';
    if (this.now() - this.started >= 290000 || this.bytes + bytes > 33554432) return 'budget';
    // Reuse the fixed predicate, which forces Bluetooth/local-route false.
    if (!policy.miniTransport(this.signals()).cloudAllowed) return 'conditions';
    return null;
  }
  check(bytes = 0) { const reason = this.reason(bytes); if (reason) throw Object.assign(Error(reason), {code: 'content_paused', reason}); }
  remaining() { return Math.max(1, 290000 - (this.now() - this.started)); }
}
function open(options = {}) {
  if (options.enabled !== true || options.cloudEnabled !== true || options.contentEnabled !== true) return {enabled: false};
  // A durable protocol worker is a hybrid facility. Cloud ordinary reads use
  // the existing readCloudObject memory path, never this persistent worker.
  if (options.mode !== 'hybrid') p.fail('feature_disabled');
  require('./sync-objects-http').isolatedURL(options.isolatedOrigin);
  if (typeof options.root !== 'string' || typeof options.transport !== 'function') p.fail('invalid_schema');
  if (typeof options.session !== 'function') p.fail('authentication_required');
  const {legacyIdentity} = require('./sync-v2/cloud'), identity = legacyIdentity(options.session());
  const check = () => { options.checkIdentity?.(); if (p.canonical(legacyIdentity(options.session())) !== p.canonical(identity)) p.fail('scope_mismatch'); };
  p.scope(options.scope); p.hexBytes(options.deviceId, 16);
  const root = options.root + '/cli-' + p.hash(p.jb({identity, scope: options.scope, deviceId: options.deviceId, mode: options.mode, origin: options.isolatedOrigin}));
  const port = options.port || new ContentFilePort(options.root, check);
  const result = require('./sync-v2/content').open({...options, root, port, WindowClass: CLIWindow, yieldControl: options.yieldControl || yieldControl});
  return {...result, port, businessApplied: false};
}
module.exports = {ContentFilePort, CLIWindow, open, MAX_BYTES, MAX_ITEMS};
