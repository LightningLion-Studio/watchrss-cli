'use strict';

// Node P5 product adapter. The frozen mini ports remain unchanged. This module
// owns the explicit, default-off host APIs; it is not a CLI startup hook.
const {randomBytes, hkdfSync} = require('node:crypto');
const p = require('./sync-v2/primitives'), wire = require('./sync-v2/wire');
const {failure} = require('./sync-v2/cloud');
const {NodeCloudClient: CloudClient} = require('./sync-objects-cloud');
const {SigningVault} = require('./sync-v2/publish');
const {HeadPins, appendRecovery, recoveryDelta, decryptRecovery, purgeRecoveryState} = require('./sync-v2/choices');
const {account, row: validateRow} = require('./sync-v2/snapshot');
const {canMerge} = require('./sync-v2/planner');
const WEEK = 604800000, MAX_ACTION = 16 * 1024 * 1024;
const id = () => randomBytes(16).toString('hex');
const same = (a, b) => p.canonical(a) === p.canonical(b);
const normalized = a => ({oid: a.commitOid, revision: a.revision, generation: a.rollbackGeneration});
const accountWire = a => ({commitOid: a.oid, revision: a.revision, rollbackGeneration: a.generation});
const bodyName = oid => 'p5-body-' + oid.slice(-64);
const newState = () => ({version: 1, initialized: false, local: {}, bases: {}, bodies: {}, bodyBindings: {}, recovery: [], recoveryPins: [], recoveryMeta: {}, acks: [], keepDiscardedLocalChanges7Days: true, trustedNow: null});
const stateOf = current => current.manifest.state.p5 || newState();
const entryDigest = entry => p.hash(p.jb(entry));
const entryName = digest => 'p5-entry-' + digest;
function encodedEntry(entry) {
  if (entry.kind === 'note' && entry.encoding) return entry;
  const split = wire.split(entry.kind, entry.logicalId, entry.value, entry.row.entityKey, {deferNoteSegments:true});
  return {...entry, encoding: {meta: p.hash(p.jb(split.meta)), state: p.hash(p.jb(split.state)), metaOid: entry.row.metaOid, stateOid: entry.row.stateOid}};
}
// Mini 5e168f9 account.followCloud: follows received cloud rows for every
// binding this branch does not own. A received deletion ends the old lifetime
// atomically; a received segmented parent supplies the binding. Entities with
// local edits or pending legacy records keep their persisted binding (R1).
function followCloud(state, entries, owned = new Set()) {
  const bindings = state.noteSegmentBindings; if (!bindings) return;
  for (const [entity, prior] of Object.entries(bindings)) {
    if (owned.has(entity)) continue;
    const entry = entries[entity], remote = entry?.noteRevision || null;
    if (!entry || entry.value.deleted === true) { const kept = remote || prior.noteRevision; bindings[entity] = {...(kept ? {noteRevision: kept} : {}), deleted: true, invalidated: true}; }
    else if (remote) bindings[entity] = {noteRevision: remote, deleted: false};
    else if (prior.invalidated || prior.deleted) bindings[entity] = {deleted: false, invalidated: true};
  }
}
// Mini 5e168f9 ownedEntities. P5 edits name their entity in value.entityKey.
// A bases-keyed union would be redundant: every P5 base is written in the same
// commit that pushes its control.edits entry (edit and restoreRecovery), and
// finish clears both together, so the edits list always covers the bases map.
function ownedEntities(state) {
  const c = state.control, ids = new Set((c.edits || []).map(e => e.value?.entityKey ?? e.id));
  for (const key of c.pendingChoice?.inboxKeys || []) {
    for (const id of Object.keys(state.legacyRecords?.[key] || {})) ids.add(id);
    for (const id of c.legacyInbox?.[key]?.removedEntityKeys || []) ids.add(id);
  }
  return ids;
}

class HistoryClient extends CloudClient {
  #uploadWindow = new(require('node:async_hooks').AsyncLocalStorage)();
  constructor(options) { super(options); this.p5Flags = {historyRestore: options.historyRestore === true, choices: options.choices === true}; }
  async negotiate(knownRefs = [], features = [], options = {}) {
    const context = this.#uploadWindow.getStore();
    if (!context || knownRefs.length || features.length) return super.negotiate(knownRefs, features, options);
    this.check();
    if (!context.window || context.window.expiresAtMillis <= this.now() + 1000) {
      const next = await super.negotiate(knownRefs, features, options);
      if (!same(next.account, context.account)) p.fail('choice_stale');
      context.window = next;
    }
    return p.clone(context.window);
  }
  async withUploadWindow(window, expectedAccount, work) {
    if (window && (!same(window.scope, this.scope) || !same(window.account, expectedAccount))) p.fail('choice_stale');
    return this.#uploadWindow.run({window: window && p.clone(window), account: p.clone(expectedAccount)}, work);
  }
  authorizeMutation(method, path, body) {
    if (method === 'POST' && ['/history/prepare', '/choices/cloud', '/acks/applied'].includes(path)) {
      this.write();
      if (path === '/history/prepare') {
        if (!this.p5Flags.historyRestore || this.serverCapabilities?.flags?.historyRestore !== true) p.fail('feature_disabled');
        p.exact(body, ['scope', 'requestId', 'targetCommitOid', 'expectedAccountRevision', 'expectedRollbackGeneration']); p.objectOid(body.targetCommitOid, 'commit');
      } else {
        if (!this.p5Flags.choices) p.fail('feature_disabled');
        p.exact(body, path === '/choices/cloud'
          ? ['scope', 'requestId', 'choiceId', 'expectedAccountRevision', 'expectedRollbackGeneration', 'selectedLocalChangeRevision']
          : ['scope', 'requestId', 'commitOid', 'deviceId', 'refRevision', 'rollbackGeneration']);
        if (path === '/choices/cloud') { p.hexBytes(body.choiceId, 16); p.d64(body.selectedLocalChangeRevision); }
        else { p.objectOid(body.commitOid, 'commit'); p.d64(body.refRevision); p.d64(body.rollbackGeneration); if (body.deviceId !== this.deviceId) p.fail('scope_mismatch'); }
      }
      p.scope(body.scope); if (!same(body.scope, this.scope)) p.fail('scope_mismatch'); p.hexBytes(body.requestId, 16);
      if ('expectedAccountRevision' in body) { p.d64(body.expectedAccountRevision); p.d64(body.expectedRollbackGeneration); }
      return;
    }
    return super.authorizeMutation(method, path, body);
  }
}

class HistorySigningVault extends SigningVault {
  async updates(commit, current, device, requestId, now) {
    if (commit.body.operation.kind === 'normal') return super.updates(commit, current, device, requestId, now);
    account(current); p.objectOid(device.commitOid, 'commit', true); p.d64(device.revision); p.hexBytes(requestId, 16); p.uint(now);
    require('./sync-v2/schema').commitBody(commit.body);
    const key = await this.load(), body = commit.body;
    if (body.authorDeviceId !== this.context.deviceId || !same(body.scope, this.context.scope) || !require('./sync-v2/trust').validateSignedCommit(commit, Buffer.from(p.publicBytes(key.privateHex)).toString('hex'))) p.fail('signature_invalid');
    if (body.accountParent !== current.commitOid || body.previousOwnCommit !== device.commitOid && device.commitOid !== commit.oid) p.fail('choice_stale');
    const expected = body.operation.kind === 'rollback' ? p.nextD64(current.rollbackGeneration) : current.rollbackGeneration;
    if (body.rollbackGeneration !== expected || body.operation.kind !== 'rollback' && body.operation.resolvesGeneration !== current.rollbackGeneration) p.fail('choice_stale');
    const make = (ref, prior) => {
      const b = {version: 2, scope: this.context.scope, ref, expectedOid: prior.commitOid, expectedRevision: prior.revision, newCommitOid: commit.oid, requestId, issuedAtMillis: now, expiresAtMillis: p.uint(now + 300000)};
      return {body: b, signature: p.sign(key.privateHex, p.signedMessage('wrss.sync.v2/ref-update-sign', b))};
    };
    return {account: make('refs/account/current', current), device: make('refs/devices/' + this.context.deviceId + '/index', device), relayGrant: null};
  }
}

function capture(current) {
  const c = current.manifest.state.control, a = c?.account;
  if (!a || c.headPins?.validationVersion !== 1 || c.headPins.accountOid !== a.oid || c.lastSeenAccountOid !== a.oid || c.lastSeenAccountRevision !== a.revision || c.rollbackGeneration !== a.generation || c.lastSeen !== a.generation) p.fail('choice_stale');
  p.exact(a, ['oid', 'revision', 'generation']);
  account(accountWire(a));
  if (a.oid === null || a.revision === '0') p.fail('choice_stale');
  return Object.freeze({stateVersion: current.record.version, accountOid: a.oid, accountRevision: a.revision, generation: a.generation, localChangeRevision: c.localChangeRevision});
}
function checkCapture(current, selected, expectedVersion) {
  try { require('./sync-v2/schema').capture(selected); const fresh = capture(current), version = expectedVersion === undefined ? selected.stateVersion : expectedVersion; if (fresh.stateVersion !== version || ['accountOid', 'accountRevision', 'generation', 'localChangeRevision'].some(k => fresh[k] !== selected[k])) p.fail('choice_stale'); }
  catch { p.fail('choice_stale'); }
}

class HistorySession {
  #recoveryKey;
  #testClock;
  #clock = new(require('./sync-objects-time').TrustedTime)();
  #refreshedAt;
  constructor({client, projection, reader, coordinator, signer, idKeyHex, contentKeys = {}, localKey, recoveryQuotaBytes = MAX_ACTION, testClock = false, noteCodec}) {
    Object.assign(this, {client, projection, reader, coordinator, signer, store: projection.store, contentKeys});
    this.idKey = p.hexBytes(idKeyHex, 32); p.uint(recoveryQuotaBytes); this.recoveryQuotaBytes = recoveryQuotaBytes;
    this.#testClock = testClock === true; this.noteCodec = noteCodec;
    this.noteSchedule = new(require('./sync-v2/note-schedule').NoteSchedule)();
    this.#recoveryKey = Buffer.from(hkdfSync('sha256', localKey, Buffer.from(p.jb(this.store.context)), Buffer.from('wrss.cli.p5/local-recovery/' + this.store.mode), 32)).toString('hex');
  }
  now() {
    this.client.check();
    if (this.#testClock) return this.client.now();
    return this.#clock.now();
  }
  async refreshTime() {
    if (this.#testClock) return this.now();
    const response = await this.client.request('GET', '/checkpoint'); p.exact(response, ['version', 'scope', 'body', 'signature']);
    this.#clock.accept({body: response.body, signature: response.signature}, this.client.scope, this.client.serviceKey.publicHex);
    this.#refreshedAt = performance.now();
    // Expired time cannot authorize choices or cleanup. Network window checks
    // can still use the estimate so expiry does not stop ordinary pulling.
    this.client.now = () => { this.client.check(); return this.#clock.estimate(); };
    this.coordinator.now = this.client.now;
    return this.now();
  }
  async clock() {
    if (this.#testClock) return this.now();
    if (this.#refreshedAt === undefined || performance.now() - this.#refreshedAt >= 30000) {
      try { return await this.refreshTime(); }
      catch (error) {
        if (!['trusted_time_unavailable', 'signature_invalid', 'transport_error', 'network_error', 'object_missing', 'feature_disabled'].includes(error.code)) throw error;
        // A bad or unavailable replacement must not poison a still-fresh
        // anchor. With no fresh anchor, all time-dependent actions fail here.
        return this.now();
      }
    }
    return this.now();
  }
  close() { this.idKey.fill(0); this.#recoveryKey = undefined; this.#clock.clear(); this.#refreshedAt = undefined; }
  enabled(kind = 'choices') { this.client.write(); if (this.client.p5Flags?.[kind] !== true) p.fail('feature_disabled'); }
  collect() {
    try { this.store.native.collect(); this.cleanupError = null; return false; }
    catch (error) {
      if (!['EACCES', 'EPERM', 'EIO', 'EBUSY', 'ENOSPC', 'EDQUOT', 'EROFS', 'projection_busy'].includes(error.code)) throw error;
      this.cleanupError = error.code; return true;
    }
  }
  window(deadline = performance.now() + 290000) {
    if (!Number.isFinite(deadline) || deadline < 0) p.fail('invalid_schema');
    const end = Math.min(deadline, performance.now() + 290000);
    const check = () => { if (!this.coordinator.foreground() || performance.now() >= end) throw failure('budget_paused', true); };
    check(); return {check, end, timeout: () => { check(); return Math.max(1, Math.min(30000, end - performance.now())); }};
  }
  async entries(current = null) {
    current ||= await this.store.load(); const result = {};
    for (const [entity, name] of Object.entries(stateOf(current).local)) { const value = await this.store.get(current, name); if (!value || value.row.entityKey !== entity) p.fail('invalid_projection_state'); result[entity] = value; }
    return result;
  }
  async remote(current) {
    const saved = stateOf(current);
    if (saved.remoteAccount === current.manifest.state.control?.account?.oid) {
      const result = {}; for (const [entity, name] of Object.entries(saved.remote || {})) result[entity] = await this.store.get(current, name); return result;
    }
    if (current.manifest.state.currentRemote?.commitOid !== current.manifest.state.control?.account?.oid) p.fail('choice_stale');
    const result = {};
    for (const name of current.manifest.state.currentRemoteFiles || []) if (!name.startsWith('remote-tree-')) {
      const item = await this.store.get(current, name), value = wire.join(item.meta, item.reassembledState || item.state, {reassembled:!!item.reassembledState});
      result[item.row.entityKey] = {kind: item.meta.kind, logicalId: item.meta.logicalId, value, row: item.row, encoding:{meta:p.hash(p.jb(item.meta)),state:p.hash(p.jb(item.state)),metaOid:item.row.metaOid,stateOid:item.row.stateOid}, ...(item.meta.kind==='note'?{noteRevision:item.state.payload.noteRevision || null,noteCache:item.segments || []}:{})};
    }
    return result;
  }
  async status() {
    await this.maintainRecovery();
    const current = await this.store.load(), c = current.manifest.state.control, s = stateOf(current);
    return {accountOid: c?.account?.oid || null, revision: c?.account?.revision || '0', generation: c?.account?.generation || '0', lastSeen: c?.lastSeen || '0', stateVersion: current.record.version,
      active: s.applied || null, initialized: s.initialized, pendingAction: s.action ? {requestId: s.action.requestId, kind: s.action.kind, phase: s.action.phase} : null, unresolvedRequests: (s.unresolvedActions || []).length, pendingAcks: s.acks.length, cleanupPending: !!this.cleanupError};
  }
  async settings() { return {keepDiscardedLocalChanges7Days: stateOf(await this.store.load()).keepDiscardedLocalChanges7Days, ...this.client.p5Flags, gc: false, keyRotation: false, custodyRelease: false}; }
  async setKeepDiscardedLocalChanges7Days(value) {
    if (typeof value !== 'boolean') p.fail('invalid_schema');
    const current = await this.store.load(); await this.store.commit(current.record.version, tx => { tx.state.p5 ||= newState(); tx.state.p5.keepDiscardedLocalChanges7Days = value; });
  }
  async setGates(flags) {
    p.exact(flags, ['historyRestore', 'choices']); if (Object.values(flags).some(v => typeof v !== 'boolean')) p.fail('invalid_schema');
    const current = await this.store.load(); await this.store.commit(current.record.version, tx => { tx.state.p5 ||= newState(); tx.state.p5.gates = p.clone(flags); }); this.client.p5Flags = p.clone(flags);
  }
  async history(pageToken = null) {
    const v = await this.client.history(pageToken); p.exact(v, ['version', 'scope', 'items', 'pageToken']);
    if (!Array.isArray(v.items) || v.items.length > 100) p.fail('invalid_schema'); if (v.pageToken !== null) p.text(v.pageToken, 2048);
    let prior; const seen = new Set();
    for (const item of v.items) {
      p.exact(item, ['commitOid', 'retiredAtMillis', 'expiresAtMillis', 'authorDeviceId']); p.objectOid(item.commitOid, 'commit'); p.hexBytes(item.authorDeviceId, 16); p.uint(item.retiredAtMillis); p.uint(item.expiresAtMillis);
      if (seen.has(item.commitOid)) p.fail('invalid_schema'); seen.add(item.commitOid);
      if (item.expiresAtMillis !== item.retiredAtMillis + WEEK || prior && (item.retiredAtMillis > prior.retiredAtMillis || item.retiredAtMillis === prior.retiredAtMillis && item.commitOid <= prior.commitOid)) p.fail('invalid_schema'); prior = item;
    }
    return v;
  }
  async follow() {
    this.enabled(); const result = await this.coordinator.run();
    if (result.status === 'busy' || result.status === 'paused') return result;
    const current = await this.store.load(), c = current.manifest.state.control;
    if (!c?.account) return result;
    // Never materialize over edits, including edits from a pre-P5 adapter.
    const values = await this.remote(current), treeOids = [];
    for (const name of current.manifest.state.currentRemoteFiles || []) if (name.startsWith('remote-tree-')) treeOids.push(p.oid('tree', p.jb(await this.store.get(current, name))));
    if (!treeOids.length && stateOf(current).treeAccount === c.account.oid) treeOids.push(...stateOf(current).treeOids || []);
    if (c.edits.length || c.pendingChoice || c.editChoice) {
      await this.store.commit(current.record.version, tx => { tx.state.p5 ||= newState(); this.saveRemote(tx, values); if (!tx.state.p5.action) followCloud(tx.state, values, ownedEntities(tx.state)); tx.state.p5.treeOids = treeOids; tx.state.p5.treeAccount = c.account.oid; });
      this.collect(); return {...result, status: 'awaiting-user', businessApplied: false};
    }
    // Mini 5e168f9 account.js:75 materializes only while no durable action is
    // in flight; the :77 fallback likewise never follows lifetimes over one.
    // An ambiguous resumeAction retains the action without any pending user
    // choice, so this branch must not silently consume or ACK the account.
    if (stateOf(current).action) {
      await this.store.commit(current.record.version, tx => { tx.state.p5 ||= newState(); this.saveRemote(tx, values); tx.state.p5.treeOids = treeOids; tx.state.p5.treeAccount = c.account.oid; });
      this.collect(); return {...result, businessApplied: false};
    }
    await this.store.commit(current.record.version, tx => {
      tx.state.p5 ||= newState(); this.applyEntries(tx, values); if (!tx.state.p5.action) followCloud(tx.state, values); tx.state.p5.initialized = true; tx.state.p5.applied = p.clone(c.account);
      this.saveRemote(tx, values);
      tx.state.p5.treeOids = treeOids; tx.state.p5.treeAccount = c.account.oid;
      tx.state.control.activeGeneration = c.account.oid; tx.state.control.applied = p.clone(c.account); tx.state.control.editBase = {accountOid: c.account.oid, generation: c.account.generation}; this.ack(tx.state.p5, c.account);
    });
    this.collect(); return {status: 'applied', businessApplied: true};
  }
  applyEntries(tx, values) {
    const s = tx.state.p5, previous = s.local, next = {};
    s.bodyBindings ||= {};
    for (const [entity, binding] of Object.entries(s.bodyBindings)) if (values[entity]?.row.recipeOid !== binding.recipeOid) delete s.bodyBindings[entity];
    const digests = {};
    for (const [entity, raw] of Object.entries(values)) {
      const entry = encodedEntry(raw), digest = entryDigest(entry);
      const name = s.remoteDigests?.[entity] === digest ? s.remote[entity] : s.localDigests?.[entity] === digest ? previous[entity] : entryName(digest);
      if (s.remoteDigests?.[entity] !== digest && s.localDigests?.[entity] !== digest) tx.put(name, entry);
      next[entity] = name; digests[entity] = digest;
    }
    const keep = new Set([...Object.values(next), ...Object.values(s.remote || {})]);
    for (const name of Object.values(previous)) if (!keep.has(name)) tx.drop(name);
    s.local = next; s.localDigests = digests;
  }
  saveRemote(tx, values) {
    const s = tx.state.p5, previous = s.remote || {}, next = {}; s.remoteAccount = tx.state.control.account.oid;
    const digests = {};
    for (const [entity, raw] of Object.entries(values)) {
      const value = encodedEntry(raw), digest = entryDigest(value), name = s.remoteDigests?.[entity] === digest ? previous[entity] : s.localDigests?.[entity] === digest ? s.local[entity] : entryName(digest);
      if (s.remoteDigests?.[entity] !== digest && s.localDigests?.[entity] !== digest) tx.put(name, value);
      next[entity] = name; digests[entity] = digest;
    }
    const keep = new Set([...Object.values(next), ...Object.values(s.local)]);
    for (const name of Object.values(previous)) if (!keep.has(name)) tx.drop(name);
    s.remote = next; s.remoteDigests = digests;
    for (const name of tx.state.currentRemoteFiles || []) tx.drop(name);
    tx.state.currentRemoteFiles = [];
    delete tx.state.p5ReadCache;
  }
  // Actual sealed bytes are authenticated here. A caller's boolean is never a
  // body-closure proof. These bytes protect only local edits, also in cloud mode.
  authenticateBody(body, entity) {
    p.exact(body, ['recipeOid', 'objects']); p.objectOid(body.recipeOid, 'recipe');
    if (!body.objects || Object.getPrototypeOf(body.objects) !== Object.prototype) p.fail('closure_incomplete');
    if (Object.values(body.objects).some(v => typeof v !== 'string') || Object.values(body.objects).reduce((n, v) => n + v.length, 0) > MAX_ACTION) p.fail('storage_pressure');
    const bytes = oid => { if (!p.own(body.objects, oid)) p.fail('closure_incomplete'); return p.base64url(body.objects[oid]); };
    const schema = require('./sync-v2/content-schema'), recipe = schema.openRecipe(bytes(body.recipeOid), body.recipeOid, this.client.scope, this.idKey, this.contentKeys, {entityKey: entity});
    const blocks = recipe.blocks.map(b => schema.openBlock(bytes(b.oid), b, this.client.scope, this.idKey, this.contentKeys));
    const plaintext = Buffer.concat(blocks);
    if (p.hash(plaintext) !== recipe.plaintextSha256 || require('./sync-v2/content-hash').opaqueDigest(this.idKey, this.client.scope, p.sha(plaintext)) !== recipe.opaqueContentId) p.fail('hash_mismatch');
    const refs = [body.recipeOid, ...recipe.blocks.map(b => b.oid)];
    if (!same(Object.keys(body.objects).sort(), [...new Set(refs)].sort())) p.fail('closure_incomplete');
    return {recipe, refs: [...new Set(refs)].sort()};
  }
  async edit(kind, value, {body = null, operation = 'update'} = {}) {
    // This isolated API accepts complete records through the frozen wire
    // validator. The caller supplies the business codec for actual text merges.
    if (!['create', 'update', 'delete', 'explicit-restore'].includes(operation)) p.fail('invalid_schema');
    const logicalId = wire.logicalId(kind, value), entity = p.entity(this.idKey, this.client.scope.repoId, kind, logicalId), split = wire.split(kind, logicalId, value, entity, {deferNoteSegments:true});
    const current = await this.store.load(), s = stateOf(current), c = current.manifest.state.control;
    if (!s.initialized || !c?.account) p.fail('projection_scan_incomplete');
    p.nextD64(current.record.version); const nextRevision = p.nextD64(c.localChangeRevision);
    const old = s.local[entity] ? await this.store.get(current, s.local[entity]) : null;
    if (operation === 'create' && old || operation !== 'create' && !old || operation === 'delete' && value.deleted !== true) p.fail('invalid_schema');
    if (old?.value.deleted === true && value.deleted !== true && operation !== 'explicit-restore') p.fail('delete_edit_conflict');
    if (operation === 'explicit-restore') {
      if (kind === 'note') {
        // This restores an unpublished local deletion. Published remote
        // tombstones still use the existing explicit conflict policy.
        if (!old?.value.deleted || !s.bases[entity]?.entry || s.bases[entity].entry.value.deleted) p.fail('delete_edit_conflict');
      } else if (kind !== 'book' || !old || value.lifecycle.generation <= old.value.lifecycle.generation) p.fail('invalid_schema');
    }
    const authenticated = body ? this.authenticateBody(body, entity) : null;
    const r = old ? p.clone(old.row) : {entityKey: entity, addedAtMillis: split.addedAtMillis, rowSequence: '0', bodyRevision: null, promiseId: null, recipeOid: null, opaqueContentId: null, contentBytes: null, requiredFeatures: []};
    r.rowSequence = p.nextD64(r.rowSequence); r.deleted = value.deleted === true;
    if (authenticated) Object.assign(r, {bodyRevision: authenticated.recipe.bodyRevision, promiseId: null, recipeOid: body.recipeOid, opaqueContentId: authenticated.recipe.opaqueContentId, contentBytes: authenticated.recipe.totalPlainBytes});
    // Re-encoding happens at publication, never install placeholder OIDs as proof.
    const entry = {kind, logicalId, value: p.clone(value), row: r, ...(old?.encoding ? {encoding: old.encoding} : {})};
    await this.store.commit(current.record.version, tx => {
      const state = tx.state.p5, control = tx.state.control;
      if (!p.own(state.bases, entity)) state.bases[entity] = {entry: old, operation};
      if (kind === 'note' && operation === 'delete') {
        tx.state.noteSegmentBindings ||= {};
        const kept = tx.state.noteSegmentBindings[entity]?.noteRevision || old?.noteRevision;
        tx.state.noteSegmentBindings[entity] = {...(kept ? {noteRevision: kept} : {}), deleted: true, invalidated: true};
      }
      if (kind === 'note' && operation === 'explicit-restore') state.bases[entity].operation = 'update';
      const digest = entryDigest(entry), name = entryName(digest), previous = state.local[entity]; tx.put(name, entry); state.local[entity] = name;
      if (previous && !Object.values(state.remote || {}).includes(previous)) tx.drop(previous);
      state.localDigests ||= {}; state.localDigests[entity] = digest;
      if (authenticated) for (const oid of authenticated.refs) { const name = bodyName(oid); tx.put(name, {oid, bytes: body.objects[oid]}); state.bodies[oid] = name; }
      if (authenticated) { state.bodyBindings ||= {}; state.bodyBindings[entity] = {recipeOid: body.recipeOid, refs: authenticated.refs}; }
      control.localChangeRevision = nextRevision;
      if (!control.edits.length) control.editBase = {accountOid: state.applied.oid, generation: state.applied.generation};
      if (p.d64(control.editBase.generation) < p.d64(control.account.generation)) control.editChoice = p.clone(control.account);
      control.edits.push({revision: control.localChangeRevision, value: {p5: true, entityKey: entity, operation}});
    });
    return {entityKey: entity};
  }
  async captureChoice() { return capture(await this.store.load()); }
  async mergePlan(current) {
    const s = stateOf(current), c = current.manifest.state.control, local = await this.entries(current), cloud = await this.remote(current), base = p.clone(local);
    const identityOf = e => e.kind === 'book' ? p.canonical([e.logicalId, e.value.fingerprint, e.value.instanceId || null]) : e.kind === 'article' ? p.canonical([e.logicalId, e.value.url]) : e.logicalId;
    const values = entries => Object.fromEntries(Object.entries(entries).map(([key, e]) => [key, {...p.clone(e.value), identity: identityOf(e)}]));
    const ops = [];
    for (const [entity, original] of Object.entries(s.bases)) {
      if (original.entry) base[entity] = p.clone(original.entry); else delete base[entity];
      const l = local[entity], b = original.entry, remote = cloud[entity];
      if (!l || b && (b.row.recipeOid !== l.row.recipeOid || b.row.promiseId !== l.row.promiseId) && remote?.row.recipeOid !== l.row.recipeOid) return {canMerge: false, reason: 'missing_content'};
      const derived = l.kind === 'note' ? ['plainText','contentHash','baseContentHash','baseMarkdown','updatedAt','modifiedBy'] : [];
      const fields = [...new Set([...Object.keys(b?.value || {}), ...Object.keys(l.value)])].filter(k => !derived.includes(k) && !same(b?.value[k] ?? null, l.value[k] ?? null));
      ops.push({id: entity, kind: original.operation, fields, complete: l.row.promiseId === null});
    }
    if (c.edits.some(e => e.value?.p5 !== true)) return {canMerge: false, reason: 'unsupported_feature'};
    if (c.edits.some(e => !p.own(s.bases, e.value.entityKey))) return {canMerge: false, reason: 'missing_base'};
    const input = {base: values(base), local: values(local), cloud: values(cloud), ops, noteConflictGenerations: {base: c.editBase.generation, local: c.editBase.generation, cloud: c.account.generation}};
    let result; try { result = canMerge(input); } catch { return {canMerge: false, reason: 'missing_base'}; } if (!result.canMerge) return result;
    const entries = {};
    for (const [entity, value] of Object.entries(result.tree)) {
      const {identity, ...merged} = value, source = cloud[entity] || local[entity];
      let business = merged;
      if (!source || identityOf(source) !== identity) return {canMerge: false, reason: 'identity_conflict'};
      if(source.kind==='note'){
        if(base[entity]&&cloud[entity]&&same(base[entity].value,cloud[entity].value)) business=p.clone(local[entity].value);
        else if(base[entity]&&local[entity]&&same(base[entity].value,local[entity].value)) business=p.clone(cloud[entity].value);
        // Text adoption never discards the planner's complete conflict union.
        if(p.own(merged,'noteConflicts'))business.noteConflicts=p.clone(merged.noteConflicts);
      }
      // As in the fixed Mini source, the business adapter owns derived fields.
      if (source.kind === 'note' && ![base[entity], local[entity], cloud[entity]].some(e => e && same({...e.value,noteConflicts:null}, {...business,noteConflicts:null}))) {
        if (!this.noteCodec) return {canMerge:false,reason:'unsupported_feature'};
        const derived=this.noteCodec(p.clone(business),{base:base[entity]?.value||null,local:local[entity]?.value||null,cloud:cloud[entity]?.value||null});
        const fields=['plainText','contentHash','baseContentHash','baseMarkdown','updatedAt','modifiedBy'];
        if (!derived || [...new Set([...Object.keys(business),...Object.keys(derived)])].some(k=>!fields.includes(k)&&!same(business[k]??null,derived[k]??null)) || derived.contentHash!==p.hash(p.utf8(derived.markdown)) || derived.baseContentHash!==p.hash(p.utf8(derived.baseMarkdown))) return {canMerge:false,reason:'unsupported_feature'};
        Object.assign(business,derived);
      }
      try { wire.split(source.kind, source.logicalId, business, entity,{deferNoteSegments:true}); } catch { return {canMerge: false, reason: 'unsupported_feature'}; }
      entries[entity] = {...p.clone(source), value: business};
    }
    try { this.preflight(current, entries); } catch { return {canMerge: false, reason: 'storage_pressure'}; }
    return {canMerge: true, entries};
  }
  preflight(current, entries) {
    // Reserve a conservative coexistence budget before offering merge. Native
    // writes still fail atomically if another process consumes space later.
    let bytes = p.jb(current.native).length * 2 + 32768;
    for (const [entity, e] of Object.entries(entries)) {
      const split = wire.split(e.kind, e.logicalId, e.value, entity,{deferNoteSegments:true}), plain = p.jb(split.meta).length + p.jb(split.state).length;
      let closure=plain+8240;
      if(e.kind==='note'){const budget=require('./sync-v2/note-segments').encode(split.state,{noteRevision:e.noteRevision||'0'.repeat(32),maxStreamBytes:2*1024*1024});if(budget.closureStoredBytesUpperBound)closure=budget.closureStoredBytesUpperBound+p.jb(split.meta).length+4120;}
      bytes += Math.ceil(closure * 4 / 3) + p.jb(e).length * 2 + 4096;
      if (!Number.isSafeInteger(bytes)) p.fail('storage_pressure');
    }
    const fs = require('node:fs'), space = fs.statfsSync(this.store.native.dir, {bigint: true});
    if (space.bavail * space.bsize < BigInt(bytes) + BigInt(this.store.native.diskReserveBytes)) p.fail('storage_pressure');
    return bytes;
  }
  async pendingChoice() {
    const current = await this.store.load(), c = current.manifest.state.control, s = stateOf(current);
    if (!c?.editChoice && !(c?.edits.length && c.editBase && p.d64(c.editBase.generation) < p.d64(c.account.generation))) return c?.pendingChoice ? {legacy: p.clone(c.pendingChoice), canMerge: false, reason: 'unsupported_feature'} : null;
    let plan = {canMerge: false, reason: 'missing_base'};
    if (s.initialized) { try { plan = await this.mergePlan(current); } catch { plan = {canMerge: false, reason: 'missing_content'}; } }
    return {...capture(current), capture: capture(current), canMerge: plan.canMerge, reason: plan.canMerge ? null : plan.reason};
  }
  async saveAction(current, selected, kind, payload, requestId, preparedRecovery = null, budget = this.window(), replacing = null) {
    budget.check();
    checkCapture(current, selected, replacing?.expectedVersion);
    if (stateOf(current).action && (!replacing || stateOf(current).action.requestId !== replacing.requestId)) p.fail('choice_pending');
    let snapshotHash = replacing?.snapshotHash || null;
    if (payload.source && payload.entries) {
      snapshotHash ||= this.store.native.snapshotHash(current.record.version);
      const base = payload.source === 'local' ? await this.entries(current) : await this.remote(current), changes = {}, removed = [];
      for (const [entity, entry] of Object.entries(payload.entries)) if (!base[entity] || !same(base[entity], entry)) changes[entity] = entry;
      for (const entity of Object.keys(base)) if (!p.own(payload.entries, entity)) removed.push(entity);
      payload = {...payload, snapshotHash, changes, removed}; delete payload.entries;
    }
    const text = p.canonical(payload);
    await this.store.commit(current.record.version, tx => {
      tx.state.p5 ||= newState(); const files = [], retained = payload.partFiles || payload.entryParts || [];
      // Split by code units without truncating JSON; parse only after rejoining.
      for (let offset = 0; offset < text.length; offset += 65536) { const name = 'p5-action-' + requestId + '-' + files.length; tx.put(name, text.slice(offset, offset + 65536)); files.push(name); }
      if (replacing) for (const name of replacing.files) if (!retained.includes(name) && !files.includes(name)) tx.drop(name);
      tx.state.p5.action = {kind, requestId, capture: p.clone(selected), expectedVersion: p.nextD64(current.record.version), phase: payload.preparing ? 'encoding' : 'prepared', files: [...files, ...retained], payloadFiles: files, snapshotHash, createdAtMillis: this.now(), preparedRecovery};
    });
    return this.resumeAction({deadline: budget.end});
  }
  async cloud(selected) {
    this.enabled(); const current = await this.store.load(); checkCapture(current, selected);
    p.nextD64(current.record.version);
    const budget = this.window(); await this.clock(); checkCapture(await this.store.load(), selected);
    const s = stateOf(current), c = current.manifest.state.control;
    if (c.pendingChoice || !s.initialized || !c.editChoice || c.edits.some(e => e.value?.p5 !== true)) p.fail('choice_pending');
    const local = await this.entries(current), cloud = await this.remote(current), recovery = s.keepDiscardedLocalChanges7Days ? await this.prepareRecovery(current, local, cloud, selected) : null;
    const requestId = id(), request = {scope: this.client.scope, requestId, choiceId: id(), expectedAccountRevision: selected.accountRevision, expectedRollbackGeneration: selected.generation, selectedLocalChangeRevision: selected.localChangeRevision};
    return this.saveAction(current, selected, 'cloud', {source: 'remote', entries: cloud, request}, requestId, recovery, budget);
  }
  async prepareRecovery(current, local, cloud, selected) {
    const s = stateOf(current), refsByEntity = {}, meta = {}, objects = {}, captured = Object.keys(s.bases);
    if (current.manifest.state.control.edits.some(e => !p.own(s.bases, e.value.entityKey))) p.fail('closure_incomplete');
    for (const entity of captured) {
      const e = local[entity]; if (!e || same(e.value, cloud[entity]?.value || null) && e.row.recipeOid === cloud[entity]?.row.recipeOid) continue;
      meta[entity] = {kind: e.kind, logicalId: e.logicalId, row: e.row}; refsByEntity[entity] = [];
      // Any referenced local body must survive independently of expiring cloud
      // history. Authenticate the whole sealed closure before authorizing loss.
      if (e.row.promiseId !== null) p.fail('closure_incomplete');
      if (e.row.recipeOid) {
        const item = s.bodies[e.row.recipeOid] && await this.store.get(current, s.bodies[e.row.recipeOid]); if (!item) p.fail('closure_incomplete');
        const recipe = require('./sync-v2/content-schema').openRecipe(p.base64url(item.bytes), e.row.recipeOid, this.client.scope, this.idKey, this.contentKeys, {entityKey: entity, bodyRevision: e.row.bodyRevision, opaqueContentId: e.row.opaqueContentId, contentBytes: e.row.contentBytes});
        const oids = [e.row.recipeOid, ...recipe.blocks.map(b => b.oid)], body = {recipeOid: e.row.recipeOid, objects: {}};
        for (const oid of oids) { const value = s.bodies[oid] && await this.store.get(current, s.bodies[oid]); if (!value) p.fail('closure_incomplete'); body.objects[oid] = value.bytes; objects[oid] = s.bodies[oid]; }
        refsByEntity[entity] = this.authenticateBody(body, entity).refs;
      }
      // No frozen CLI attachment decoder exists. Such a note cannot discard its
      // unique images on an incomplete proof. The edits stay fully readable.
      if (e.kind === 'note' && [e.value.markdown, e.value.baseMarkdown, ...(e.value.noteConflicts?.records || []).flatMap(r => [r.baseMarkdown, r.localMarkdown, r.remoteMarkdown])].some(text => /!\[|<img\b/i.test(text))) p.fail('closure_incomplete');
    }
    const flatten = entries => Object.fromEntries(Object.entries(entries).map(([key, e]) => [key, e.value]));
    const delta = recoveryDelta({local: flatten(local), editBase: {accountOid: current.manifest.state.control.editBase.accountOid, generation: current.manifest.state.control.editBase.generation}, bodyRefsByEntity: refsByEntity}, flatten(cloud), captured);
    // Body-only replacements also represent a lost change, even if metadata is
    // byte-identical. Add just that entity's original business value.
    for (const entity of Object.keys(meta)) if (!delta.changes.some(c => c.id === entity)) delta.changes.push({id: entity, kind: 'set', value: local[entity].value});
    delta.changes.sort((a, b) => a.id < b.id ? -1 : 1); delta.bodyRefs = [...new Set(Object.values(refsByEntity).flat())].sort();
    if (!delta.changes.length) return null;
    const now = this.now(); p.uint(now); if (s.trustedNow !== null && now < s.trustedNow) p.fail('clock_untrusted');
    const holder = {}; appendRecovery(holder, delta, {createdAtMillis: now, expiresAtMillis: p.uint(now + WEEK), localChangeRevision: selected.localChangeRevision, accountOid: selected.accountOid}, this.#recoveryKey);
    const bytes = p.jb(holder).length + (await Promise.all(Object.keys(objects).map(async oid => p.base64url((await this.store.get(current, objects[oid])).bytes).length))).reduce((n, x) => n + x, 0);
    const existingOids = [...new Set(s.recoveryPins.flatMap(pin => pin.bodyRefs))].filter(oid => !p.own(objects, oid));
    let existing = p.jb({recovery: s.recovery, pins: s.recoveryPins, meta: s.recoveryMeta}).length;
    for (const oid of existingOids) { const value = s.bodies[oid] && await this.store.get(current, s.bodies[oid]); if (!value) p.fail('closure_incomplete'); existing += p.base64url(value.bytes).length; }
    if (!Number.isSafeInteger(bytes + existing) || bytes + existing > this.recoveryQuotaBytes) p.fail('quota_exceeded');
    return {copy: holder.recovery[0], pin: holder.recoveryPins[0], meta, objects};
  }
  async local(selected) { return this.resolvePublication('local', selected); }
  async merge(selected) { return this.resolvePublication('merge', selected); }
  async publish(selected) { return this.resolvePublication('normal', selected); }
  async resolvePublication(choice, selected) {
    this.enabled(); const current = await this.store.load(); checkCapture(current, selected);
    p.nextD64(current.record.version);
    const budget = this.window(); await this.clock(); checkCapture(await this.store.load(), selected);
    const s = stateOf(current), c = current.manifest.state.control;
    if (!s.initialized || (choice !== 'normal' && !c.editChoice) || (choice === 'normal' && c.editChoice) || c.pendingChoice || c.edits.some(e => e.value?.p5 !== true)) p.fail('choice_pending');
    let values = await this.entries(current);
    if (choice === 'merge' || choice === 'normal') { const plan = await this.mergePlan(current); if (!plan.canMerge) throw failure('merge_unavailable', false, null, {reason: plan.reason}); values = plan.entries; }
    this.preflight(current, values);
    return this.saveAction(current, selected, choice, {preparing: true, source: 'local', entries: values}, id(), null, budget);
  }
  async preparePublication(current, action, budget) {
    const input = await this.actionPayload(current, action), entries = input.entries;
    const dirty = new Set([...Object.keys(stateOf(current).bases), ...Object.keys(input.changes || {})]);
    const remote = await this.remote(current);
    const keys = Object.keys(entries).filter(key => dirty.has(key) || !entries[key].encoding || remote[key] && (!same(remote[key].value, entries[key].value) || remote[key].row.recipeOid !== entries[key].row.recipeOid)).sort();
    let cursor = action.encodeCursor || 0, parts = action.entryParts || [];
    while (cursor < keys.length) {
      budget.check(); this.checkAction(await this.store.load(), action);
      const batch = Object.fromEntries(keys.slice(cursor, cursor + 32).map(k => [k, entries[k]]));
      const encoded = await this.encode(batch, () => {}, {trees: false, remote});
      const changed = Object.fromEntries(Object.entries(encoded.entries).filter(([key, value]) => !same(entries[key], value)));
      if (!Object.keys(changed).length && !encoded.objects.length && !encoded.tables.length && cursor + 32 < keys.length) { cursor += 32; await new Promise(resolve => setImmediate(resolve)); continue; }
      current = await this.store.load(); this.checkAction(current, action);
      await this.store.commit(current.record.version, tx => {
        if (Object.keys(changed).length || encoded.objects.length || encoded.tables.length) {
          const name = 'p5-build-' + action.requestId + '-' + cursor;
          const text = p.canonical({entries: changed, objects: encoded.objects, tables: encoded.tables}), chunks = [];
          for (let offset = 0; offset < text.length; offset += 65536) {
            const chunk = name + '-' + chunks.length; tx.put(chunk, text.slice(offset, offset + 65536)); chunks.push(chunk);
          }
          tx.put(name, {chunks}); parts = [...parts, name]; tx.state.p5.action.files.push(name, ...chunks);
        }
        tx.state.noteSegmentBindings={...(tx.state.noteSegmentBindings||{}),...encoded.noteBindings};
        tx.state.p5.action.encodeCursor = Math.min(keys.length, cursor + 32); tx.state.p5.action.entryParts = parts;
        tx.state.p5.action.expectedVersion = p.nextD64(current.record.version);
      });
      this.collect();
      cursor = Math.min(keys.length, cursor + 32); current = await this.store.load(); action = stateOf(current).action;
      await new Promise(resolve => setImmediate(resolve));
    }
    for (const name of parts) Object.assign(entries, (await this.entryPart(current, name)).entries);
    budget.check(); this.checkAction(await this.store.load(), action);
    const prepared = this.encodeTree(entries, stateOf(current), current.manifest.state.control.account.oid), c = current.manifest.state.control, s = stateOf(current), choice = action.kind;
    const currentAccount = accountWire(c.account), device = await this.deviceRef(), signer = this.signer(); budget.check();
    const mergedParents = choice === 'merge' && s.offlineCommit ? [s.offlineCommit] : [];
    const signed = await signer.commit({version: 2, scope: this.client.scope, authorDeviceId: this.client.deviceId, deviceSequence: '0', previousOwnCommit: device.commitOid, mergedParents,
      accountParent: currentAccount.commitOid, rollbackGeneration: currentAccount.rollbackGeneration, operation: {kind: choice === 'normal' ? 'normal' : 'resolve-' + choice, rollbackTarget: null, resolvesGeneration: choice === 'normal' ? null : currentAccount.rollbackGeneration}, treeRoot: prepared.treeRoot, indexComplete: true, requiredFeatures: [], observedRefs: [], createdAtMillis: this.now()});
    const requestId = action.requestId, request = await signer.updates(signed, currentAccount, device, requestId, this.now());
    prepared.objects.push({oid: signed.oid, bytes: Buffer.from(p.jb({body: signed.body, signature: signed.signature})).toString('base64url')});
    const payload = {...input, preparing: false, entryParts: parts, partFiles: action.files.filter(n => !action.payloadFiles.includes(n)), ...prepared, signed, request, window: device.window}; delete payload.entries;
    return this.saveAction(await this.store.load(), Object.freeze(p.clone(action.capture)), choice, payload, requestId, null, budget, action);
  }
  async deviceRef(window = null) {
    window ||= await this.client.negotiate(); const r = window.refs.find(r => r.deviceId === this.client.deviceId);
    return r ? {commitOid: r.commitOid, revision: r.refRevision, window} : {commitOid: null, revision: '0', window};
  }
  async encode(values, guard = () => {}, {trees = true, remote = null} = {}) {
    const versions = Object.keys(this.contentKeys).map(Number).filter(Number.isSafeInteger).sort((a, b) => b - a), keyVersion = versions[0];
    if (!keyVersion || !this.contentKeys[keyVersion]) p.fail('authentication_required');
    const objects = [], tables = [], entries = p.clone(values), signer = await this.signer().load(), noteBindings={};
    const current = await this.store.load();
    remote ||= await this.remote(current);
    const segmentCodec=require('./sync-v2/note-segments'), closure=require('./sync-v2/note-closure');
    const seal = (type, plain, traffic=false) => { const bytes=p.jb(plain), result = p.sealCandidate({idKey: this.idKey, contentKey: this.contentKeys[keyVersion], scope: this.client.scope, keyVersion, type, plain:bytes}); objects.push({oid: result.oid, bytes: result.sealedBase64,...(traffic?{noteTraffic:true,plainBytes:bytes.length}:{})}); return result.oid; };
    for (const [entity, entry] of Object.entries(entries).sort(([a], [b]) => a < b ? -1 : 1)) {
      guard();
      const split = wire.split(entry.kind, entry.logicalId, entry.value, entity,{deferNoteSegments:true});
      const prior = remote[entity];
      if (prior && (!same(prior.value, entry.value) || prior.row.recipeOid !== entry.row.recipeOid)) entry.row.rowSequence = p.nextD64(String(p.d64(entry.row.rowSequence) > p.d64(prior.row.rowSequence) ? p.d64(entry.row.rowSequence) : p.d64(prior.row.rowSequence)));
      if (p.entity(this.idKey, this.client.scope.repoId, entry.kind, entry.logicalId) !== entity) p.fail('identity_conflict');
      if(entry.kind==='note'){
        // A local branch owns its persisted binding. A received parent is only
        // a fallback before this branch selects one. Deletions end a lifetime.
        const binding=current.manifest.state.noteSegmentBindings?.[entity], received=prior?.noteRevision||null, deleted=entry.value.deleted===true;
        const invalidated=binding?binding.invalidated===true||binding.deleted===true:prior?.value.deleted===true;
        let revision=deleted||!invalidated?binding?.noteRevision||received:null;
        if(segmentCodec.measure(split.state).shortPlainBytes>segmentCodec.LIMIT){
          if(!this.client.noteSegmentsWrite())p.fail('feature_disabled');
          revision||=id();
        }
        const cache=revision&&revision===received?closure.reusable(prior?.noteCache,{scope:this.client.scope,idKey:this.idKey,contentKeys:this.contentKeys,keys:this.reader.keys}):new Map();
        const byOid=new Map((prior?.noteCache||[]).map(v=>[v.oid,v])), nextCache=[];
        const encoded=segmentCodec.encode(split.state,{scope:this.client.scope,noteRevision:revision,maxStreamBytes:2*1024*1024,seal:value=>{
          const plain=p.jb(value),hit=cache.get(p.hash(plain));
          if(hit&&Buffer.from(hit.plain).equals(Buffer.from(plain))){nextCache.push(byOid.get(hit.oid));return hit.oid;}
          const oid=seal('state',value,true),table=require('./sync-v2/control').stateRefs(this.client.scope,oid,[],signer.privateHex),bytes=p.jb(table);
          tables.push(table);nextCache.push({oid,bytes:objects.at(-1).bytes,table:{bytes:Buffer.from(bytes).toString('base64url'),info:{scope:this.client.scope,parentOid:oid,refsOid:p.oid('state-refs',bytes),authorDeviceId:this.client.deviceId,keyId:signer.keyId,totalBytes:bytes.length}}});return oid;
        }});
        if(encoded.closureStoredBytesUpperBound>2*1024*1024)p.fail('storage_pressure');
        split.state=encoded.state;entry.noteCache=nextCache;
        entry.noteRevision=encoded.form==='segmented'?revision:null;
        if(encoded.form==='segmented')noteBindings[entity]={noteRevision:revision,deleted,...(deleted?{invalidated:true}:{})};
        else if(binding||received)noteBindings[entity]=invalidated||deleted?{...(binding?.noteRevision||received?{noteRevision:binding?.noteRevision||received}:{}),deleted,invalidated:true}:{noteRevision:revision,deleted:false};
      }
      const encoding = prior ? encodedEntry(prior).encoding : {};
      const meta = p.hash(p.jb(split.meta)), state = p.hash(p.jb(split.state));
      const metaOid = encoding.meta === meta ? encoding.metaOid : seal('meta', split.meta), stateOid = encoding.state === state ? encoding.stateOid : seal('state', split.state,!!split.state.payload.segmentedNote);
      // Mini build: an unchanged row keeps its accepted public features; a
      // rewritten row declares none (this writer emits no row features).
      const features = prior && encoding.metaOid === metaOid && encoding.stateOid === stateOid ? p.clone(prior.row.requiredFeatures) : [];
      // Mini build derives the row flag from the value. A merge entry carries
      // the cloud row, so a published deletion must not keep its live flag.
      entry.row = {...entry.row, metaOid, stateOid, deleted: entry.value.deleted === true, requiredFeatures: features}; validateRow(entry.row);
      entry.encoding = {meta, state, metaOid, stateOid};
      if (encoding.stateOid !== stateOid) tables.push(require('./sync-v2/control').stateRefs(this.client.scope, stateOid, split.state.noteSegments, signer.privateHex));
    }
    if (!trees) return {entries, objects, tables, noteBindings};
    const tree = this.encodeTree(entries, stateOf(current), current.manifest.state.control.account.oid);
    return {entries, tables, noteBindings, ...tree, objects: [...objects, ...tree.objects]};
  }
  encodeTree(entries, saved, accountOid) {
    const objects = [], treeOids = [], known = new Set(saved.treeAccount === accountOid ? saved.treeOids || [] : []);
    const rows = Object.values(entries).map(e => e.row).sort((a, b) => a.entityKey < b.entityKey ? -1 : 1);
    const visit = (values, prefix) => {
      let body = {version: 2, scope: this.client.scope, form: 'leaf', prefix, rows: values};
      if (values.length > 256 || p.jb(body).length > 262144) {
        if (prefix.length >= 64) p.fail('object_too_large'); const children = [];
        for (const digit of '0123456789abcdef') { const group = values.filter(r => r.entityKey[prefix.length] === digit); if (group.length) children.push({digit, oid: visit(group, prefix + digit), count: group.length}); }
        body = {version: 2, scope: this.client.scope, form: 'node', prefix, children};
      }
      const bytes = p.jb(body), oid = p.oid('tree', bytes); treeOids.push(oid);
      if (!known.has(oid)) objects.push({oid, bytes: Buffer.from(bytes).toString('base64url')}); return oid;
    };
    const treeRoot = visit(rows, ''); return {objects, treeRoot, treeOids};
  }
  async readTarget(target, windowId, guard = () => {}) {
    guard();
    // A reopened session can use the immutable author bindings authenticated in
    // its persisted accepted state. A future normal read still refreshes them.
    this.reader.keys ||= (await this.store.load()).manifest.state.authorBindings;
    if (!this.reader.keys) p.fail('authentication_required');
    const bytes = await this.client.rawGet(target, windowId), signed = require('./sync-v2/control').signedCommit(bytes, target, this.client.scope, this.reader.keys);
    const supported = this.reader.noteSegmentsSupported === false ? [] : undefined;
    require('./sync-v2/snapshot').features(signed.body.requiredFeatures, supported);
    const entries = {}, seen = new Set();
    const visit = async (oid, prefix) => {
      guard();
      if (seen.has(oid)) p.fail('invalid_schema'); seen.add(oid);
      const bytes = (await this.client.objects([oid], windowId)).get(oid); if (p.oid('tree', bytes) !== oid || bytes.length > 262144) p.fail('hash_mismatch');
      const tree = require('./sync-v2/envelope').parse(bytes, true); if (tree.version !== 2 || tree.prefix !== prefix || !same(tree.scope, this.client.scope)) p.fail('invalid_schema');
      if (tree.form === 'leaf') {
        p.exact(tree, ['version', 'scope', 'form', 'prefix', 'rows']); if (!Array.isArray(tree.rows) || tree.rows.length > 256) p.fail('invalid_schema'); let previous = '';
        for (const row of tree.rows) {
          guard();
          validateRow(row, supported); if (!row.entityKey.startsWith(prefix) || row.entityKey <= previous) p.fail('invalid_schema'); previous = row.entityKey;
          const objects = await this.client.objects([row.metaOid, row.stateOid], windowId), env = require('./sync-v2/envelope');
          const meta = env.open(objects.get(row.metaOid), row.metaOid, this.client.scope, this.idKey, this.contentKeys).value, state = env.open(objects.get(row.stateOid), row.stateOid, this.client.scope, this.idKey, this.contentKeys).value;
          const closed=await require('./sync-v2/note-closure').read(this.reader,state,row.stateOid,objects.get(row.stateOid),windowId,guard);
          const value = wire.join(meta, closed.state,{reassembled:!!state.payload.segmentedNote});
          if (meta.entityKey !== row.entityKey || state.entityKey !== row.entityKey || p.entity(this.idKey, this.client.scope.repoId, meta.kind, meta.logicalId) !== row.entityKey || (value.deleted === true) !== row.deleted) p.fail('invalid_schema');
          entries[row.entityKey] = {kind: meta.kind, logicalId: meta.logicalId, value, row,encoding:{meta:p.hash(p.jb(meta)),state:p.hash(p.jb(state)),metaOid:row.metaOid,stateOid:row.stateOid},...(meta.kind==='note'?{noteRevision:state.payload.noteRevision||null,noteCache:closed.segments.map(s=>({...s,table:{...s.table,bytes:typeof s.table.bytes==='string'?s.table.bytes:Buffer.from(s.table.bytes).toString('base64url')}}))}:{})};
        }
        return {count: tree.rows.length, rowBytes: tree.rows.reduce((n, r) => n + p.jb(r).length, 0)};
      }
      p.exact(tree, ['version', 'scope', 'form', 'prefix', 'children']); if (tree.form !== 'node' || prefix.length >= 64 || !Array.isArray(tree.children) || !tree.children.length || tree.children.length > 16) p.fail('invalid_schema');
      let previous = '', count = 0, rowBytes = 0;
      for (const child of tree.children) { p.exact(child, ['digit', 'oid', 'count']); if (!/^[a-f0-9]$/.test(child.digit) || child.digit <= previous || p.uint(child.count, 1000000) < 1) p.fail('invalid_schema'); previous = child.digit; p.objectOid(child.oid, 'tree'); const result = await visit(child.oid, prefix + child.digit); if (result.count !== child.count) p.fail('invalid_schema'); count += child.count; rowBytes += result.rowBytes; }
      if (count > 1000000) p.fail('object_too_large');
      if (count <= 256 && p.jb({version: 2, scope: this.client.scope, form: 'leaf', prefix, rows: []}).length + rowBytes + Math.max(0, count - 1) <= 262144) p.fail('invalid_schema');
      return {count, rowBytes};
    };
    await visit(signed.body.treeRoot, ''); return {signed, entries, treeOids: [...seen]};
  }
  async rollback(targetCommitOid, selected) {
    this.enabled('historyRestore'); p.objectOid(targetCommitOid, 'commit'); const current = await this.store.load(); checkCapture(current, selected);
    p.nextD64(current.record.version);
    const budget = this.window(); await this.clock(); checkCapture(await this.store.load(), selected);
    if (stateOf(current).action) p.fail('choice_pending');
    const requestId = id(), prepared = await this.client.request('POST', '/history/prepare', {scope: this.client.scope, requestId, targetCommitOid, expectedAccountRevision: selected.accountRevision, expectedRollbackGeneration: selected.generation});
    p.exact(prepared, ['version', 'scope', 'targetCommitOid', 'treeRoot', 'leaseId', 'expiresAtMillis']); p.hexBytes(prepared.leaseId, 16); p.uint(prepared.expiresAtMillis); p.objectOid(prepared.treeRoot, 'tree');
    if (prepared.targetCommitOid !== targetCommitOid || prepared.expiresAtMillis <= this.now()) p.fail('snapshot_expired');
    const window = await this.client.negotiate(), target = await this.readTarget(targetCommitOid, window.windowId, budget.check);
    if (target.signed.body.treeRoot !== prepared.treeRoot) p.fail('hash_mismatch');
    // Authenticate membership on the actual account-parent path. A signed
    // unrelated target is not evidence of this account's history.
    await this.reader.ancestry(selected.accountOid, targetCommitOid, budget.check);
    const device = await this.deviceRef(window), signer = this.signer(), signed = await signer.commit({version: 2, scope: this.client.scope, authorDeviceId: this.client.deviceId, deviceSequence: '0', previousOwnCommit: device.commitOid,
      mergedParents: targetCommitOid === device.commitOid ? [] : [targetCommitOid], accountParent: selected.accountOid, rollbackGeneration: p.nextD64(selected.generation), operation: {kind: 'rollback', rollbackTarget: targetCommitOid, resolvesGeneration: null}, treeRoot: prepared.treeRoot, indexComplete: true, requiredFeatures: [], observedRefs: [], createdAtMillis: this.now()});
    const publishId = id(), request = await signer.updates(signed, accountWire(current.manifest.state.control.account), device, publishId, this.now());
    return this.saveAction(await this.store.load(), selected, 'rollback', {entries: target.entries, treeOids: target.treeOids, objects: [{oid: signed.oid, bytes: Buffer.from(p.jb({body: signed.body, signature: signed.signature})).toString('base64url')}], tables: [], signed, target: target.signed, request, lease: prepared, window}, publishId, null, budget);
  }
  async actionPayload(current, action, materialize = true) {
    const chunks = []; for (const name of action.payloadFiles || action.files) { const text = await this.store.get(current, name); if (typeof text !== 'string') p.fail('invalid_projection_state'); chunks.push(text); }
    const payload = require('./sync-v2/envelope').parse(p.utf8(chunks.join('')), true);
    if (!materialize) return payload;
    if (payload.snapshotHash) {
      const snapshot = this.store.snapshot(this.store.native.readSnapshot(payload.snapshotHash).state);
      payload.entries = payload.source === 'local' ? await this.entries(snapshot) : await this.remote(snapshot);
      for (const key of payload.removed) delete payload.entries[key]; Object.assign(payload.entries, payload.changes);
    }
    for (const name of payload.entryParts || []) Object.assign(payload.entries, (await this.entryPart(current, name)).entries);
    return payload;
  }
  async entryPart(current, name) {
    const value = await this.store.get(current, name); if (!value?.chunks) return value;
    const chunks = []; for (const file of value.chunks) chunks.push(await this.store.get(current, file));
    return require('./sync-v2/envelope').parse(p.utf8(chunks.join('')), true);
  }
  checkAction(current, action) {
    checkCapture(current, Object.freeze(p.clone(action.capture)), action.expectedVersion);
    if (!same(stateOf(current).action, action)) p.fail('choice_stale');
  }
  async resumeAction({deadline} = {}) {
    let current = await this.store.load(), action = stateOf(current).action;
    if (!action) return (stateOf(current).unresolvedActions || []).length ? {status: 'awaiting-remote', ...await this.reconcileActions()} : {status: 'idle'};
    this.enabled(action.kind === 'rollback' ? 'historyRestore' : 'choices');
    const budget = this.window(deadline); await this.clock();
    p.nextD64(current.record.version);
    if (action.phase === 'encoding') { this.checkAction(current, action); return this.preparePublication(current, action, budget); }
    const payload = await this.actionPayload(current, action);
    if (action.phase === 'rejected') throw failure(action.error, false);
    if (action.phase === 'confirmed-stale') p.fail('choice_stale');
    try { this.checkAction(current, action); }
    catch (error) {
      if (['attempted', 'stale-unknown'].includes(action.phase)) {
        // A new edit never prevents resolving the remote ambiguity. Record the
        // outcome without applying or confirming any part of the new local tail.
        const known = await this.client.requestResult(action.requestId);
        if (known.status === 'succeeded') {
          this.validateResponse(action, payload, known.response);
          const latest = await this.store.load(); await this.store.commit(latest.record.version, tx => {
            if (tx.state.p5.action?.requestId !== action.requestId) p.fail('choice_stale');
            tx.state.p5.action.phase = 'confirmed-stale'; tx.state.p5.action.response = p.clone(known.response);
          });
        } else if (known.status === 'unknown' && known.response === null) {
          const latest = await this.store.load(); await this.store.commit(latest.record.version, tx => {
            if (tx.state.p5.action?.requestId !== action.requestId) p.fail('choice_stale');
            tx.state.p5.action.phase = 'stale-unknown';
          });
        }
      }
      throw error;
    }
    const guard = async () => { budget.check(); this.client.check(); this.enabled(action.kind === 'rollback' ? 'historyRestore' : 'choices'); this.checkAction(await this.store.load(), action); };
    const progress = async (field, through) => {
      const latest = await this.store.load(); this.checkAction(latest, action);
      await this.store.commit(latest.record.version, tx => { tx.state.p5.action[field] = through; tx.state.p5.action.expectedVersion = p.nextD64(latest.record.version); });
      if (through % 16 === 0) this.collect();
      current = await this.store.load(); action = stateOf(current).action;
    };
    // Query even on the first attempt. The same durable ID and bytes survive a
    // response loss; reopening never creates a second rollback generation.
    const known = await this.client.requestResult(action.requestId); await guard();
    p.exact(known, ['version', 'scope', 'status', 'response']);
    let response;
    if (known.status === 'succeeded') response = known.response;
    else if (known.status === 'unknown' && known.response === null) {
      if (action.kind !== 'cloud') {
        for await(const table of this.actionItems(current,payload,'tables'))if(table.body.segmentOids.length&&!this.client.noteSegmentsWrite())p.fail('feature_disabled');
        if (payload.lease && payload.lease.expiresAtMillis <= this.now()) p.fail('snapshot_expired');
        await this.client.withUploadWindow(payload.window, {commitOid: action.capture.accountOid, revision: action.capture.accountRevision, rollbackGeneration: action.capture.generation}, async () => {
          let index = 0;
          for await (const object of this.actionItems(current, payload, 'objects')) {
            if (index++ < (action.uploadObjects || 0)) continue;
            if(object.noteTraffic)await this.noteSchedule.take(object.plainBytes,guard);
            await this.client.upload(object.oid, p.base64url(object.bytes), id(), {guard, timeout: budget.timeout});
            await progress('uploadObjects', index); await guard();
          }
        });
        let index = 0;
        for await (const table of this.actionItems(current, payload, 'tables')) {
          if (index++ < (action.uploadTables || 0)) continue;
          await this.client.request('POST', '/state-refs', table, {timeout: budget.timeout()}); await progress('uploadTables', index); await guard();
        }
        await this.ensureBodies(payload.entries, guard); await guard();
        if (action.phase === 'prepared' && payload.request.account.body.expiresAtMillis <= this.now() + 1000) {
          // A prepared request has never crossed the durable send boundary.
          // Refresh only its HTTP signature lifetime after a long upload. Keep
          // the original commit, ID, expected refs and complete Capture. Once
          // attempted, every retry uses the original bytes without re-signing.
          const request = await this.signer().updates(payload.signed, {commitOid: action.capture.accountOid, revision: action.capture.accountRevision, rollbackGeneration: action.capture.generation}, {commitOid: payload.request.device.body.expectedOid, revision: payload.request.device.body.expectedRevision}, action.requestId, this.now());
          current = await this.store.load(); this.checkAction(current, action);
          const raw = await this.actionPayload(current, action, false); raw.request = request;
          const text = p.canonical(raw), previous = action.payloadFiles || action.files;
          await this.store.commit(current.record.version, tx => {
            const files = [];
            for (let offset = 0; offset < text.length; offset += 65536) { const name = 'p5-request-' + action.requestId + '-' + current.record.version + '-' + files.length; tx.put(name, text.slice(offset, offset + 65536)); files.push(name); }
            for (const name of previous) tx.drop(name);
            tx.state.p5.action.files = [...action.files.filter(n => !previous.includes(n)), ...files]; tx.state.p5.action.payloadFiles = files; tx.state.p5.action.expectedVersion = p.nextD64(current.record.version);
          }, latest => this.checkAction(latest, action));
          payload.request = request; current = await this.store.load(); action = stateOf(current).action; await guard();
        }
      }
      current = await this.store.load();
      const retryOfUncertain = action.phase === 'attempted';
      await this.store.commit(current.record.version, tx => { tx.state.p5.action.phase = 'attempted'; tx.state.p5.action.expectedVersion = p.nextD64(current.record.version); });
      current = await this.store.load(); action = stateOf(current).action;
      try { response = action.kind === 'cloud' ? await this.client.request('POST', '/choices/cloud', payload.request, {timeout: budget.timeout()}) : await this.client.publish(payload.request, {timeout: budget.timeout()}); }
      catch (error) {
        if (['choice_stale', 'rollback_conflict', 'ref_conflict', 'snapshot_expired', 'closure_incomplete', 'signature_invalid', 'invalid_schema'].includes(error.code)) {
          const latest = await this.store.load(); await this.store.commit(latest.record.version, tx => {
            if (tx.state.p5.action?.requestId !== action.requestId) p.fail('choice_stale');
            tx.state.p5.action.phase = retryOfUncertain ? 'stale-unknown' : 'rejected'; tx.state.p5.action.error = error.code;
          });
        }
        throw error;
      }
    } else p.fail('invalid_schema');
    await guard(); this.validateResponse(action, payload, response);
    if (action.preparedRecovery && action.preparedRecovery.copy.header.expiresAtMillis <= this.now()) {
      const latest = await this.store.load(); this.checkAction(latest, action);
      await this.store.commit(latest.record.version, tx => { tx.state.p5.action.phase = 'confirmed-stale'; tx.state.p5.action.error = 'recovery_expired'; tx.state.p5.action.response = p.clone(response); });
      p.fail('recovery_expired');
    }
    current = await this.store.load(); this.checkAction(current, action);
    await this.store.commit(current.record.version, tx => this.finish(tx, action, payload, response), latest => this.checkAction(latest, action));
    this.collect();
    const applied = stateOf(await this.store.load()).lastAction.applied;
    return {status: applied ? 'applied' : 'awaiting-user', cloudAccepted: true, applied, response, ...(this.cleanupError ? {cleanupPending: true} : {})};
  }
  async cancelAction() {
    const current = await this.store.load(), action = stateOf(current).action;
    if (!action) return {cancelled: false};
    // Detach ambiguous attempts without claiming remote cancellation. Retain
    // the exact request and signed result proof, not an abandoned library copy.
    const uncertain = ['attempted', 'stale-unknown'].includes(action.phase);
    const payload = uncertain ? await this.actionPayload(current, action, false) : null;
    await this.store.commit(current.record.version, tx => {
      for (const name of action.files) tx.drop(name);
      if (uncertain) {
        const file = 'p5-abandoned-' + action.requestId, proof = {request: payload.request, ...(payload.signed ? {signed: payload.signed} : {})};
        tx.put(file, p.canonical(proof)); tx.state.p5.unresolvedActions ||= [];
        tx.state.p5.unresolvedActions.push({kind: action.kind, requestId: action.requestId, capture: action.capture, phase: 'cancelled-unknown', files: [file], payloadFiles: [file], createdAtMillis: action.createdAtMillis});
      }
      tx.state.p5.lastAction = {requestId: action.requestId, kind: action.kind, applied: false, phase: action.phase}; delete tx.state.p5.action;
    }); this.collect(); return uncertain ? {cancelled: true, remoteOutcome: 'unknown', requestId: action.requestId, retainedRequest: true} : {cancelled: true};
  }
  async reconcileActions() {
    let pending = 0, succeeded = 0;
    const saved = stateOf(await this.store.load());
    for (const action of saved.unresolvedActions || []) {
      const known = await this.client.requestResult(action.requestId);
      if (known.status === 'unknown' && known.response === null) { pending++; continue; }
      if (known.status !== 'succeeded') p.fail('invalid_schema');
      const current = await this.store.load(), payload = await this.actionPayload(current, action);
      this.validateResponse(action, payload, known.response);
      await this.store.commit(current.record.version, tx => {
        tx.state.p5.unresolvedActions = tx.state.p5.unresolvedActions.filter(a => a.requestId !== action.requestId);
        for (const name of action.files) tx.drop(name);
        tx.state.p5.lastAbandonedResult = {requestId: action.requestId, kind: action.kind, response: p.clone(known.response), applied: false};
      }); succeeded++;
    }
    this.collect(); return {pending, succeeded};
  }
  async *actionItems(current, payload, field) {
    for (const name of payload.entryParts || []) for (const item of (await this.entryPart(current, name))[field]) yield item;
    for (const item of payload[field] || []) yield item;
  }
  async ensureBodies(entries, guard = async () => {}) {
    const oids = [...new Set(Object.values(entries).map(e => e.row.recipeOid).filter(Boolean))].sort(); if (!oids.length) return;
    const window = await this.client.negotiate();
    for (const oid of oids) {
      await guard();
      const v = await this.client.request('POST', '/objects/have-want', {scope: this.client.scope, windowId: window.windowId, oids: [oid]});
      p.exact(v, ['version', 'scope', 'windowId', 'objects']); const object = v.objects?.[0];
      if (v.windowId !== window.windowId || !Array.isArray(v.objects) || v.objects.length !== 1 || object?.oid !== oid || object.status !== 'present') throw failure('closure_incomplete', true, null, {missing: [oid]});
      require('./sync-v2/content-schema').receipt(object.receipt, this.client.scope, this.client.serviceKey.publicHex, this.now(), oid, object.totalBytes, object.totalBytes, '(?:recipe|blob)');
      // Backend performs its own full recipe/blob closure check under CAS/GC.
      // Presence here is never used to authorize local eviction.
    }
  }
  validateResponse(action, payload, response) {
    if (action.kind === 'cloud') {
      p.exact(response, ['version', 'scope', 'choiceId', 'account', 'auditRevision', 'confirmedAccount']); account(response.account); account(response.confirmedAccount); p.d64(response.auditRevision);
      if (!same(response.account, response.confirmedAccount) || response.choiceId !== payload.request.choiceId || !same(normalized(response.confirmedAccount), {oid: action.capture.accountOid, revision: action.capture.accountRevision, generation: action.capture.generation})) p.fail('choice_stale');
    } else {
      p.exact(response, ['version', 'scope', 'account', 'device', 'serverRevision']); account(response.account); p.d64(response.serverRevision); p.exact(response.device, ['ref', 'commitOid', 'revision']); p.d64(response.device.revision);
      const request = payload.request;
      if (response.account.commitOid !== payload.signed.oid || response.account.rollbackGeneration !== payload.signed.body.rollbackGeneration || response.account.revision !== p.nextD64(request.account.body.expectedRevision) || response.device.ref !== request.device.body.ref || response.device.commitOid !== payload.signed.oid || response.device.revision !== (request.device.body.expectedOid === payload.signed.oid ? request.device.body.expectedRevision : p.nextD64(request.device.body.expectedRevision))) p.fail('invalid_schema');
    }
    if (response.version !== 2 || !same(response.scope, this.client.scope)) p.fail('scope_mismatch');
  }
  finish(tx, action, payload, response) {
    const s = tx.state.p5, c = tx.state.control, dirtyRollback = action.kind === 'rollback' && c.edits.length > 0, proof = tx.state.currentRemote;
    if (action.kind !== 'cloud') {
      const headers = Object.entries(tx.state.longTermHeaders || {}).map(([oid, h]) => ({oid, ...h})); if (payload.target) headers.push(payload.target);
      const pins = new HeadPins(c.headPins, headers), keys = Object.fromEntries(Object.entries(tx.state.authorBindings || {}).map(([key, value]) => [key, value.publicHex]));
      const observed = pins.observe(payload.signed, [], keys); if (observed.error) p.fail(observed.error);
      c.headPins = p.clone(pins.state); c.account = normalized(response.account); c.rollbackGeneration = c.account.generation; c.lastSeen = c.account.generation; c.lastSeenAccountOid = c.account.oid; c.lastSeenAccountRevision = c.account.revision;
      tx.state.longTermHeaders ||= {}; tx.state.longTermHeaders[payload.signed.oid] = {body: payload.signed.body, signature: payload.signed.signature};
      // The backend retains every historical header. Locally keep only the
      // accepted heads needed for author pins; old payloads are not a history UI.
      const needed = new Set([c.account.oid, ...Object.values(c.headPins.authors).map(a => a.oid)]);
      tx.state.longTermHeaders = Object.fromEntries(Object.entries(tx.state.longTermHeaders).filter(([oid]) => needed.has(oid)));
    }
    this.saveRemote(tx, payload.entries);
    if (payload.treeOids) { s.treeOids = payload.treeOids; s.treeAccount = c.account.oid; }
    if (dirtyRollback) c.editChoice = p.clone(c.account);
    else {
      if (action.preparedRecovery) {
        const r = action.preparedRecovery; s.recovery.push(r.copy); s.recoveryPins.push(r.pin); s.recoveryMeta[r.copy.copyId] = {meta: r.meta, objects: r.objects}; s.trustedNow = r.copy.header.createdAtMillis;
      }
      this.applyEntries(tx, payload.entries); if (action.kind === 'cloud') followCloud(tx.state, payload.entries); s.initialized = true; s.bases = {}; s.applied = p.clone(c.account);
      c.activeGeneration = c.account.oid; c.applied = p.clone(c.account); c.edits = []; c.editChoice = null; c.editBase = {accountOid: c.account.oid, generation: c.account.generation};
      tx.state.p5.confirmedRevisions = action.capture.localChangeRevision;
      this.ack(s, c.account);
    }
    for (const name of action.files) tx.drop(name);
    s.lastAction = {requestId: action.requestId, kind: action.kind, account: p.clone(c.account), applied: !dirtyRollback}; delete s.action; this.dropUnreferencedBodies(tx);
    if (proof?.authBinding) tx.state.currentRemote = {...proof, commitOid: c.account.oid, treeRoot: payload.signed?.body.treeRoot || proof.treeRoot, status: c.pendingChoice || c.editChoice ? 'awaiting-user' : 'metadata-ready'};
  }
  ack(s, a) {
    if (!s.acks.some(x => x.commitOid === a.oid && x.refRevision === a.revision)) s.acks.push({scope: this.client.scope, requestId: id(), commitOid: a.oid, deviceId: this.client.deviceId, refRevision: a.revision, rollbackGeneration: a.generation});
  }
  async flushAcks() {
    this.enabled(); let count = 0, superseded = 0;
    for (;;) {
      const current = await this.store.load(), next = stateOf(current).acks[0]; if (!next) return {acknowledged: count, superseded};
      p.nextD64(current.record.version);
      const frontier = current.native.p5AppliedAck;
      if (frontier && p.d64(frontier.revision) >= p.d64(next.refRevision)) {
        if (frontier.revision === next.refRevision && (frontier.oid !== next.commitOid || frontier.generation !== next.rollbackGeneration)) p.fail('replay_detected');
        await this.store.commit(current.record.version, tx => { if (tx.state.p5.acks[0]?.requestId !== next.requestId) p.fail('choice_stale'); tx.state.p5.acks.shift(); }); superseded++; continue;
      }
      const response = await this.client.request('POST', '/acks/applied', next); p.exact(response, ['version', 'scope', 'accepted', 'serverRevision']); p.d64(response.serverRevision); if (response.accepted !== true) p.fail('invalid_schema');
      const latest = await this.store.load(); await this.store.commit(latest.record.version, tx => { if (tx.state.p5.acks[0]?.requestId === next.requestId) tx.state.p5.acks.shift(); tx.state.p5.confirmedAck = p.clone(next); }); count++;
    }
  }
  async maintainRecovery() {
    if (this.cleanupError) this.collect();
    const s = stateOf(await this.store.load());
    if (s.recovery.some(r => this.now() >= r.header.expiresAtMillis) && (s.trustedNow === null || this.now() >= s.trustedNow)) {
      try { await this.purgeRecovery(); }
      catch (error) { if (['transport_error', 'feature_disabled', 'temporarily_unavailable', 'clock_untrusted'].includes(error.code)) return; throw error; }
    }
  }
  async recoveryCopies() { await this.maintainRecovery(); return stateOf(await this.store.load()).recovery.map(r => ({copyId: r.copyId, createdAtMillis: r.header.createdAtMillis, expiresAtMillis: r.header.expiresAtMillis})); }
  dropUnreferencedBodies(tx) {
    const s = tx.state.p5, protectedOids = new Set([...s.recoveryPins.flatMap(pin => pin.bodyRefs), ...Object.values(s.bodyBindings || {}).flatMap(b => b.refs)]);
    // Current or unresolved local edits can still need any staged body. Only an
    // explicit successful choice/expiry releases this mode's unreferenced files.
    if (tx.state.control.edits.length || s.action) return;
    for (const [oid, name] of Object.entries(s.bodies)) if (!protectedOids.has(oid)) { tx.drop(name); delete s.bodies[oid]; }
  }
  async purgeRecovery() {
    await this.clock();
    const current = await this.store.load(), s = stateOf(current), now = this.now(); p.uint(now);
    if (s.trustedNow !== null && now < s.trustedNow) return {status: 'clock-untrusted', removed: 0};
    const count = s.recovery.length;
    await this.store.commit(current.record.version, tx => {
      tx.state.p5 ||= newState(); const state = tx.state.p5;
      const ids = new Set(state.recovery.map(copy => copy.copyId)), pins = new Set();
      for (const pin of state.recoveryPins) { p.exact(pin, ['copyId', 'bodyRefs', 'expiresAtMillis']); if (!ids.has(pin.copyId) || pins.has(pin.copyId)) p.fail('invalid_schema'); pins.add(pin.copyId); }
      if (pins.size !== ids.size) p.fail('invalid_schema');
      purgeRecoveryState(state, now); state.trustedNow = now;
      const live = new Set(state.recovery.map(r => r.copyId)); for (const copyId of Object.keys(state.recoveryMeta)) if (!live.has(copyId)) delete state.recoveryMeta[copyId]; this.dropUnreferencedBodies(tx);
    });
    this.collect(); return {removed: count - stateOf(await this.store.load()).recovery.length};
  }
  async restoreRecovery(copyId) {
    await this.clock();
    p.hexBytes(copyId, 16); const current = await this.store.load(), s = stateOf(current), copy = s.recovery.find(r => r.copyId === copyId);
    p.nextD64(current.record.version);
    if (!current.manifest.state.control.edits.length && s.applied?.oid !== current.manifest.state.control.account?.oid) p.fail('choice_stale');
    if (!copy) p.fail('recovery_expired'); const delta = decryptRecovery(copy, this.#recoveryKey, this.now()), meta = s.recoveryMeta[copyId];
    if (p.d64(current.manifest.state.control.localChangeRevision) + BigInt(delta.changes.length) > 18446744073709551615n) p.fail('counter_exhausted');
    if (!meta) p.fail('closure_incomplete'); const local = await this.entries(current), bindings = {};
    for (const [entity, original] of Object.entries(meta.meta)) if (original.row.recipeOid) {
      const objects = {}; for (const oid of delta.bodyRefs) { const value = s.bodies[oid] && await this.store.get(current, s.bodies[oid]); if (!value) p.fail('closure_incomplete'); objects[oid] = value.bytes; }
      const recipe = require('./sync-v2/content-schema').openRecipe(p.base64url(objects[original.row.recipeOid]), original.row.recipeOid, this.client.scope, this.idKey, this.contentKeys, {entityKey: entity, bodyRevision: original.row.bodyRevision});
      const refs = [original.row.recipeOid, ...recipe.blocks.map(b => b.oid)], exactObjects = Object.fromEntries(refs.map(oid => [oid, objects[oid]]));
      bindings[entity] = {recipeOid: original.row.recipeOid, refs: this.authenticateBody({recipeOid: original.row.recipeOid, objects: exactObjects}, entity).refs};
    }
    await this.store.commit(current.record.version, tx => {
      const state = tx.state.p5, c = tx.state.control;
      state.bodyBindings ||= {}; Object.assign(state.bodyBindings, bindings);
      if (!c.edits.length) c.editBase = {accountOid: c.account.oid, generation: c.account.generation};
      for (const change of delta.changes) {
        const original = meta.meta[change.id], old = local[change.id];
        if (change.kind === 'set' && !original || change.kind === 'remove' && !old) p.fail('closure_incomplete');
        const entry = change.kind === 'set' ? {kind: original.kind, logicalId: original.logicalId, row: original.row, value: change.value} : {...old, value: {...old.value, deleted: true}};
        wire.split(entry.kind, entry.logicalId, entry.value, change.id,{deferNoteSegments:true}); entry.row = {...entry.row, deleted: entry.value.deleted === true, rowSequence: p.nextD64(entry.row.rowSequence)};
        if (!p.own(state.bases, change.id)) state.bases[change.id] = {entry: old || null, operation: old ? 'update' : 'create'};
        const digest = entryDigest(entry), name = entryName(digest), previous = state.local[change.id]; tx.put(name, entry); state.local[change.id] = name;
        if (previous && !Object.values(state.remote || {}).includes(previous)) tx.drop(previous);
        state.localDigests ||= {}; state.localDigests[change.id] = digest;
        c.localChangeRevision = p.nextD64(c.localChangeRevision); c.edits.push({revision: c.localChangeRevision, value: {p5: true, entityKey: change.id, operation: old ? 'update' : 'create'}});
      }
    }); return {restoredChanges: delta.changes.length, cloudPublished: false};
  }
  async rebuildProjection() {
    const current = await this.store.load(), values = await this.entries(current), R0 = current.manifest.state.control.localChangeRevision;
    for (const [entity, entry] of Object.entries(values)) {
      wire.split(entry.kind, entry.logicalId, entry.value, entity,{deferNoteSegments:true});
      if (entity !== p.entity(this.idKey, this.client.scope.repoId, entry.kind, entry.logicalId)) p.fail('identity_conflict');
    }
    await this.store.commit(current.record.version, tx => {
      tx.state.p5 ||= newState(); tx.state.p5.rebuild = {scope: this.client.scope, descriptorOid: this.store.context.descriptorOid, schema: p.hash(p.jb(wire.FIELDS)), R0, R1: R0, count: Object.keys(values).length};
    }); return {rebuilt: Object.keys(values).length, preserveLocal: true};
  }
  async poll(after) {
    const result = await this.coordinator.poll(after);
    if (result.status !== 'rebuild-required') return result;
    // The checkpoint alone never authorizes application. Follow first verifies
    // the long-term signed path and generation, preserving any local branch.
    const followed = await this.follow(), rebuilt = await this.rebuildProjection();
    return {...result, ...rebuilt, status: followed.status};
  }
}
module.exports = {HistoryClient, HistorySigningVault, HistorySession, capture, checkCapture};
