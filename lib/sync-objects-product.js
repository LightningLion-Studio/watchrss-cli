'use strict';
const {hkdfSync} = require('node:crypto');
const storage = require('./storage'), account = require('./account'), legacy = require('./cloud-scope');
const p = require('./sync-v2/primitives'), {accountId, SyncObjectsHTTP} = require('./sync-objects-http');
const identity = require('./sync-v2/identity'), identities = require('./sync-objects-identity-store');
const {ContentKeys} = require('./sync-objects-keys'), {TrustedTime} = require('./sync-objects-time');
const {Lifecycle} = require('./sync-objects-lifecycle');
const sessions = new Map(), openings = new Map();
let generation = 0;
function enabled() { return storage.readJSON('config.json', {}).syncV2 !== false; }
function stopUser(userId) {
  generation++;
  for (const [key, opening] of openings) if (opening.userId === userId) { opening.lifecycle.close(); openings.delete(key); }
  for (const [key, runtime] of sessions) if (runtime.userId === userId) { runtime.close(); sessions.delete(key); }
}
legacy.setClearHandler(id => {
  const users = new Set([...sessions.values(), ...openings.values()].filter(value => value.legacyId === id).map(value => value.userId));
  for (const userId of users) stopUser(userId);
  generation++;
});
class Receiver {
  #closed = false;
  #protocol;
  #keys;
  #idKey;
  #localKey;
  #opening;
  #lifecycle;
  constructor({userId, context, repo, keys, idKey, check, http, boot, deviceId, lifecycle}) {
    Object.assign(this, {userId, legacyId: context.id, repo, http, deviceId});
    this.#keys = keys; this.#idKey = idKey;
    this.#lifecycle = lifecycle;
    this.#localKey = Buffer.from(hkdfSync('sha256', idKey, p.jb(repo.scope), Buffer.from('wrss.cli.sync-v2/local-projection'), 32));
    this.time = new TrustedTime();
    this.check = () => { if (this.#closed) p.fail('feature_disabled'); check(); };
    // Retain public metadata only. Tokens stay behind the live credentials port.
    this.bootstrap = boot;
  }
  contentKey(version) { this.check(); return this.#keys.get(version); }
  keyVersion() { this.check(); return this.#keys.current(); }
  readObject(bytes, oid) { this.check(); return require('./sync-v2/envelope').open(bytes, oid, this.repo.scope, this.#idKey, this.#keys.values); }
  sealObject(type, plain) {
    this.check(); const keyVersion = this.keyVersion(), args = {type, plain, scope: this.repo.scope, idKey: this.#idKey, contentKey: this.#keys.get(keyVersion), keyVersion};
    return ['meta', 'state'].includes(type) ? p.sealCandidate(args) : require('./sync-v2/content-seal').seal(args);
  }
  refresh(boot) { this.check(); this.#keys.refresh(); this.bootstrap = boot; }
  signingDeviceId() { this.check(); return null; } // Receiver has not registered a signing key.
  async openProtocol() {
    this.check();
    if (this.#protocol) return this.#protocol;
    if (this.#opening) return this.#opening;
    const lifecycle = new Lifecycle(), detach = this.#lifecycle.add(() => lifecycle.close());
    const task = (async () => {
      const wrap = this.#keys.get(this.repo.descriptor.body.wrappingKeyVersion);
      const protocol = await require('./sync-objects-protocol').open({enabled: true, cloudEnabled: true, root: storage.root, lifecycle,
        accountId: accountId(this.userId), scope: this.repo.scope, deviceId: this.deviceId, mode: storage.getMode(),
        descriptor: this.repo.descriptor, descriptorPin: this.repo.descriptorOid, wrapKeyHex: Buffer.from(wrap).toString('hex'),
        idKeyHex: this.#idKey.toString('hex'), localKey: this.#localKey,
        localLibraryId: p.hash(p.jb(['wrss.cli.sync-v2/library', this.legacyId, this.deviceId])).slice(0, 32),
        contentKeys: this.#keys.values, checkIdentity: this.check,
        http: {baseUrl: this.http.baseUrl, backendBaseUrl: this.http.baseUrl, indexWrite: false,
          credentials: this.http.credentials, checkIdentity: this.check, bootstrap: async () => { this.check(); return this.bootstrap; }}});
      try { this.check(); } catch (error) { protocol.close(); throw error; }
      this.#protocol = protocol; return protocol;
    })();
    this.#opening = task;
    try { return await task; }
    catch (error) { lifecycle.close(); detach(); throw error; }
    finally { if (this.#opening === task) this.#opening = undefined; }
  }
  async pull() { const protocol = await this.openProtocol(); this.check(); return protocol.coordinator.run(); }
  async refreshTime() {
    const protocol = await this.openProtocol(); this.check();
    const value = await protocol.client.request('GET', '/checkpoint'); this.check();
    p.exact(value, ['version', 'scope', 'body', 'signature']);
    return this.time.accept({body: value.body, signature: value.signature}, this.repo.scope, protocol.client.serviceKey.publicHex);
  }
  trustedNow() { this.check(); return this.time.now(); }
  close() {
    if (this.#closed) return;
    this.#closed = true; this.#lifecycle.close(); this.#protocol?.close(); this.#protocol = undefined;
    this.#keys.close(); this.#idKey.fill(0); this.#localKey.fill(0); this.time.clear(); this.http.close();
    this.bootstrap = undefined; this.check = () => p.fail('feature_disabled');
  }
}
async function receive(boot, session, ctx, started, lifecycle) {
  const config = require('../config'), backend = config.backendBaseUrl, token = session.accessToken;
  const check = () => {
    if (generation !== started) p.fail('cloud_operation_cancelled');
    if (!enabled()) p.fail('feature_disabled');
    require('./sync-objects-origin').origin(backend, config.backendBaseUrl);
    legacy.check(ctx);
    if (config.backendBaseUrl !== backend || account.getUsableSession()?.accessToken !== token) p.fail('scope_mismatch');
    const trust = legacy.load(session.userId);
    if (!trust || trust.requireApproval || trust.needsRecovery || trust.libraryEpoch !== boot.libraryEpoch) p.fail('authentication_required');
  };
  check();
  // Existing device attestation is rooted in an already authenticated v1 key.
  const own = require('./sync').authenticatedDevices(session.userId, boot).accepted.find(row => row.deviceId === require('./device').deviceId());
  if (!own || own.revokedAt) p.fail('authentication_required');
  const keys = new ContentKeys(session.userId);
  lifecycle.add(() => keys.close());
  let idKey, http;
  try {
    http = new SyncObjectsHTTP({enabled: true, baseUrl: backend, backendBaseUrl: backend, accountId: accountId(session.userId), pinRoot: storage.root});
    lifecycle.add(() => http.close());
    const nativeCheck = http.checkIdentity;
    http.checkIdentity = () => { check(); nativeCheck(); };
    const repo = await http.repoDescriptor(); check();
    const pin = identities.pinOf(repo); identities.checkPin(identities.read(session.userId), pin);
    const wrap = keys.get(repo.descriptor.body.wrappingKeyVersion), wrapHex = Buffer.from(wrap).toString('hex');
    identity.verifyDescriptor(repo.descriptor, wrapHex, accountId(session.userId), repo.scope, repo.descriptorOid);
    const capsule = await http.idKeyRecovery(repo.recoveryOid); check();
    idKey = Buffer.from(require('./sync-v2/bootstrap').recover(capsule, repo.descriptor, wrapHex, accountId(session.userId), repo.scope, repo.descriptorOid), 'hex');
    lifecycle.add(() => idKey.fill(0));
    check(); const saved = identities.install(session.userId, repo, idKey, wrap, check);
    const runtime = new Receiver({userId: session.userId, context: ctx, repo, keys, idKey, check, http, boot, deviceId: saved.header.deviceId, lifecycle});
    lifecycle.add(() => runtime.close());
    return runtime;
  } catch (error) { lifecycle.close(); throw error; }
}
async function start(boot) {
  // Inspect the local switch before evaluating bootstrap, keys or any runtime.
  if (!enabled()) { const old = account.loadSession(); if (old) stopUser(old.userId); return {enabled: false}; }
  const session = account.getUsableSession(); if (!session) p.fail('authentication_required');
  const ctx = legacy.current(), key = ctx.id;
  if (!boot?.syncV2) { stopUser(session.userId); return {enabled: false}; }
  const existing = sessions.get(key);
  if (existing) {
    const own = require('./sync').authenticatedDevices(session.userId, boot).accepted.find(row => row.deviceId === require('./device').deviceId());
    if (!own || own.revokedAt) { stopUser(session.userId); p.fail('authentication_required'); }
    existing.refresh(boot); return {enabled: true, runtime: existing};
  }
  if (openings.has(key)) return openings.get(key).task;
  const opening = {userId: session.userId, legacyId: key, lifecycle: new Lifecycle()};
  openings.set(key, opening);
  const started = generation, task = (async () => {
    const runtime = await receive(boot, session, ctx, started, opening.lifecycle);
    try { runtime.check(); } catch (error) { runtime.close(); throw error; }
    sessions.set(key, runtime); return {enabled: true, runtime};
  })();
  opening.task = task;
  try { return await task; }
  catch (error) { opening.lifecycle.close(); throw error; }
  finally { if (openings.get(key) === opening) openings.delete(key); }
}
async function fromAccount() {
  if (!enabled()) return start(undefined);
  const boot = await require('./sync').bootstrap(); return start(boot);
}
module.exports = {start, fromAccount, stopUser};
