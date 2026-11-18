'use strict';

// P2 native wiring. All received data is transport-only until the P2 mini port
// authenticates it. No raw HTTP window becomes an account pin or applied ACK.
const {SyncObjectsHTTP} = require('./sync-objects-http');
const d = require('./sync-objects-dto'), {p} = d;
const hash = value => p.hash(p.jb(value));
const empty = () => ({version: 1, receivedWindow: null, receivedCursor: null, authenticatedCursor: null, pendingRequests: {}});
class ModeCloudIndex {
  constructor(projection, client) {
    this.projection = projection; this.native = projection.store.native; this.mode = projection.store.mode; this.client = client;
    this.client.checkBinding = binding => {
      const saved = this.native.read().p2Identity;
      if (saved && p.canonical(saved) !== p.canonical(binding)) p.fail('scope_mismatch');
    };
    this.stats = {rounds: 0, busyRounds: 0, localCommits: 0, localMillis: 0, networkMillis: 0};
  }
  state() { return p.clone(this.native.read().modes[this.mode].p2Transport || empty()); }
  commit(update) {
    const current = this.native.read(), started = performance.now();
    try {
      return this.native.transaction(current.stateVersion, tx => {
        const context = this.projection.store.context;
        if (tx.state.protocolContext && p.canonical(tx.state.protocolContext) !== p.canonical(context)) p.fail('scope_mismatch');
        tx.state.protocolContext = p.clone(context);
        const identity = this.client.identityBinding();
        if (identity) {
          if (tx.state.p2Identity && p.canonical(tx.state.p2Identity) !== p.canonical(identity)) p.fail('scope_mismatch');
          tx.state.p2Identity = p.clone(identity);
        }
        const m = tx.state.modes[this.mode]; m.p2Transport ||= empty();
        return update(m.p2Transport);
      });
    } finally { this.stats.localCommits++; this.stats.localMillis += performance.now() - started; }
  }
  async network(fn) {
    const started = performance.now();
    try { return await fn(); } finally { this.stats.networkMillis += performance.now() - started; }
  }
  async negotiate(knownRefs = [], features = []) {
    const value = await this.network(() => this.client.negotiate(knownRefs, features));
    // Store only a candidate window. Existing shared HeadPins remain unchanged.
    this.commit(s => { s.receivedWindow = p.clone(value); });
    return {authenticated: false, window: value};
  }
  async poll({after = this.state().authenticatedCursor || '0', waitMillis = 25000, signal} = {}) {
    const value = await this.network(() => this.client.events(after, waitMillis, signal));
    this.commit(s => {
      s.receivedWindow = {version: 2, scope: p.clone(value.scope), ...Object.fromEntries(d.WINDOW.map(k => [k, p.clone(value[k])]))};
      s.receivedCursor = value.cursor;
    });
    // A received cursor is never the authenticated/applied cursor.
    return {authenticated: false, events: value};
  }
  async round({knownRefs = [], features = []} = {}) {
    this.stats.rounds++;
    try {
      const capabilities = await this.network(() => this.client.capabilities());
      if (!capabilities.flags.read) p.fail('feature_disabled');
      const candidate = await this.negotiate(knownRefs, features);
      return {status: 'awaiting-protocol-port', ...candidate};
    } catch (error) {
      if (['cloud_account_busy', 'library_busy'].includes(error.code)) this.stats.busyRounds++;
      // The affected round ends here. No flush/export/upload/CAS follows.
      throw error;
    }
  }
  preparePublish(body) {
    this.client.assertEnabled(true); d.publish(body, this.client.scope, this.client.deviceId);
    if (body.account.body.ref !== 'refs/account/current') p.fail('invalid_schema');
    const requestId = body.account.body.requestId, fingerprint = hash(body);
    const prior = this.state().pendingRequests[requestId];
    if (prior) { if (prior.fingerprint !== fingerprint) p.fail('idempotency_conflict'); return requestId; }
    this.commit(s => {
      const existing = s.pendingRequests[requestId];
      if (existing) { if (existing.fingerprint !== fingerprint) p.fail('idempotency_conflict'); return; }
      if (Object.keys(s.pendingRequests).length >= 64) p.fail('storage_pressure');
      s.pendingRequests[requestId] = {kind: 'account-publish', fingerprint, body: p.clone(body), status: 'prepared', response: null};
    });
    return requestId;
  }
  async submitPublish(requestId) {
    p.hexBytes(requestId, 16); this.client.assertEnabled(true);
    const intent = this.state().pendingRequests[requestId];
    if (!intent || intent.fingerprint !== hash(intent.body)) p.fail('invalid_schema');
    if (intent.status === 'succeeded') return {cloudAccepted: true, applied: false, response: p.clone(intent.response)};
    // Every attempt first resolves ambiguity. Unknown retains the same durable
    // bytes/ID; this call deliberately does not replay it automatically.
    if (intent.status === 'attempted') return this.recoverPublish(requestId);
    this.commit(s => { s.pendingRequests[requestId].status = 'attempted'; });
    const response = await this.network(() => this.client.publish(intent.body));
    return this.recordResponse(requestId, intent, response);
  }
  recordResponse(requestId, intent, response) {
    this.client.publishResult(response);
    if (response.account.commitOid !== intent.body.account.body.newCommitOid) p.fail('invalid_schema');
    this.commit(s => {
      const latest = s.pendingRequests[requestId];
      if (!latest || latest.fingerprint !== intent.fingerprint) p.fail('idempotency_conflict');
      latest.status = 'succeeded'; latest.response = p.clone(response);
    });
    // Transport success never clears mode edits, pendingChoice, queues or bases.
    return {cloudAccepted: true, applied: false, response};
  }
  async recoverPublish(requestId) {
    p.hexBytes(requestId, 16); const intent = this.state().pendingRequests[requestId];
    if (!intent || intent.fingerprint !== hash(intent.body)) p.fail('invalid_schema');
    const result = await this.network(() => this.client.requestResult(requestId));
    if (result.status === 'unknown') return {cloudAccepted: false, applied: false, status: 'unknown'};
    return this.recordResponse(requestId, intent, result.response);
  }
  // Only the future pinned protocol adapter may authenticate a window, commit
  // current tree/meta/state, publish edits or advance a business applied cursor.
  apply() { p.fail('feature_disabled'); }
  restoreHistory() { p.fail('feature_disabled'); }
  contentWorker() { p.fail('feature_disabled'); }
}
async function open(options = {}) {
  if (options.enabled !== true || options.cloudEnabled !== true) return {enabled: false};
  const client = new SyncObjectsHTTP({...options.http, enabled: true, scope: options.scope, accountId: options.accountId, deviceId: options.deviceId, pinRoot: options.root, idKeyHex: options.idKeyHex});
  const local = await require('./projection-protocol').open(options);
  return {enabled: true, session: new ModeCloudIndex(local.projection, client)};
}
module.exports = {open, ModeCloudIndex};
