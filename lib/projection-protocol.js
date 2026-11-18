'use strict';

// Native integration of the pinned mini protocol. All changes are P1 shadows:
// there are no business writes, outbound ACKs, cloud requests or cleanup here.
const {ProjectionStore} = require('./projection-store');
const p = require('./sync-v2/primitives');
const identity = require('./sync-v2/identity');
const {ProjectionAdapter} = require('./sync-v2/state');
const {HeadPins} = require('./sync-v2/choices');
const {Scanner} = require('./sync-v2/scan');
const {IndexTree} = require('./sync-v2/tree');
const modeName = mode => { if (!['hybrid', 'cloud'].includes(mode)) p.fail('invalid_mode'); return mode; };
const fileName = value => { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) p.fail('invalid_storage_path'); return value; };

class ProtocolStore {
  constructor(native, mode, context) {
    this.native = native; this.mode = modeName(mode); this.context = p.clone(context);
    this.prefix = `modes/${mode}/protocol/`;
  }
  snapshot(saved) {
    if (saved.protocolContext && p.canonical(saved.protocolContext) !== p.canonical(this.context)) p.fail('scope_mismatch');
    const mode = saved.modes[this.mode], state = p.clone(mode.projection || {});
    const control = new ProjectionAdapter(state.control || {}).state;
    control.stateVersion = saved.stateVersion;
    control.localChangeRevision = mode.localChangeRevision;
    control.edits = mode.edits.map(edit => edit.file ? this.native.readPart(edit.file, saved) : p.clone(edit));
    if (mode.editBase !== null) control.editBase = typeof mode.editBase === 'string' ? this.native.readPart(mode.editBase, saved)?.base : p.clone(mode.editBase);
    if (saved.accountHead) {
      const head = saved.accountHead;
      control.account = p.clone(head); control.rollbackKnown = true;
      control.rollbackGeneration = head.generation; control.lastSeen = head.generation;
      control.lastSeenAccountOid = head.oid; control.lastSeenAccountRevision = head.revision;
      if (control.edits.length && control.editBase && p.d64(control.editBase.generation) < p.d64(head.generation)) control.editChoice = p.clone(head);
    }
    if (saved.headPins) control.headPins = p.clone(saved.headPins);
    if (saved.authorBindings) state.authorBindings = p.clone(saved.authorBindings);
    if (saved.authorRevocationRevision !== undefined) state.authorRevocationRevision = saved.authorRevocationRevision;
    // Refresh only the persisted prompt, never an issued Capture.
    state.control = new ProjectionAdapter(control).state;
    const files = {};
    for (const [name, ref] of Object.entries(saved.files)) if (name.startsWith(this.prefix) && !name.slice(this.prefix.length).startsWith('chunk-')) files[name.slice(this.prefix.length)] = {hash: ref};
    return {record: {version: saved.stateVersion}, manifest: {state, files}, native: saved};
  }
  async load() { return this.snapshot(this.native.read()); }
  async get(current, name) {
    const value = this.native.readPart(this.prefix + fileName(name), current.native);
    if (!value?.cliProtocolChunks) return value;
    p.exact(value, ['cliProtocolChunks', 'sha256']);
    if (!Array.isArray(value.cliProtocolChunks) || value.cliProtocolChunks.length > 256) p.fail('invalid_projection_state');
    const text = value.cliProtocolChunks.map(n => {
      if (!n.startsWith('chunk-')) p.fail('invalid_projection_state');
      const part = this.native.readPart(this.prefix + fileName(n), current.native);
      if (typeof part !== 'string') p.fail('closure_incomplete'); return part;
    }).join('');
    if (p.hash(p.utf8(text)) !== value.sha256) p.fail('hash_mismatch');
    return require('./sync-v2/envelope').parse(text, true);
  }
  async commit(expected, update, finalCheck = () => {}) {
    p.nextD64(expected);
    const current = await this.load();
    if (current.record.version !== expected) p.fail('choice_stale');
    const state = p.clone(current.manifest.state), pending = new Map();
    let preparing = true, preparedBytes = 0;
    const removed = new Set();
    const tx = {state, put: (name, value) => {
      if (!preparing) p.fail('transaction_closed'); fileName(name);
      const copy = p.clone(value), size = p.jb(copy).length;
      if (size > 16 * 1024 * 1024) p.fail('storage_pressure');
      preparedBytes += size;
      if (!this.native.paged && preparedBytes > 16 * 1024 * 1024) p.fail('object_too_large');
      pending.set(name, copy);
      removed.delete(name);
    }, drop: name => { if (!preparing) p.fail('transaction_closed'); fileName(name); pending.delete(name); removed.add(name); },
    get: async name => removed.has(name) ? null : pending.has(name) ? p.clone(pending.get(name)) : this.get(current, name)};
    let result;
    try { result = await update(tx); } finally { preparing = false; }
    // Asynchronous reads/encryption preparation finish outside the short writer.
    // The native writer rechecks the global version and final account guard.
    return this.native.transaction(expected, nativeTx => {
      finalCheck(this.snapshot(nativeTx.state));
      const mode = nativeTx.state.modes[this.mode], control = state.control;
      nativeTx.state.protocolContext = p.clone(this.context);
      if (control) {
        const priorRevisions = new Set(mode.edits.map(e => e.revision));
        for (const edit of control.edits || []) if (!priorRevisions.has(edit.revision)) mode.queue.push({kind: 'edit', revision: edit.revision});
        control.stateVersion = p.nextD64(expected);
        mode.localChangeRevision = control.localChangeRevision;
        mode.edits = p.clone(control.edits || []);
        mode.editBase = p.clone(control.editBase ?? null);
        mode.pendingChoice = p.clone(control.pendingChoice);
        // P5 confirms only its captured edit prefix. Other mode queues and
        // content jobs are outside this mode's confirmation boundary.
        if (state.p5?.confirmedRevisions !== undefined) {
          const through = p.d64(state.p5.confirmedRevisions);
          const confirmed = new Set(current.native.modes[this.mode].edits.filter(e => p.d64(e.revision) <= through).map(e => e.file).filter(Boolean));
          mode.queue = mode.queue.filter(q => !(q.kind === 'edit' && q.revision && p.d64(q.revision) <= through) && !confirmed.has(q.file));
          for (const file of confirmed) delete nativeTx.state.files[file];
          delete state.p5.confirmedRevisions;
        }
        if (control.account) {
          nativeTx.state.accountHead = p.clone(control.account);
          // A shared account observation also persists the other mode's prompt
          // in this same generation. Never rebase or clear its private edits.
          for (const [name, other] of Object.entries(nativeTx.state.modes)) if (name !== this.mode && other.edits.length) {
            const base = typeof other.editBase === 'string' ? this.native.readPart(other.editBase, nativeTx.state)?.base : other.editBase;
            if (base && p.d64(base.generation) < p.d64(control.account.generation)) {
              other.projection ||= {}; other.projection.control ||= {};
              other.projection.control.editChoice = p.clone(control.account);
            }
          }
        }
        if (control.headPins) {
          nativeTx.state.headPins = p.clone(control.headPins);
          nativeTx.state.authorPins = p.clone(control.headPins.authors);
        }
      }
      if (state.authorBindings) {
        for (const [id, value] of Object.entries(state.authorBindings)) {
          const prior = nativeTx.state.authorBindings?.[id];
          if (prior && ['keyId', 'publicHex', 'legacyDeviceId', 'approvalRevision'].some(k => prior[k] !== value[k])) p.fail('replay_detected');
        }
        nativeTx.state.authorBindings = p.mergeData({}, nativeTx.state.authorBindings || {}, p.clone(state.authorBindings));
      }
      if (state.authorRevocationRevision !== undefined) {
        if (nativeTx.state.authorRevocationRevision !== undefined && p.d64(state.authorRevocationRevision) < p.d64(nativeTx.state.authorRevocationRevision)) p.fail('replay_detected');
        nativeTx.state.authorRevocationRevision = state.authorRevocationRevision;
      }
      if (state.p5?.confirmedAck) {
        const ack = state.p5.confirmedAck;
        p.exact(ack, ['scope', 'requestId', 'commitOid', 'deviceId', 'refRevision', 'rollbackGeneration']);
        p.scope(ack.scope); p.hexBytes(ack.requestId, 16); p.hexBytes(ack.deviceId, 16);
        if (p.canonical(ack.scope) !== p.canonical(this.context.scope) || ack.deviceId !== nativeTx.state.p2Identity?.deviceId) p.fail('scope_mismatch');
        p.objectOid(ack.commitOid, 'commit'); p.d64(ack.rollbackGeneration); p.d64(ack.refRevision);
        const prior = nativeTx.state.p5AppliedAck;
        if (prior && prior.revision === ack.refRevision && (prior.oid !== ack.commitOid || prior.generation !== ack.rollbackGeneration)) p.fail('replay_detected');
        if (!prior || p.d64(prior.revision) < p.d64(ack.refRevision)) nativeTx.state.p5AppliedAck = {oid: ack.commitOid, revision: ack.refRevision, generation: ack.rollbackGeneration};
        delete state.p5.confirmedAck;
      }
      mode.projection = state;
      if (this.native.paged) nativeTx.state.snapshotPins = [...new Set(Object.values(nativeTx.state.modes).flatMap(m => {
        const p5 = m.projection?.p5;
        return [p5?.action, ...(p5?.unresolvedActions || [])].map(a => a?.snapshotHash).filter(Boolean);
      }))];
      // RC7 rows retain authenticated ciphertext alongside reassembled text.
      // Shard only the local representation; wire objects keep their own limits.
      for (const name of new Set([...removed, ...pending.keys()])) {
        const old = this.native.readPart(this.prefix + name, current.native);
        for (const part of old?.cliProtocolChunks || []) delete nativeTx.state.files[this.prefix + fileName(part)];
        if (removed.has(name)) delete nativeTx.state.files[this.prefix + name];
      }
      for (const [name, value] of pending) {
        const text = p.canonical(value);
        let stored = value;
        if (p.utf8(text).length > 1024 * 1024) {
          const parts = [];
          for (let offset = 0; offset < text.length;) {
            let end = Math.min(offset + 65536, text.length);
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            const part = text.slice(offset, end), key = 'chunk-' + p.hash(p.jb([name, parts.length, part]));
            nativeTx.put(this.prefix + key, part, 'page'); parts.push(key); offset = end;
          }
          stored = {cliProtocolChunks: parts, sha256: p.hash(p.utf8(text))};
        }
        nativeTx.put(this.prefix + name, stored, name.startsWith('map-') ? 'mapping' : name.startsWith('batch-') ? 'log' : 'page');
      }
      return result;
    });
  }
}

class LocalProjection {
  constructor(store) { this.store = store; }
  cloud(options = {}) { return require('./sync-objects-protocol').attach(this, options); }
  async state() { return p.clone((await this.store.load()).manifest.state.control); }
  async mutate(fn) {
    const current = await this.store.load(), model = new ProjectionAdapter(current.manifest.state.control);
    p.nextD64(current.record.version);
    const result = fn(model);
    if (result?.then) p.fail('async_projection_transaction');
    await this.store.commit(current.record.version, tx => { tx.state.control = p.clone(model.state); });
    return result;
  }
  async observe(candidate, chain, keys, window) {
    p.exact(window, ['oid', 'revision', 'generation']); p.objectOid(window.oid, 'commit');
    if (p.d64(window.revision) < 1n || candidate.oid !== window.oid || candidate.body.rollbackGeneration !== window.generation) p.fail('invalid_schema');
    p.d64(window.generation);
    return this.mutate(model => model.txn(next => {
      const pins = new HeadPins(next.headPins || {scope: this.store.context.scope, accountOid: null, seenOids: [], authors: {}});
      const result = pins.observe(candidate, chain, keys); if (result.error) p.fail(result.error);
      if (next.account && (p.d64(window.generation) < p.d64(next.account.generation) || p.d64(window.revision) < p.d64(next.account.revision))) p.fail('replay_detected');
      next.headPins = p.clone(pins.state); next.account = p.clone(window);
      next.rollbackKnown = true; next.rollbackGeneration = window.generation;
      next.lastSeen = window.generation; next.lastSeenAccountOid = window.oid; next.lastSeenAccountRevision = window.revision;
      if (next.edits.length && next.editBase && p.d64(next.editBase.generation) < p.d64(window.generation)) next.editChoice = p.clone(window);
    }));
  }
  async edit(value, base) {
    const current = await this.store.load(), model = new ProjectionAdapter(current.manifest.state.control);
    model.txn(next => {
      next.localChangeRevision = p.nextD64(next.localChangeRevision);
      if (!next.edits.length) next.editBase = p.clone(base);
      next.edits.push({revision: next.localChangeRevision, value: p.clone(value)});
    });
    await this.store.commit(current.record.version, tx => { tx.state.control = model.state; });
    // Queue entries are saved with the same edit commit, never as a second write.
    return {projectionOnly: true};
  }
  async receiveLegacy(input, affected) {
    return {projectionOnly: true, ...await this.mutate(model => model.receiveLegacy(input, affected, true))};
  }
  async capture(window) {
    return new ProjectionAdapter((await this.store.load()).manifest.state.control).captureLegacyChoice(window);
  }
  async resolveCloud(key, cloud, capture, now, recoveryKey, enabled = true, prepare = () => {}) {
    const current = await this.store.load(), model = new ProjectionAdapter(current.manifest.state.control);
    model.checkCloudChoice(capture, key);
    // P1 has no body custody adapter. Never drop a body reference on that basis.
    if (Object.values(model.state.legacyInbox[key]?.bodyRefsByEntity || {}).some(refs => refs.length)) p.fail('closure_incomplete');
    await prepare();
    model.resolveLegacyCloud(key, cloud, capture, now, recoveryKey, enabled);
    await this.store.commit(current.record.version, tx => { tx.state.control = model.state; }, latest => {
      new ProjectionAdapter(latest.manifest.state.control).checkCloudChoice(capture, key);
    });
    return {projectionOnly: true, applied: false};
  }
  async resolveLocal(key, choice) {
    return {projectionOnly: true, ...await this.mutate(model => model.resolveLegacy(key, choice))};
  }
  scanner(options) { return new Scanner(this.store, options); }
  tree() { return new IndexTree(this.store); }
  fileSource(options) {
    return require('./projection-source').fileSource({...options, root: this.store.native.home, mode: this.store.mode});
  }
}

async function open(options = {}) {
  if (options.enabled !== true || options.cloudEnabled !== true) return {enabled: false};
  const {descriptor, wrapKeyHex, idKeyHex, accountId, scope, descriptorPin, localLibraryId, localKey} = options;
  identity.verifyDescriptor(descriptor, wrapKeyHex, accountId, scope, descriptorPin);
  if (identity.idCommitment(idKeyHex) !== descriptor.body.idKeyCommitment) p.fail('fingerprint_mismatch');
  if (typeof options.checkIdentity !== 'function') p.fail('authentication_required');
  options.checkIdentity();
  const context = {scope, localLibraryId, descriptorOid: identity.descriptorOid(descriptor)};
  const native = new ProjectionStore({root: options.root, enabled: true, accountId, repoId: scope.repoId, localLibraryId, key: localKey, paged: options.p5?.enabled === true, checkIdentity: options.checkIdentity, fault: options.fault});
  options.lifecycle?.add(() => native.close());
  native.home = require('node:path').resolve(options.root || require('./storage').root);
  return {enabled: true, projection: new LocalProjection(new ProtocolStore(native, options.mode || 'hybrid', context))};
}
module.exports = {open, ProtocolStore, LocalProjection};
