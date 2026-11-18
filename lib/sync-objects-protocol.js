'use strict';

// POSIX/Node ports for the committed mini P2 protocol. No automatic startup,
// business apply, body worker, history restore, account key creation or rotation.
const p = require('./sync-v2/primitives');
const {ProjectionStore} = require('./projection-store');
const {SyncObjectsHTTP, accountId, legacyDeviceId, readResponseBytes} = require('./sync-objects-http');
const {SigningVault, EncryptedSigningPort, Publisher} = require('./sync-v2/publish');
const {SnapshotReader} = require('./sync-v2/snapshot');
const {Coordinator} = require('./sync-v2/coordinator');
const {PREFIX} = require('./sync-objects-dto');

class SigningRecordPort {
  constructor({root, accountId, scope, deviceId, localKey, checkIdentity, fault}) {
    p.scope(scope); p.hexBytes(deviceId, 16);
    const localLibraryId = p.hash(p.jb(['wrss.cli.p2/signing-record', scope, deviceId])).slice(0, 32);
    this.native = new ProjectionStore({root, enabled: true, accountId, repoId: scope.repoId, localLibraryId, key: localKey, checkIdentity, fault});
  }
  async read() { return p.clone(this.native.read().signingRecord || null); }
  async compareAndSwap(expected, next) {
    const state = this.native.read(), old = state.signingRecord;
    if ((old?.version ?? null) !== expected) return false;
    if (next.version !== p.nextD64(expected ?? '0')) p.fail('invalid_schema');
    try {
      this.native.transaction(state.stateVersion, tx => {
        if ((tx.state.signingRecord?.version ?? null) !== expected) p.fail('choice_stale');
        tx.state.signingRecord = p.clone(next);
      });
      return true;
    } catch (error) { if (['choice_stale', 'projection_busy'].includes(error.code)) return false; throw error; }
  }
}
function signingVault(options) {
  const context = {scope: options.scope, deviceId: options.deviceId};
  const Vault = options.p5 === true ? require('./sync-objects-history').HistorySigningVault : SigningVault;
  return new Vault(new EncryptedSigningPort(new SigningRecordPort(options), options.localKey, context), context);
}
function legacySession(auth) {
  if (typeof auth?.bearer !== 'string' || !auth.bearer || typeof auth.cliAccessToken !== 'string' || !auth.cliAccessToken.startsWith('wrc_')) p.fail('authentication_required');
  legacyDeviceId(auth.legacyDeviceId);
  return {approved: true, revoked: false, userId: auth.userId, legacyDeviceId: auth.legacyDeviceId, libraryEpoch: auth.libraryEpoch, contentGeneration: auth.contentGeneration};
}
async function attach(projection, options = {}) {
  if (options.enabled !== true || options.cloudEnabled !== true) return {enabled: false};
  if (options.p5?.enabled === true && options.now !== undefined && options.p5.testClock !== true) p.fail('feature_disabled');
  if (options.p5?.testClock === true && !require('./sync-objects-origin').testConfiguration) p.fail('feature_disabled');
  options = {...options};
  let closed = false; const vaults = new Set();
  const cleanups = [];
  try {
  const store = projection.store, scope = store.context.scope, native = store.native, root = native.home;
  if (options.accountId !== native.accountId || options.scope && p.canonical(scope) !== p.canonical(options.scope)) p.fail('scope_mismatch');
  const http = new SyncObjectsHTTP({...options.http, enabled: true, scope, accountId: options.accountId, deviceId: options.deviceId, pinRoot: root});
  cleanups.push(() => http.close());
  options.lifecycle?.add(() => http.close());
  http.assertEnabled();
  const auth = await http.credentials(); http.checkIdentity();
  if (accountId(auth.userId) !== options.accountId) p.fail('authentication_required');
  const session = legacySession(auth), binding = {backend: http.baseUrl, accountId: options.accountId, deviceId: options.deviceId, scope,
    legacyDeviceId: session.legacyDeviceId, libraryEpoch: session.libraryEpoch, contentGeneration: session.contentGeneration};
  const check = () => {
    if (closed) p.fail('feature_disabled');
    http.assertEnabled();
    const saved = native.paged ? native.readIdentity() : native.read().p2Identity;
    if (saved && p.canonical(saved) !== p.canonical(binding)) p.fail('scope_mismatch');
  };
  check();
  const boot = await http.bootstrap(); check();
  // The C3 pin port is shared with the first native HTTP adapter. It is outside
  // repo/mode projection generations and cannot be overwritten by a mini slot.
  const pins = http.serviceKeyPins;
  const servicePinPort = {identity: pins,
    async read(id, origin) { if (id !== options.accountId || origin !== http.baseUrl) p.fail('scope_mismatch'); const key = pins.read(); return key ? {accountId: id, origin, key} : null; },
    async write(id, origin, value) { if (id !== options.accountId || origin !== http.baseUrl) p.fail('scope_mismatch'); check(); pins.pin(value.key); }
  };
  const approvedDevices = options.approvedDevices || (async () => {
    const current = await http.bootstrap(); check(); pins.assert(current.syncV2);
    return require('./sync').authenticatedDevices(auth.userId, current);
  });
  const transport = async request => {
    check(); const url = new URL(request.url);
    require('./sync-objects-origin').origin(url.origin, http.baseUrl);
    if (url.username || url.password || url.hash || !url.pathname.startsWith(PREFIX + '/')) p.fail('isolated_backend_required');
    require('./cli-policy').assertRequest({method: request.method, path: url.pathname});
    const credentials = await http.credentials(); check();
    if (p.canonical(legacySession(credentials)) !== p.canonical(session) || accountId(credentials.userId) !== options.accountId) p.fail('scope_mismatch');
    const binary = request.data instanceof Uint8Array;
    if (request.data !== null && (binary ? request.data.length > 65536 : Buffer.byteLength(request.data) > 1048576)) p.fail('object_too_large');
    const match = /^\/functions\/v1\/sync\/v2\/objects\/([^/]+)$/.exec(url.pathname);
    if (request.method === 'GET' && match && !/^(meta|state|tree|commit|state-refs|recipe-refs|commit-header):sha256:[a-f0-9]{64}$/.test(decodeURIComponent(match[1]))) p.fail('feature_disabled');
    const headers = {...request.headers, authorization: `Bearer ${credentials.bearer}`,
      'x-watchrss-cli-authorization': `Bearer ${credentials.cliAccessToken}`, 'x-watchrss-app-version': 'cli-0.2.0'};
    if (credentials.apiKey) headers.apikey = credentials.apiKey;
    const response = await fetch(url, {method: request.method, headers, body: request.data ?? undefined,
      redirect: 'error', signal: AbortSignal.any([http.signal, AbortSignal.timeout(request.timeout)])});
    const bytes = await readResponseBytes(response, url.pathname.endsWith('/objects/batch-get') ? 262144 : 1048576);
    check();
    if (response.ok && url.pathname.endsWith('/capabilities')) {
      const value = require('./sync-v2/envelope').parse(bytes);
      pins.assert({receiptKeyId: value.receiptKeyId, receiptSigningPublicKey: value.receiptSigningPublicKey, algorithm: 'ES256'});
    }
    return {status: response.status, data: bytes, headers: Object.fromEntries(response.headers)};
  };
  const clientOptions = {enabled: true, cloudEnabled: true, isolatedBackend: true, isolatedOrigin: http.baseUrl,
    scope, deviceId: options.deviceId, session: () => { check(); return session; }, bootstrap: boot, servicePinPort, transport,
    approvedDevices, indexWrite: options.http?.indexWrite === true, noteSegments: options.c7?.noteSegments === true, now: options.now};
  const client = options.p5?.enabled === true
    ? new(require('./sync-objects-history').HistoryClient)({...clientOptions, historyRestore: options.p5.historyRestore, choices: options.p5.choices})
    : new(require('./sync-objects-cloud').NodeCloudClient)(clientOptions);
  const originalCheck = client.check.bind(client);
  client.check = () => { check(); originalCheck(); };
  await client.ready; check();
  const uploadStore = require('./sync-objects-control-upload-store').configure(client, {root, mode: store.mode, localKey: options.localKey, checkIdentity: check});
  cleanups.push(() => uploadStore.close());
  options.lifecycle?.add(() => uploadStore.close());
  const saved = native.read();
  if (!saved.p2Identity) native.transaction(saved.stateVersion, tx => { tx.state.p2Identity = p.clone(binding); });
  const Reader = options.p5?.enabled === true ? require('./sync-objects-history-reader').HistoryReader : SnapshotReader;
  const reader = new Reader({client, store, idKey: p.hexBytes(options.idKeyHex, 32), contentKeys: options.contentKeys || {}, noteSegmentsSupported: options.c7?.supported !== false});
  cleanups.push(() => reader.idKey.fill(0));
  options.lifecycle?.add(() => reader.idKey.fill(0));
  reader.foreground = options.foreground;
  const coordinator = new Coordinator({client, store, reader, servicePublicHex: client.serviceKey.publicHex, now: options.now,
    openSession: options.openSession, foreground: options.foreground});
  reader.foreground = () => coordinator.foreground();
  const result = {enabled: true, client, reader, coordinator, publisher: new Publisher(client, store), projection,
    signer: () => { check(); const vault = signingVault({root, accountId: options.accountId, scope, deviceId: options.deviceId, localKey: options.localKey, checkIdentity: check, fault: options.signingFault, p5: options.p5?.enabled === true}); vaults.add(vault); return vault; },
    close: () => {
      if (closed) return; closed = true;
      reader.idKey.fill(0); result.history?.close(); client.uploadStore?.close();
      for (const vault of vaults) { vault.port.key.fill(0); vault.port.port.native.close(); }
      vaults.clear(); native.close(); http.close();
      options.idKeyHex = options.wrapKeyHex = options.localKey = options.contentKeys = undefined;
    },
    businessApplied: false};
  options.lifecycle?.add(() => result.close());
  try { if (options.p5?.enabled === true) {
    // Injected clocks are an explicit isolated-environment switch. Product P5
    // time is anchored to the C3-signed server checkpoint, never host UTC.
    result.history = new(require('./sync-objects-history').HistorySession)({...result, noteCodec: options.c7?.noteCodec, testClock: options.p5.testClock, recoveryQuotaBytes: options.p5.recoveryQuotaBytes, idKeyHex: options.idKeyHex, contentKeys: options.contentKeys, localKey: options.localKey});
    const gates = (await store.load()).manifest.state.p5?.gates;
    if (gates) for (const name of ['historyRestore', 'choices']) if (options.p5[name] === undefined) client.p5Flags[name] = gates[name] === true;
    try { await result.history.clock(); await result.history.maintainRecovery(); }
    catch (error) { if (error.code !== 'trusted_time_unavailable') throw error; }
    result.history.collect();
  }} catch (error) { result.close(); throw error; }
  options.idKeyHex = options.wrapKeyHex = undefined;
  return result;
  } catch (error) { for (const cleanup of cleanups.reverse()) cleanup(); throw error; }
}
async function open(options = {}) {
  if (options.enabled !== true || options.cloudEnabled !== true) return {enabled: false};
  const {projection} = await require('./projection-protocol').open(options);
  try { return await projection.cloud(options); }
  catch (error) { projection.store.native.close(); throw error; }
}
module.exports = {open, attach, SigningRecordPort, signingVault};
