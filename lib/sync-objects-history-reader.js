'use strict';

// Batch only the immutable staging writes of the pinned reader. Its schema,
// signatures, current approvals, ancestry and final global CAS remain in use.
const {AsyncLocalStorage} = require('node:async_hooks');
const p = require('./sync-v2/primitives');
const {SnapshotReader} = require('./sync-v2/snapshot');
class ReadStore {
  constructor(base, token, infos) { Object.assign(this, {base, token, infos}); this.pending = new Map(); }
  async load() {
    if (this.cached?.record.version !== this.base.native.readVersion()) this.cached = await this.base.load();
    return this.cached;
  }
  get(current, name) { return this.pending.has(name) ? Promise.resolve(p.clone(this.pending.get(name))) : this.base.get(current, name); }
  async commit(expected, update) {
    const current = await this.load(); if (current.record.version !== expected) p.fail('choice_stale');
    let used = false, state;
    const values = new Map(), fake = {put: (name, value) => values.set(name, p.clone(value)), drop: () => { used = true; }};
    Object.defineProperty(fake, 'state', {get: () => { used = true; return state ||= p.clone(current.manifest.state); }});
    const result = update(fake); if (result?.then) p.fail('async_projection_transaction');
    if (used) return this.flush(update);
    for (const [name, value] of values) {
      if (value.row && this.infos.has(value.row.stateOid)) value.stateRefsInfo = this.infos.get(value.row.stateOid);
      if (current.manifest.files[name] && p.canonical(await this.base.get(current, name)) === p.canonical(value)) continue;
      this.pending.set(name, value);
    }
    if (this.pending.size >= 32) return this.flush();
    return {stateVersion: expected};
  }
  async flush(final) {
    if (!this.pending.size && !final) return;
    const current = await this.base.load(), values = this.pending;
    const result = await this.base.commit(current.record.version, tx => {
      let cache = tx.state.p5ReadCache;
      if (cache?.token !== this.token) {
        const active = new Set(tx.state.currentRemoteFiles || []);
        for (const name of new Set(Object.values(cache?.objects || {}).map(v => Array.isArray(v) ? v[0] : v.name))) if (!active.has(name)) tx.drop(name);
        cache = tx.state.p5ReadCache = {token: this.token, objects: {}, refs: {}};
      }
      for (const [name, value] of values) {
        tx.put(name, value);
        if (value.row) {
          cache.objects[value.row.metaOid] = [name, 'sealedMeta']; cache.objects[value.row.stateOid] = [name, 'sealedState'];
          if (value.stateRefsInfo) { cache.refs[value.row.stateOid] = name; cache.objects[value.stateRefsInfo.refsOid] = [name, 'stateRefs']; }
        } else if (value.form) cache.objects[p.oid('tree', p.jb(value))] = [name, 'tree'];
      }
      if (final) final(tx);
    });
    values.clear(); this.cached = null;
    try { this.base.native.collect(); } catch (error) { if (error.code !== 'projection_busy') throw error; }
    return result;
  }
}
class HistoryReader extends SnapshotReader {
  constructor(options) {
    super(options); const base = options.store, local = new AsyncLocalStorage(), client = options.client;
    this.local = local;
    Object.defineProperty(this, 'store', {get: () => local.getStore()?.store || base});
    const cached = async oid => {
      const context = local.getStore(); if (!context) return null;
      if (++context.hits % 32 === 0) await new Promise(resolve => setImmediate(resolve));
      client.check(); const current = await context.store.load(), cache = current.manifest.state.p5ReadCache;
      if (cache?.token !== context.token) return null;
      const item = cache.objects[oid]; if (!item) return null;
      const [name, field] = Array.isArray(item) ? item : [item.name, item.field];
      const value = await context.store.get(current, name); if (!value) p.fail('invalid_projection_state');
      return field === 'tree' ? p.jb(value) : p.base64url(value[field]);
    };
    this.client = new Proxy(client, {get(target, key) {
      if (key === 'objects') return async (oids, ...args) => {
        const result = new Map(), missing = [];
        for (const oid of oids) { const bytes = await cached(oid); if (bytes) result.set(oid, bytes); else missing.push(oid); }
        if (missing.length) for (const [oid, bytes] of await target.objects(missing, ...args)) result.set(oid, bytes);
        return result;
      };
      if (key === 'rawGet') return async (oid, ...args) => await cached(oid) || target.rawGet(oid, ...args);
      if (key === 'request') return async (method, route, ...args) => {
        const context = local.getStore(), match = method === 'GET' && /^\/state-refs\/(.+)$/.exec(route);
        if (!context || !match) return target.request(method, route, ...args);
        target.check(); const oid = decodeURIComponent(match[1]), current = await context.store.load(), cache = current.manifest.state.p5ReadCache;
        const stored = cache?.token === context.token && cache.refs[oid];
        const info = typeof stored === 'string' ? (await context.store.get(current, stored))?.stateRefsInfo : stored || await target.request(method, route, ...args);
        if (!info) p.fail('invalid_projection_state');
        context.infos.set(oid, info); return p.clone(info);
      };
      const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
    }});
  }
  async read(window, options = {}) {
    const infos = new Map(), store = new ReadStore(this.store, window.account.commitOid, infos);
    const start = performance.now(), guard = () => {
      if (this.foreground && !this.foreground() || performance.now() - start >= 290000) throw require('./sync-v2/cloud').failure('budget_paused', true);
      options.guard?.();
    };
    return this.local.run({store, infos, hits: 0, token: window.account.commitOid}, async () => {
      try { return await super.read(window, {guard}); }
      catch (error) { await store.flush(); throw error; }
    });
  }
}
module.exports = {HistoryReader};
