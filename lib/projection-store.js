'use strict';

// Node-local storage format only. Protocol derivation, merges, HeadPins and
// pendingChoice interpretation must come from a committed mini protocol port.
const fs = require('node:fs');
const path = require('node:path');
const {createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID} = require('node:crypto');
const MAX_D64 = 18446744073709551615n;
const MODES = ['hybrid', 'cloud'];
const LIMITS = Object.freeze({stateBytes: 1024 * 1024, pageBytes: 1024 * 1024, pageRows: 256});
const fail = code => { throw Object.assign(Error(code), {code}); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function d64(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > MAX_D64) fail('invalid_schema');
  return BigInt(value);
}
function nextD64(value) {
  const n = d64(value);
  if (n === MAX_D64) fail('counter_exhausted');
  return String(n + 1n);
}
function modeName(mode) { if (!MODES.includes(mode)) fail('invalid_mode'); return mode; }
function name(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_./-]{1,240}$/.test(value) || value.split('/').some(p => !p || p === '.' || p === '..')) fail('invalid_storage_path');
  return value;
}
function bindings(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || !Object.keys(value).length) fail('invalid_schema');
  const result = {};
  for (const key of Object.keys(value).sort()) {
    if (typeof value[key] !== 'string' || !value[key].length || value[key].length > 2048) fail('invalid_schema');
    result[key] = value[key];
  }
  return result;
}
function bindingDifferences(left, right) {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort().filter(k => left[k] !== right[k]);
}
function syncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function mkdirDurable(dir) {
  if (fs.existsSync(dir)) return;
  mkdirDurable(path.dirname(dir));
  try { fs.mkdirSync(dir, {mode: 0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  syncDir(path.dirname(dir));
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { if (e.code === 'ESRCH') return false; throw e; }
}
// A separate recovery lock serializes deletion of a dead writer's symlink.
// It too is recoverable, using another short recovery lock if its owner died.
// All contenders recheck the exact dead token while holding that lock. PID reuse
// fails closed (busy); it never authorizes removal of a live process's lock.
function acquire(file, depth = 0) {
  if (depth > 16) fail('projection_busy');
  const token = `${process.pid}:${randomUUID()}`;
  for (;;) {
    try {
      fs.symlinkSync(token, file);
      return () => { if (fs.readlinkSync(file) !== token) fail('projection_lock_lost'); fs.unlinkSync(file); };
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let prior;
    try { prior = fs.readlinkSync(file); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    const match = /^([1-9][0-9]*):[a-f0-9-]{36}$/.exec(prior);
    if (!match || alive(Number(match[1]))) fail('projection_busy');
    const release = acquire(file + '.reap', depth + 1);
    try {
      try { if (fs.readlinkSync(file) === prior) fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    } finally { release(); }
  }
}
function emptyMode() {
  return {localChangeRevision: '0', edits: [], queue: [], editBase: null, pendingChoice: null, cursor: null, checkpoints: {}};
}
function emptyState() {
  return {format: 1, stateVersion: '0', accountHead: null, authorPins: {}, modes: {hybrid: emptyMode(), cloud: emptyMode()}, files: {}};
}
function checkState(state) {
  if (state?.format !== 1) fail('invalid_projection_state');
  d64(state.stateVersion);
  if (!state.modes || !state.files || !state.authorPins) fail('invalid_projection_state');
  for (const mode of MODES) {
    const m = state.modes[mode];
    if (!m || !Array.isArray(m.edits) || !Array.isArray(m.queue) || !m.checkpoints) fail('invalid_projection_state');
    d64(m.localChangeRevision);
  }
}

class ProjectionStore {
  #key;
  #verified = new Set();
  #activeCache;
  #objects = new Map();
  #cacheBytes = 0;
  #stage;
  constructor({root = require('./storage').root, enabled = false, accountId, repoId, localLibraryId, key, paged = false, diskReserveBytes = 16 * 1024 * 1024, checkIdentity = () => {}, fault = () => {}} = {}) {
    this.enabled = enabled === true;
    this.stats = {reads: 0, writes: 0, readBytes: 0, writtenBytes: 0, commits: 0};
    this.fault = fault;
    this.paged = paged === true;
    this.checkIdentity = checkIdentity;
    if (!this.enabled) return;
    if (!Number.isSafeInteger(diskReserveBytes) || diskReserveBytes < 0) fail('invalid_schema');
    this.diskReserveBytes = diskReserveBytes;
    for (const id of [accountId, repoId, localLibraryId]) if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) fail('invalid_schema');
    this.accountId = accountId;
    if (!(key instanceof Uint8Array) || key.length !== 32) fail('projection_key_required');
    this.#key = Buffer.from(key);
    this.storageId = hash(json([accountId, repoId, localLibraryId]));
    this.dir = path.join(path.resolve(root), 'sync-objects-p1', this.storageId);
  }
  close() { this.#key?.fill(0); this.#key = undefined; this.#activeCache = undefined; this.#objects.clear(); this.#cacheBytes = 0; }
  #enabled() { if (!this.enabled) fail('projection_disabled'); if (!this.#key) fail('projection_key_required'); }
  #read(file, limit) {
    if (fs.statSync(file).size > limit) fail('object_too_large');
    const bytes = fs.readFileSync(file);
    this.stats.reads++; this.stats.readBytes += bytes.length;
    return bytes;
  }
  #seal(value, kind, logicalName, limit) {
    const bytes = json(value);
    if (bytes.length > limit) fail('object_too_large');
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(json(['wrss.cli.p1.local-storage', 1, this.storageId, kind, logicalName]));
    return Buffer.concat([Buffer.from('WLP1'), nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  }
  #open(bytes, kind, logicalName) {
    if (bytes.length < 32 || bytes.subarray(0, 4).toString() !== 'WLP1') fail('invalid_projection_state');
    const cipher = createDecipheriv('aes-256-gcm', this.#key, bytes.subarray(4, 16));
    cipher.setAAD(json(['wrss.cli.p1.local-storage', 1, this.storageId, kind, logicalName]));
    cipher.setAuthTag(bytes.subarray(-16));
    let plain;
    try { plain = Buffer.concat([cipher.update(bytes.subarray(16, -16)), cipher.final()]); } catch { fail('projection_authentication_failed'); }
    return JSON.parse(plain.toString('utf8'));
  }
  #stamp(file) { const s = fs.statSync(file, {bigint: true}); return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':'); }
  #object(kind, logicalName, ref) {
    if (!/^[a-f0-9]{64}$/.test(ref)) fail('invalid_projection_state');
    const file = path.join(this.dir, ref + '.sealed'), stamp = this.#stamp(file), key = kind + ':' + logicalName + ':' + ref, old = this.#objects.get(key);
    if (old?.stamp === stamp) { this.#objects.delete(key); this.#objects.set(key, old); return old.value; }
    const bytes = this.#read(file, LIMITS.pageBytes + 32);
    if (hash(bytes) !== ref) fail('projection_hash_mismatch');
    const value = this.#open(bytes, kind, logicalName);
    const size = bytes.length;
    this.#cacheBytes -= old?.size || 0;
    this.#objects.set(key, {value, stamp, file, size}); this.#cacheBytes += size;
    // This is a decoded-page cache, never a replacement for the durable witness.
    while (this.#objects.size > 2048 || this.#cacheBytes > 16 * 1024 * 1024) {
      const victim = this.#objects.keys().next().value; this.#cacheBytes -= this.#objects.get(victim).size; this.#objects.delete(victim);
    }
    this.stats.decodedCacheBytes = this.#cacheBytes;
    return value;
  }
  #pages() {
    return new(require('./projection-pages').ProjectionPages)(
      (name, ref) => this.#object('index', name, ref),
      (value, name) => this.#blob(value, 'index', name, LIMITS.pageBytes, 'index'),
      ref => fs.existsSync(path.join(this.dir, ref + '.sealed')) || !!this.#stage && fs.existsSync(path.join(this.#stage, ref + '.sealed')));
  }
  #active(validatePages = false) {
    try {
      const p = JSON.parse(this.#read(path.join(this.dir, 'active'), 512));
      if (p.format !== 1 || !/^[a-f0-9]{64}$/.test(p.hash)) fail('invalid_projection_state');
      d64(p.stateVersion);
      const file = path.join(this.dir, p.hash + '.sealed'), stamp = this.#stamp(file), cached = this.#activeCache;
      if (this.paged && cached?.hash === p.hash && cached.stamp === stamp) {
        if (validatePages) for (const ref of cached.pages) {
          if (this.#stamp(path.join(this.dir, ref.hash + '.sealed')) !== ref.stamp) { this.#activeCache = undefined; return this.#active(validatePages); }
        }
        return cached;
      }
      const bytes = this.#read(file, LIMITS.stateBytes + 32);
      if (hash(bytes) !== p.hash) fail('projection_hash_mismatch');
      const disk = this.#open(bytes, 'state', 'shared'), pages = this.#pages();
      if (disk.format === 2) this.paged = true;
      const state = disk.format === 2 ? pages.unpack(disk.root) : disk;
      checkState(state);
      if (state.stateVersion !== p.stateVersion) fail('invalid_projection_state');
      const result = {state, hash: p.hash, stamp, pages: [...pages.cache].map(([name, v]) => ({name, hash: v.ref, stamp: this.#objects.get('index:' + name + ':' + v.ref)?.stamp || this.#stamp(path.join(this.dir, v.ref + '.sealed'))})), pageCache: pages.cache};
      if (this.paged) this.#activeCache = result;
      return result;
    } catch (e) {
      // A missing referenced generation is corruption, never an empty store.
      if (e.code === 'ENOENT' && !fs.existsSync(path.join(this.dir, 'active'))) return {state: emptyState(), hash: null};
      throw e;
    }
  }
  read() {
    if (!this.enabled) return null;
    this.#enabled();
    const state = this.#active(true).state;
    for (const [logicalName, ref] of Object.entries(state.files)) {
      name(logicalName);
      if (!this.#verified.has(logicalName + ':' + ref)) {
        this.readPart(logicalName, state);
        this.#verified.add(logicalName + ':' + ref);
      }
    }
    return this.paged ? structuredClone(state) : state;
  }
  readIdentity() { this.#enabled(); return structuredClone(this.#active().state.p2Identity || null); }
  readVersion() { this.#enabled(); return this.#active().state.stateVersion; }
  snapshotHash(expectedVersion) {
    const current = this.#active(true);
    if (current.state.stateVersion !== expectedVersion) fail('choice_stale');
    return current.hash;
  }
  readSnapshot(ref) {
    this.#enabled();
    if (!/^[a-f0-9]{64}$/.test(ref)) fail('invalid_projection_state');
    const bytes = this.#read(path.join(this.dir, ref + '.sealed'), LIMITS.stateBytes + 32);
    if (hash(bytes) !== ref) fail('projection_hash_mismatch');
    const disk = this.#open(bytes, 'state', 'shared'), pages = this.#pages();
    const state = disk.format === 2 ? pages.unpack(disk.root) : disk;
    checkState(state); return {state, pages: [...pages.live]};
  }
  readPart(logicalName, state = this.read()) {
    this.#enabled(); name(logicalName);
    const ref = state.files[logicalName];
    if (!ref) return null;
    if (!/^[a-f0-9]{64}$/.test(ref)) fail('invalid_projection_state');
    if (this.paged) return structuredClone(this.#object('data', logicalName, ref));
    const bytes = this.#read(path.join(this.dir, ref + '.sealed'), LIMITS.pageBytes + 32);
    if (hash(bytes) !== ref) fail('projection_hash_mismatch');
    return this.#open(bytes, 'data', logicalName);
  }
  // Only the active manifest is authoritative after pointer recovery. Run under
  // the same writer as commits so staged objects can never race collection.
  collect() {
    this.#enabled(); this.checkIdentity();
    if (!fs.existsSync(this.dir)) return;
    const release = acquire(path.join(this.dir, 'writer.lock'));
    try {
      const active = this.#active(true), live = new Set([active.hash, ...Object.values(active.state.files), ...(active.pages || []).map(p => p.hash)]);
      // Operation snapshots are temporary roots, not browsable local history.
      for (const ref of active.state.snapshotPins || []) {
        const snapshot = this.readSnapshot(ref); live.add(ref);
        for (const hash of snapshot.pages) live.add(hash);
        for (const hash of Object.values(snapshot.state.files)) live.add(hash);
      }
      this.fault('before-collect');
      for (const file of fs.readdirSync(this.dir)) {
        if (/^[a-f0-9]{64}\.sealed$/.test(file) && !live.has(file.slice(0, -7)) || /^[a-f0-9-]{36}\.(intent|next)$/.test(file)) fs.unlinkSync(path.join(this.dir, file));
        if (/^stage-[1-9][0-9]*-[a-f0-9-]{36}$/.test(file) && !alive(Number(file.split('-')[1]))) fs.rmSync(path.join(this.dir, file), {recursive: true, force: true});
      }
      for (const [key, value] of this.#objects) if (!live.has(key.slice(-64))) { this.#cacheBytes -= value.size; this.#objects.delete(key); }
      for (const key of this.#verified) if (!live.has(key.slice(-64))) this.#verified.delete(key);
      this.stats.decodedCacheBytes = this.#cacheBytes;
      syncDir(this.dir);
    } finally { release(); }
  }
  #write(file, bytes, label) {
    const space = fs.statfsSync(this.dir, {bigint: true});
    if (space.bavail * space.bsize < BigInt(bytes.length) + BigInt(this.diskReserveBytes)) fail('quota_exceeded');
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes); this.stats.writes++; this.stats.writtenBytes += bytes.length;
      this.fault(label + '-write'); fs.fsyncSync(fd); this.fault(label + '-fsync');
    } finally { fs.closeSync(fd); }
  }
  #blob(value, kind, logicalName, limit, label) {
    const bytes = this.#seal(value, kind, logicalName, limit), ref = hash(bytes);
    const dir = this.#stage || this.dir;
    this.#write(path.join(dir, ref + '.sealed'), bytes, label);
    // Read back every staged object before its manifest can reference it.
    const stored = this.#read(path.join(dir, ref + '.sealed'), limit + 32);
    if (hash(stored) !== ref) fail('projection_hash_mismatch');
    this.#open(stored, kind, logicalName);
    if (kind === 'data') this.#verified.add(logicalName + ':' + ref);
    return ref;
  }
  transaction(expectedVersion, update) {
    this.#enabled();
    // Even a maximum counter is rejected before identity callbacks, writes,
    // lock creation, transaction functions or failure hooks.
    const following = nextD64(expectedVersion);
    if (!this.paged && fs.existsSync(path.join(this.dir, 'active'))) this.#active();
    if (this.paged) return this.#pagedTransaction(expectedVersion, following, update);
    this.checkIdentity();
    mkdirDurable(this.dir);
    const release = acquire(path.join(this.dir, 'writer.lock'));
    let open = true;
    try {
      this.fault('writer-acquired');
      this.checkIdentity();
      const current = this.#active();
      if (current.state.stateVersion !== expectedVersion) fail('choice_stale');
      const next = structuredClone(current.state);
      const tx = {state: next, put: (logicalName, value, label = 'part') => {
        if (!open) fail('transaction_closed');
        name(logicalName);
        next.files[logicalName] = this.#blob(value, 'data', logicalName, LIMITS.pageBytes, name(label));
      }};
      const result = update(tx);
      if (result?.then) fail('async_projection_transaction');
      open = false;
      // Do not let a callback supply a counter, drop a mode or change the CAS.
      if (next.stateVersion !== expectedVersion) fail('invalid_projection_state');
      next.stateVersion = following; checkState(next);
      this.fault('checkpoint-prepared');
      const ref = this.#blob(next, 'state', 'shared', LIMITS.stateBytes, 'manifest');
      syncDir(this.dir); this.fault('objects-dir');
      const attempt = randomUUID();
      this.#write(path.join(this.dir, attempt + '.intent'), json({expectedVersion, hash: ref, stateVersion: following}), 'intent');
      syncDir(this.dir); this.fault('intent-dir');
      // The writer covers only bounded local file work, never content/network.
      const pointer = path.join(this.dir, attempt + '.next');
      this.#write(pointer, json({format: 1, hash: ref, stateVersion: following}), 'pointer');
      this.fault('before-rename');
      this.checkIdentity();
      if (this.#active().state.stateVersion !== expectedVersion) fail('choice_stale');
      fs.renameSync(pointer, path.join(this.dir, 'active')); this.fault('pointer-rename');
      syncDir(this.dir); this.fault('pointer-dir');
      this.stats.commits++;
      return {stateVersion: following, result};
    } finally { open = false; release(); }
  }
  #pagedTransaction(expectedVersion, following, update) {
    this.checkIdentity(); mkdirDurable(this.dir);
    const current = this.#active(true);
    if (current.state.stateVersion !== expectedVersion) fail('choice_stale');
    const stage = path.join(this.dir, 'stage-' + process.pid + '-' + randomUUID());
    mkdirDurable(stage); this.#stage = stage;
    let open = true, release;
    try {
      const next = structuredClone(current.state);
      const tx = {state: next, put: (logicalName, value, label = 'part') => {
        if (!open) fail('transaction_closed'); name(logicalName);
        const prior = current.state.files[logicalName];
        if (prior && same(this.#object('data', logicalName, prior), value)) { next.files[logicalName] = prior; return; }
        next.files[logicalName] = this.#blob(value, 'data', logicalName, LIMITS.pageBytes, name(label));
      }};
      const result = update(tx);
      if (result?.then) fail('async_projection_transaction');
      open = false;
      if (next.stateVersion !== expectedVersion) fail('invalid_projection_state');
      next.stateVersion = following; checkState(next); this.fault('checkpoint-prepared');
      const pages = this.#pages(); pages.cache = new Map(current.pageCache || []);
      const root = pages.pack(next), ref = this.#blob({format: 2, stateVersion: following, root}, 'state', 'shared', LIMITS.stateBytes, 'manifest');
      syncDir(stage); this.#stage = undefined;
      // All encryption, fsync and readback finish before taking the writer.
      // The global version makes the whole preparation conditional, including
      // edits from the other mode and observations that arrived while staging.
      release = acquire(path.join(this.dir, 'writer.lock')); this.fault('writer-acquired'); this.checkIdentity();
      if (this.#active().state.stateVersion !== expectedVersion) fail('choice_stale');
      for (const file of fs.readdirSync(stage)) fs.renameSync(path.join(stage, file), path.join(this.dir, file));
      syncDir(this.dir); this.fault('objects-dir');
      const attempt = randomUUID();
      this.#write(path.join(this.dir, attempt + '.intent'), json({expectedVersion, hash: ref, stateVersion: following}), 'intent');
      syncDir(this.dir); this.fault('intent-dir');
      const pointer = path.join(this.dir, attempt + '.next');
      this.#write(pointer, json({format: 1, hash: ref, stateVersion: following}), 'pointer'); this.fault('before-rename');
      this.checkIdentity(); if (this.#active().state.stateVersion !== expectedVersion) fail('choice_stale');
      fs.renameSync(pointer, path.join(this.dir, 'active')); this.#activeCache = undefined; this.fault('pointer-rename');
      syncDir(this.dir); this.fault('pointer-dir'); this.stats.commits++;
      return {stateVersion: following, result};
    } finally {
      open = false; this.#stage = undefined;
      if (release) release();
      fs.rmSync(stage, {recursive: true, force: true});
    }
  }
  appendEdit(mode, expectedVersion, {id = randomUUID(), value, base, queue = true}) {
    modeName(mode); name(id);
    return this.transaction(expectedVersion, tx => {
      const m = tx.state.modes[mode];
      if (m.edits.some(e => e.id === id)) fail('idempotency_conflict');
      const revision = nextD64(m.localChangeRevision), file = `modes/${mode}/edits/${id}`;
      tx.put(file, {id, revision, value, base}, 'edit');
      m.edits.push({id, revision, file});
      if (m.editBase === null) m.editBase = file;
      if (queue) m.queue.push({id, file});
      m.localChangeRevision = revision;
    });
  }
  checkpoint(mode, id, binding) {
    modeName(mode); name(id);
    const state = this.read();
    if (!state) return {hit: false, reasons: ['projection_disabled'], checkpoint: null};
    const point = state.modes[mode].checkpoints[id], current = bindings(binding);
    if (!point) return {hit: false, reasons: ['missing'], checkpoint: null};
    const reasons = bindingDifferences(point.binding, current);
    return {hit: reasons.length === 0, reasons, checkpoint: structuredClone(point)};
  }
  // A storage batch accepts already prepared protocol pages. It neither derives
  // entity IDs nor imports/merges business rows. Same-page retries are checked
  // byte-for-byte before returning a durable checkpoint hit.
  commitPage(mode, expectedVersion, {id, binding, from, to, parts, rows}) {
    this.#enabled(); modeName(mode); name(id);
    if (!Number.isSafeInteger(rows) || rows < 0 || rows > LIMITS.pageRows || !parts || !Object.keys(parts).length || same(from, to)) fail('invalid_schema');
    const bind = bindings(binding), fingerprint = hash(json({bind, from, to, parts, rows}));
    if (json(parts).length > LIMITS.pageBytes) fail('object_too_large');
    // Check counters before hooks even for an idempotent retry.
    nextD64(expectedVersion);
    this.checkIdentity();
    if (this.read().stateVersion !== expectedVersion) fail('choice_stale');
    const hit = this.checkpoint(mode, id, bind);
    if (hit.hit && hit.checkpoint.fingerprint === fingerprint) return {stateVersion: this.read().stateVersion, reused: true};
    return this.transaction(expectedVersion, tx => {
      const m = tx.state.modes[mode], prior = m.checkpoints[id];
      if (prior && !same(prior.binding, bind)) fail('checkpoint_invalidated');
      if (!same(prior?.position ?? null, from)) fail('checkpoint_position_conflict');
      for (const [key, value] of Object.entries(parts)) tx.put(`modes/${mode}/scan/${id}/${name(key)}`, value, key.startsWith('map') ? 'mapping' : key.startsWith('log') ? 'log' : 'page');
      m.checkpoints[id] = {binding: bind, position: structuredClone(to), fingerprint, durableRows: (prior?.durableRows ?? 0) + rows};
    });
  }
}
module.exports = {ProjectionStore, LIMITS, nextD64, acquireLocalLock: acquire};
