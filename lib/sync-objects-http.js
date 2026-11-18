'use strict';

// Isolated native transport only. No signing, key creation, automatic retries,
// HeadPins observation, business apply or automatic content workers. The existing
// authorized bootstrap is used only to bind the C3 service key and approvals.
const d = require('./sync-objects-dto'), {p} = d;
const {createHash} = require('node:crypto');
const {ServiceKeyPins, binding: serviceBinding, verifyDeviceMapping} = require('./sync-objects-service-key');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const CONTROL_TYPES = 'meta|state|tree|commit|state-refs|recipe-refs|commit-header';
function accountId(userId) {
  if (typeof userId !== 'string' || !UUID.test(userId)) p.fail('authentication_required');
  return userId.replace(/-/g, '').toLowerCase();
}
function legacyDeviceId(value) {
  try {
    p.text(value, 128);
    if (!value.length || /[\x00-\x1f\x7f]/.test(value)) p.fail('authentication_required');
  } catch { p.fail('authentication_required'); }
  return value;
}
function isolatedURL(value) {
  let url; try { url = new URL(value); } catch { p.fail('isolated_backend_required'); }
  // Remote test hosts require a subsequent explicit Claude-provided binding.
  if (!require('./sync-objects-origin').testConfiguration || !['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') p.fail('isolated_backend_required');
  return url.origin;
}
async function bytes(response, max) {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^(0|[1-9][0-9]*)$/.test(length) || BigInt(length) > BigInt(max))) { await response.body?.cancel(); p.fail('object_too_large'); }
  const chunks = []; let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try { for (;;) { const part = await reader.read(); if (part.done) break; total += part.value.length; if (total > max) p.fail('object_too_large'); chunks.push(Buffer.from(part.value)); } }
    catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
  }
  const result = Buffer.concat(chunks);
  if (length !== null && BigInt(result.length) !== BigInt(length)) p.fail('invalid_encoding');
  return result;
}
function parse(raw) {
  try {
    const text = new TextDecoder('utf-8', {fatal: true}).decode(raw);
    const value = require('./json-raw').parse(text);
    p.canonical(value); return value;
  } catch { p.fail('invalid_encoding'); }
}
// Authentication binds the old approved installation identity and old UUID
// epochs. A random H32 v2 Device never replaces the old device header (C1).
function nativeCredentials(baseUrl, expectedAccountId, signal) {
  const config = require('../config'), account = require('./account'), legacy = require('./cloud-scope');
  require('./sync-objects-origin').origin(baseUrl, config.backendBaseUrl);
  const session = account.getUsableSession();
  if (!session || accountId(session.userId) !== expectedAccountId) p.fail('authentication_required');
  const ctx = legacy.current(), epoch = legacy.load(session.userId)?.libraryEpoch, generation = legacy.content(session.userId)?.contentGeneration;
  if (!UUID.test(epoch) || !UUID.test(generation)) p.fail('cloud_bootstrap_required');
  const checkIdentity = () => {
    if (signal?.aborted) p.fail('cloud_operation_cancelled');
    require('./sync-objects-origin').origin(baseUrl, config.backendBaseUrl);
    legacy.check(ctx);
    const current = account.getUsableSession();
    if (!current || current.accessToken !== session.accessToken || accountId(current.userId) !== expectedAccountId ||
        legacy.load(current.userId)?.libraryEpoch !== epoch || legacy.content(current.userId)?.contentGeneration !== generation) p.fail('scope_mismatch');
  };
  return {checkIdentity, bootstrap: async () => {
    checkIdentity();
    const result = await require('./appaccess').request({method: 'POST', path: '/functions/v1/cloud/bootstrap', body: {}, signal});
    checkIdentity();
    if (result.data?.libraryEpoch !== epoch || result.data?.contentGeneration !== generation) p.fail('scope_mismatch');
    return result.data;
  }, credentials: async () => {
    checkIdentity(); const auth = await require('./appaccess').ensureDeviceAccess({signal}); checkIdentity();
    return {bearer: session.accessToken, cliAccessToken: auth.cliAccessToken, userId: session.userId,
      legacyDeviceId: require('./device').deviceId(), libraryEpoch: epoch, contentGeneration: generation, apiKey: config.supabaseAnonKey};
  }};
}
class SyncObjectsHTTP {
  #abort = new AbortController();
  #authBinding;
  #serviceKey;
  #initializing;
  #idKeyHex;
  #contentFlags;
  constructor({enabled = false, indexWrite = false, contentEnabled = false, transportSignals = () => ({}), now = Date.now, baseUrl, backendBaseUrl, scope = null, accountId: expectedAccountId, deviceId = '0'.repeat(32), credentials, checkIdentity, bootstrap, pinRoot, idKeyHex, timeout = 30000} = {}) {
    this.enabled = enabled === true; this.indexWrite = indexWrite === true;
    this.contentEnabled = contentEnabled === true; this.transportSignals = transportSignals; this.now = now;
    if (!this.enabled) return;
    if (typeof transportSignals !== 'function' || typeof now !== 'function') p.fail('invalid_schema');
    const policy = require('./sync-objects-origin');
    Object.defineProperty(this, 'baseUrl', {enumerable: true, value: policy.origin(baseUrl, backendBaseUrl ?? (policy.testConfiguration && credentials ? baseUrl : require('../config').backendBaseUrl))});
    if (scope !== null) p.scope(scope); p.hexBytes(expectedAccountId, 16); p.hexBytes(deviceId, 16);
    this.scope = p.clone(scope); this.accountId = expectedAccountId; this.deviceId = deviceId;
    if (credentials === undefined && checkIdentity === undefined) ({credentials, checkIdentity, bootstrap} = nativeCredentials(this.baseUrl, expectedAccountId, this.signal));
    if (typeof credentials !== 'function' || typeof checkIdentity !== 'function') p.fail('authentication_required');
    if (p.uint(timeout, 60000) < 1) p.fail('invalid_schema');
    this.credentials = credentials; this.checkIdentity = checkIdentity; this.timeout = timeout;
    this.bootstrap = bootstrap;
    if (idKeyHex !== undefined) { p.hexBytes(idKeyHex, 32); this.#idKeyHex = idKeyHex; }
    this.serviceKeyPins = new ServiceKeyPins({root: pinRoot, backend: this.baseUrl, accountId: expectedAccountId});
  }
  assertEnabled(write = false) {
    if (!this.enabled || write && !this.indexWrite) p.fail('feature_disabled');
    this.checkIdentity();
    this.serviceKeyPins?.read();
  }
  assertContent(transfer = true) {
    this.assertEnabled();
    if (!this.contentEnabled) p.fail('feature_disabled');
    // CLI has no authenticated Bluetooth route. Wired Internet and a manual
    // caller cannot establish either confirmed host charging or Wi-Fi.
    if (transfer && !require('./sync-objects-content-gate').cloudAllowed(this.transportSignals())) p.fail('transport_wait');
  }
  async #call(method, route, {body, query = {}, write = false, content = false, headers = {}, raw = false, range = null, maxBytes = 1048576, signal, trustProbe = false} = {}) {
    signal = AbortSignal.any([this.signal, ...(signal ? [signal] : [])]);
    this.assertEnabled(write);
    if (content) this.assertContent();
    if (typeof route !== 'string' || !/^\/[a-z0-9/:-]+$/.test(route)) p.fail('invalid_schema');
    if (this.scope === null && !(method === 'GET' && (route === '/repo/descriptor' || route.startsWith('/repo/id-key-recovery/')))) p.fail('scope_mismatch');
    require('./cli-policy').assertRequest({method, path: d.PREFIX + route});
    const encoded = body === undefined ? undefined : Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(p.jb(body));
    if (encoded && encoded.length > (Buffer.isBuffer(body) ? 65536 : 1048576)) p.fail('object_too_large');
    const auth = await this.#authorization();
    if (!trustProbe) await this.#ensureServiceKey();
    if (content) {
      this.assertContent();
      if (this.#contentFlags?.read !== true || method !== 'GET' && this.#contentFlags?.contentWrite !== true) p.fail('feature_disabled');
    }
    this.checkIdentity();
    const url = require('./sync-objects-origin').requestURL(this.baseUrl + d.PREFIX + route, this.baseUrl);
    if (method === 'GET') for (const [key, value] of Object.entries({...this.scope, ...query})) if (value !== null) url.searchParams.set(key, String(value));
    const outgoing = {accept: raw ? 'application/octet-stream' : 'application/json', authorization: `Bearer ${auth.bearer}`,
      'x-watchrss-cli-authorization': `Bearer ${auth.cliAccessToken}`, 'x-watchrss-cloud-device-id': auth.legacyDeviceId,
      'x-watchrss-library-epoch': auth.libraryEpoch, 'x-watchrss-content-generation': auth.contentGeneration,
      'x-watchrss-app-version': 'cli-0.2.0', ...headers};
    if (typeof auth.apiKey === 'string' && auth.apiKey) outgoing.apikey = auth.apiKey;
    if (encoded) outgoing['content-type'] = Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json';
    if (range) outgoing.range = `bytes=${range.start}-${range.end}`;
    let response, rawBytes;
    try {
      response = await fetch(url, {method, headers: outgoing, body: encoded, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeout)]) : AbortSignal.timeout(this.timeout)});
      rawBytes = await bytes(response, response.ok ? maxBytes : 1048576);
    } catch (error) {
      if (['object_too_large', 'invalid_encoding'].includes(error.code)) throw error;
      // Never include URLs, request data, credentials or fetch cause in errors.
      throw Object.assign(Error(signal?.aborted ? 'cloud_operation_cancelled' : 'network_error'), {code: signal?.aborted ? 'cloud_operation_cancelled' : 'network_error', retryable: true, ambiguous: write || content && method !== 'GET'});
    }
    this.checkIdentity();
    if (!trustProbe && this.#serviceKey) this.serviceKeyPins.assert(this.#serviceKey);
    if (!response.ok) {
      if (route === '/capabilities' && [404, 405, 426].includes(response.status)) throw Object.assign(Error('请升级云服务与客户端'), {code: 'upgrade_required', status: 426, retryable: false});
      throw d.errorDTO(parse(rawBytes), response.status, this.scope);
    }
    if (raw) {
      if (response.status !== (range ? 206 : 200)) p.fail('invalid_range');
      return {bytes: rawBytes, headers: response.headers};
    }
    return parse(rawBytes);
  }
  async #authorization() {
    const auth = await this.credentials(); this.checkIdentity();
    if (accountId(auth?.userId) !== this.accountId || typeof auth?.bearer !== 'string' || !auth.bearer ||
        typeof auth?.cliAccessToken !== 'string' || !auth.cliAccessToken.startsWith('wrc_') ||
        !UUID.test(auth?.libraryEpoch) || !UUID.test(auth?.contentGeneration)) p.fail('authentication_required');
    legacyDeviceId(auth.legacyDeviceId);
    const identity = {backend: this.baseUrl, accountId: this.accountId, deviceId: this.deviceId, scope: p.clone(this.scope),
      legacyDeviceId: auth.legacyDeviceId, libraryEpoch: auth.libraryEpoch, contentGeneration: auth.contentGeneration};
    const binding = p.canonical(identity);
    if (this.#authBinding !== undefined && this.#authBinding !== binding) p.fail('scope_mismatch');
    this.checkBinding?.(identity);
    this.#authBinding = binding;
    return auth;
  }
  result(value, fields, check) { return d.response(value, this.scope, fields, check); }
  async repoDescriptor() {
    const value = await this.#call('GET', '/repo/descriptor', {trustProbe: true, maxBytes: 12288});
    p.exact(value, ['version', 'scope', 'descriptorOid', 'descriptor', 'recoveryOid']);
    if (value.version !== 2) p.fail('upgrade_required'); p.scope(value.scope);
    if (this.scope !== null) d.sameScope(value.scope, this.scope);
    d.oid(value.descriptorOid, 'repo-descriptor'); d.oid(value.recoveryOid, 'id-key-recovery');
    if (p.jb(value.descriptor).length > 8192) p.fail('object_too_large');
    if (require('./sync-v2/identity').descriptorOid(value.descriptor) !== value.descriptorOid) p.fail('hash_mismatch');
    return value;
  }
  async idKeyRecovery(oid) {
    d.oid(oid, 'id-key-recovery');
    const result = await this.#call('GET', '/repo/id-key-recovery/' + oid, {trustProbe: true, raw: true, maxBytes: 8192});
    if (p.oid('id-key-recovery', result.bytes) !== oid) p.fail('hash_mismatch');
    const value = parse(result.bytes);
    if (!Buffer.from(p.jb(value)).equals(result.bytes)) p.fail('invalid_encoding');
    return value;
  }
  get signal() { return this.#abort.signal; }
  close() { this.enabled = false; this.#abort.abort(); this.#idKeyHex = undefined; this.credentials = this.bootstrap = this.checkIdentity = () => p.fail('feature_disabled'); }
  identityBinding() { return this.#authBinding === undefined ? null : JSON.parse(this.#authBinding); }
  async #ensureServiceKey() {
    this.assertEnabled();
    if (this.#serviceKey) { this.serviceKeyPins.assert(this.#serviceKey); return null; }
    if (this.#initializing) return this.#initializing;
    const task = (async () => {
      // Check a persisted stop marker before any bootstrap or v2 network I/O.
      this.serviceKeyPins.read();
      if (typeof this.bootstrap !== 'function') p.fail('service_signing_key_unbound');
      this.checkIdentity();
      await this.#authorization();
      const data = await this.bootstrap(); this.checkIdentity();
      if (!data?.syncV2) p.fail('upgrade_required');
      const pinned = this.serviceKeyPins.pin(data.syncV2);
      const caps = this.capabilitiesResult(await this.#call('GET', '/capabilities', {trustProbe: true}));
      this.serviceKeyPins.assert({receiptKeyId: caps.receiptKeyId, receiptSigningPublicKey: caps.receiptSigningPublicKey, algorithm: 'ES256'});
      this.#serviceKey = pinned;
      return caps;
    })();
    this.#initializing = task;
    try { return await task; } finally { if (this.#initializing === task) this.#initializing = undefined; }
  }
  async capabilities() {
    const initial = await this.#ensureServiceKey();
    if (initial) return initial;
    const result = this.capabilitiesResult(await this.#call('GET', '/capabilities', {trustProbe: true}));
    this.serviceKeyPins.assert({receiptKeyId: result.receiptKeyId, receiptSigningPublicKey: result.receiptSigningPublicKey, algorithm: 'ES256'});
    return result;
  }
  capabilitiesResult(value) {
    const pinned = this.serviceKeyPins.read();
    if (pinned && (value?.receiptKeyId !== pinned.receiptKeyId || value?.receiptSigningPublicKey !== pinned.receiptSigningPublicKey)) this.serviceKeyPins.block();
    const result = this.result(value, ['minVersion', 'maxVersion', 'features', 'maxPartBytes', 'historyDays', 'flags', 'receiptKeyId', 'receiptSigningPublicKey'], v => {
      if (v.minVersion !== 2 || v.maxVersion !== 2) p.fail('upgrade_required');
      d.sorted(v.features, 32, d.feature);
      if (v.maxPartBytes !== 65536 || v.historyDays !== 7) p.fail('invalid_schema');
      p.exact(v.flags, ['read', 'indexWrite', 'contentWrite', 'relay', 'gc', 'historyRestore']); Object.values(v.flags).forEach(d.bool);
      serviceBinding({receiptKeyId: v.receiptKeyId, receiptSigningPublicKey: v.receiptSigningPublicKey, algorithm: 'ES256'});
    });
    this.#contentFlags = {...result.flags};
    return result;
  }
  async negotiate(knownRefs = [], features = []) {
    d.sorted(knownRefs, 65, v => { p.exact(v, ['ref', 'oid', 'revision']); d.refName(v.ref); d.oid(v.oid, 'commit', true); p.d64(v.revision); }, v => v.ref);
    d.sorted(features, 32, d.feature);
    return this.result(await this.#call('POST', '/negotiate', {body: {scope: this.scope, knownRefs, features}}), [...d.WINDOW, 'refs', 'checkpointOid', 'pageToken'], v => {
      d.window(v); d.page(v.pageToken); d.oid(v.checkpointOid, 'commit', true);
      d.sorted(v.refs, 64, r => { p.exact(r, ['deviceId', 'commitOid', 'refRevision']); p.hexBytes(r.deviceId, 16); d.oid(r.commitOid, 'commit'); if (p.d64(r.refRevision) < 1n) p.fail('invalid_schema'); }, r => r.deviceId);
    });
  }
  async account() { return this.result(await this.#call('GET', '/account'), d.WINDOW, d.window); }
  async checkpoint() {
    const value = this.result(await this.#call('GET', '/checkpoint'), ['body', 'signature'], v =>
      d.checkpoint({body: v.body, signature: v.signature}, this.scope));
    return {body: value.body, signature: value.signature};
  }
  async refs(windowId, pageToken = null) {
    p.hexBytes(windowId, 16); d.page(pageToken);
    return this.result(await this.#call('GET', '/refs', {query: {windowId, pageToken}}), [...d.WINDOW, 'refs', 'pageToken'], v => {
      d.window(v); if (v.windowId !== windowId) p.fail('window_expired'); d.page(v.pageToken); d.sorted(v.refs, 65, d.ref, r => r.ref);
    });
  }
  async events(after, waitMillis = 25000, signal) {
    p.d64(after); p.uint(waitMillis, 25000);
    return this.result(await this.#call('GET', '/events', {query: {after, waitMillis}, signal}), [...d.WINDOW, 'events', 'cursor', 'hasMore'], v => {
      d.window(v); p.d64(v.cursor); d.bool(v.hasMore); let previous = p.d64(after);
      d.array(v.events, 256, e => {
        p.exact(e, ['serverRevision', 'ref', 'commitOid', 'refRevision', 'rollbackGeneration', 'kind', 'account', 'device']);
        const revision = p.d64(e.serverRevision); if (revision <= previous || revision > p.d64(v.cursor)) p.fail('replay_detected'); previous = revision;
        d.refName(e.ref); d.oid(e.commitOid, 'commit'); p.d64(e.refRevision); p.d64(e.rollbackGeneration);
        if (!['account', 'stage'].includes(e.kind)) p.fail('invalid_schema'); d.account(e.account); d.ref(e.device);
      });
      if (p.d64(v.cursor) < p.d64(after) || p.d64(v.cursor) > p.d64(v.serverRevision)) p.fail('replay_detected');
    });
  }
  async treeDiff(windowId, treeRoot, knownNodes = [], pageToken = null) {
    p.hexBytes(windowId, 16); d.oid(treeRoot, 'tree'); d.sorted(knownNodes, 512, x => d.oid(x, 'tree')); d.page(pageToken);
    return this.result(await this.#call('POST', '/trees/diff', {body: {scope: this.scope, windowId, treeRoot, knownNodes, pageToken}}), ['windowId', 'nodes', 'pageToken'], v => {
      if (v.windowId !== windowId) p.fail('window_expired'); d.sorted(v.nodes, 512, x => d.oid(x, 'tree')); d.page(v.pageToken);
    });
  }
  async haveWant(windowId, oids) {
    p.hexBytes(windowId, 16); d.sorted(oids, 512, x => d.oid(x));
    return this.result(await this.#call('POST', '/objects/have-want', {body: {scope: this.scope, windowId, oids}}), ['windowId', 'objects'], v => {
      if (v.windowId !== windowId || !Array.isArray(v.objects) || v.objects.length !== oids.length) p.fail('invalid_schema');
      v.objects.forEach((x, i) => {
        p.exact(x, ['oid', 'status', 'totalBytes', 'durableOffset', 'receipt']); if (x.oid !== oids[i]) p.fail('invalid_schema'); p.uint(x.durableOffset);
        if (x.status === 'missing') { if (x.totalBytes !== null || x.durableOffset !== 0 || x.receipt !== null) p.fail('invalid_schema'); }
        else {
          p.uint(x.totalBytes); d.receipt(x.receipt, this.scope, x.oid);
          if (!['partial', 'present'].includes(x.status) || x.status === 'partial' && (x.totalBytes === 0 || x.durableOffset >= x.totalBytes) ||
              x.status === 'present' && x.durableOffset !== x.totalBytes || x.receipt.body.durableOffset !== x.durableOffset || x.receipt.body.totalBytes !== x.totalBytes) p.fail('invalid_schema');
        }
      });
    });
  }
  async objectGet(oid, range = null) {
    d.oid(oid, CONTROL_TYPES); if (range !== null) { p.exact(range, ['start', 'end']); p.uint(range.start); p.uint(range.end); if (range.start > range.end) p.fail('invalid_range'); }
    const result = await this.#call('GET', '/objects/' + oid, {raw: true, range, maxBytes: 1048576});
    if (result.headers.get('content-length') === null) p.fail('invalid_encoding');
    if (result.headers.get('etag') !== oid && result.headers.get('etag') !== `"${oid}"`) p.fail('hash_mismatch');
    if (range) {
      const match = /^bytes ([0-9]+)-([0-9]+)\/([0-9]+)$/.exec(result.headers.get('content-range') || '');
      if (!match || BigInt(match[1]) !== BigInt(range.start) || BigInt(match[2]) !== BigInt(range.end) || BigInt(match[3]) <= BigInt(range.end) || BigInt(match[3]) > 1048576n || result.bytes.length !== range.end - range.start + 1) p.fail('invalid_range');
    } else {
      let actual;
      if (oid.startsWith('commit:')) { const value = parse(result.bytes); d.signedCommit(value); d.sameScope(value.body.scope, this.scope); if (!Buffer.from(p.jb(value)).equals(result.bytes)) p.fail('invalid_encoding'); actual = p.oid('commit', p.jb(value.body)); }
      else actual = oid.split(':')[0] + ':sha256:' + createHash('sha256').update(result.bytes).digest('hex');
      if (actual !== oid) p.fail('hash_mismatch');
    }
    return result.bytes;
  }
  async batchGet(windowId, oids) {
    p.hexBytes(windowId, 16); d.array(oids, 512, x => d.oid(x, CONTROL_TYPES)); if (new Set(oids).size !== oids.length) p.fail('invalid_schema');
    const v = this.result(await this.#call('POST', '/objects/batch-get', {body: {scope: this.scope, windowId, oids}, maxBytes: 262144}), ['objects', 'nextOids'], value => {
      d.array(value.objects, 512, x => { p.exact(x, ['oid', 'bytes']); d.oid(x.oid, CONTROL_TYPES); p.base64url(x.bytes); }); d.array(value.nextOids, 512, x => d.oid(x, CONTROL_TYPES));
      const returned = [...value.objects.map(x => x.oid), ...value.nextOids];
      if (returned.length !== oids.length || new Set(returned).size !== oids.length || returned.some(x => !oids.includes(x))) p.fail('invalid_schema');
      for (const subset of [value.objects.map(x => x.oid), value.nextOids]) for (let i = 1; i < subset.length; i++) if (oids.indexOf(subset[i - 1]) >= oids.indexOf(subset[i])) p.fail('invalid_schema');
    });
    const result = new Map();
    for (const x of v.objects) {
      const raw = Buffer.from(p.base64url(x.bytes));
      let actual = p.oid(x.oid.split(':')[0], raw);
      if (x.oid.startsWith('commit:')) { const c = parse(raw); d.signedCommit(c); d.sameScope(c.body.scope, this.scope); if (!Buffer.from(p.jb(c)).equals(raw)) p.fail('invalid_encoding'); actual = p.oid('commit', p.jb(c.body)); }
      if (actual !== x.oid) p.fail('hash_mismatch'); result.set(x.oid, raw);
    }
    // An oversized single object must leave the batch path immediately.
    for (const oid of v.nextOids) result.set(oid, await this.objectGet(oid));
    return oids.map(oid => ({oid, bytes: result.get(oid)}));
  }
  async refsGet(type, parentOid, windowId) {
    if (!['state', 'recipe'].includes(type)) p.fail('invalid_schema'); d.oid(parentOid, type); p.hexBytes(windowId, 16);
    return this.result(await this.#call('GET', `/${type}-refs/${parentOid}`, {query: {windowId}}), ['parentOid', 'refsOid', 'authorDeviceId', 'keyId', 'totalBytes'], v => {
      if (v.parentOid !== parentOid) p.fail('invalid_schema'); d.oid(v.refsOid, `${type}-refs`); p.hexBytes(v.authorDeviceId, 16); p.hexBytes(v.keyId, 16); p.uint(v.totalBytes, 262144);
    });
  }
  async stateRefs(body) {
    p.exact(body, ['body', 'signature']); p.exact(body.body, ['scope', 'stateOid', 'segmentOids']);
    d.sameScope(body.body.scope, this.scope); d.oid(body.body.stateOid, 'state'); d.signature(body.signature);
    // P2 cannot publish segmented notes, even under the index write switch.
    if (!Array.isArray(body.body.segmentOids) || body.body.segmentOids.length) p.fail('feature_disabled');
    return this.result(await this.#call('POST', '/state-refs', {body, write: true, maxBytes: 262144}), ['parentOid', 'refsOid', 'authorDeviceId', 'keyId', 'totalBytes', 'accepted'], v => {
      if (v.parentOid !== body.body.stateOid || v.accepted !== true || v.authorDeviceId !== this.deviceId) p.fail('invalid_schema');
      d.oid(v.refsOid, 'state-refs'); p.hexBytes(v.keyId, 16); p.uint(v.totalBytes, 262144);
      if (v.refsOid !== p.oid('state-refs', p.jb(body))) p.fail('hash_mismatch');
    });
  }
  async signingKeys(windowId) {
    if (this.#idKeyHex === undefined) p.fail('authentication_required');
    p.hexBytes(windowId, 16);
    const result = this.result(await this.#call('GET', '/devices/signing-keys', {query: {windowId}}), ['bindings', 'revocationRevision'], v => {
      p.d64(v.revocationRevision); d.sorted(v.bindings, 64, value => {
        p.exact(value, ['body', 'bindingProof', 'possessionSignature', 'deviceMapping']);
        this.signingBinding({body: value.body, bindingProof: value.bindingProof, possessionSignature: value.possessionSignature});
        p.exact(value.deviceMapping, ['body', 'signature']); const m = value.deviceMapping.body;
        p.exact(m, ['scope', 'deviceId', 'keyId', 'legacyDeviceId', 'approvalRevision']); d.sameScope(m.scope, this.scope);
        p.hexBytes(m.deviceId, 16); p.hexBytes(m.keyId, 16); p.d64(m.approvalRevision); d.signature(value.deviceMapping.signature);
        if (!p.text(m.legacyDeviceId, 1024).length || m.deviceId !== value.body.deviceId || m.keyId !== value.body.keyId) p.fail('authentication_required');
      }, x => x.body.deviceId + x.body.keyId);
      const devices = v.bindings.map(x => x.body.deviceId); if (new Set(devices).size !== devices.length) p.fail('invalid_schema');
    });
    // Refresh the existing account approval view without changing original
    // signing-key bodies or their registration-time revocation revisions.
    await this.#authorization(); const boot = await this.bootstrap(); this.checkIdentity();
    if (!boot?.syncV2) p.fail('upgrade_required'); this.serviceKeyPins.assert(boot.syncV2);
    d.array(boot.devices, 64, x => { if (!x || typeof x.deviceId !== 'string') p.fail('authentication_required'); });
    d.array(boot.keyEnvelopes, 4096, x => { if (!x || typeof x !== 'object') p.fail('authentication_required'); });
    const approved = new Set(boot.devices.filter(x => x.revokedAt === null && boot.keyEnvelopes.some(e => e.recipientType === 'device' && e.recipientDeviceId === x.deviceId && !e.revokedAt && !e.envelope?.revokedAt)).map(x => x.deviceId));
    for (const value of result.bindings) {
      const proof = require('./sync-v2/identity').mac(this.#idKeyHex, 'wrss.sync.v2/signing-key-bind', value.body);
      const message = p.lp([p.utf8('wrss.sync.v2/signing-key-possession'), p.jb(value.body), p.utf8(value.bindingProof)]);
      if (proof !== value.bindingProof || !p.checkSignature(Buffer.from(p.base64url(value.body.publicKey, 65)).toString('hex'), message, value.possessionSignature)) p.fail('authentication_required');
      verifyDeviceMapping(this.#serviceKey, value.deviceMapping, this.scope);
      if (!approved.has(value.deviceMapping.body.legacyDeviceId)) p.fail('authentication_required');
    }
    return result;
  }
  signingBinding(value) {
    p.exact(value, ['body', 'bindingProof', 'possessionSignature']);
    const b = value.body; p.exact(b, ['version', 'scope', 'deviceId', 'keyId', 'publicKey', 'authorizedAtMillis', 'revocationRevision']);
    if (b.version !== 2) p.fail('invalid_schema'); d.sameScope(b.scope, this.scope); p.hexBytes(b.deviceId, 16); p.hexBytes(b.keyId, 16);
    if (p.base64url(b.publicKey, 65)[0] !== 4) p.fail('invalid_encoding');
    p.uint(b.authorizedAtMillis); p.d64(b.revocationRevision); p.base64url(value.bindingProof, 32); d.signature(value.possessionSignature);
  }
  async registerSigningKey(body) {
    this.signingBinding(body); if (body.body.deviceId !== this.deviceId) p.fail('scope_mismatch');
    return this.result(await this.#call('POST', '/devices/signing-key', {body, write: true}), ['deviceId', 'keyId', 'registered', 'revocationRevision'], v => {
      if (v.deviceId !== this.deviceId || v.keyId !== body.body.keyId || v.registered !== true) p.fail('invalid_schema'); p.d64(v.revocationRevision);
    });
  }
  async ancestry(head, stop, limit = 64) {
    d.oid(head, 'commit'); d.oid(stop, 'commit', true); if (p.uint(limit, 64) < 1) p.fail('invalid_schema');
    return this.result(await this.#call('GET', '/account/ancestry', {query: {head, stop, limit}, maxBytes: 262144}), ['head', 'stop', 'headers', 'nextOid', 'complete'], v => {
      if (v.head !== head || v.stop !== stop) p.fail('invalid_schema'); d.oid(v.nextOid, 'commit', true); d.bool(v.complete); let next = head;
      d.array(v.headers, limit, h => {
        p.exact(h, ['commitOid', 'headerOid', 'body', 'signature']); d.signedCommit({body: h.body, signature: h.signature}); d.sameScope(h.body.scope, this.scope);
        if (h.commitOid !== next || p.oid('commit', p.jb(h.body)) !== h.commitOid || p.oid('commit-header', p.jb({body: h.body, signature: h.signature})) !== h.headerOid) p.fail('hash_mismatch'); next = h.body.accountParent;
      });
      if (next !== v.nextOid || v.complete !== (next === stop) || !v.complete && v.headers.length === 0) p.fail('ref_continuity_unavailable');
    });
  }
  async history(pageToken = null) {
    d.page(pageToken);
    return this.result(await this.#call('GET', '/history', {query: {pageToken}}), ['items', 'pageToken'], v => {
      d.page(v.pageToken); d.array(v.items, 100, x => { p.exact(x, ['commitOid', 'retiredAtMillis', 'expiresAtMillis', 'authorDeviceId']); d.oid(x.commitOid, 'commit'); p.uint(x.retiredAtMillis); p.uint(x.expiresAtMillis); p.hexBytes(x.authorDeviceId, 16); if (x.expiresAtMillis - x.retiredAtMillis !== 604800000) p.fail('invalid_schema'); });
      for (let i = 1; i < v.items.length; i++) { const a = v.items[i - 1], b = v.items[i]; if (a.retiredAtMillis < b.retiredAtMillis || a.retiredAtMillis === b.retiredAtMillis && a.commitOid >= b.commitOid) p.fail('invalid_schema'); }
    });
  }
  async requestResult(requestId) {
    p.hexBytes(requestId, 16);
    return this.result(await this.#call('GET', '/requests/' + requestId), ['status', 'response'], v => {
      if (!['succeeded', 'unknown'].includes(v.status) || v.status === 'unknown' && v.response !== null || v.status === 'succeeded' && (!v.response || typeof v.response !== 'object' || Array.isArray(v.response))) p.fail('invalid_schema');
    });
  }
  async reserve(requestId, objects, leaseMillis = 600000) {
    p.hexBytes(requestId, 16); if (p.uint(leaseMillis, 600000) < 1) p.fail('invalid_schema');
    d.sorted(objects, 512, x => { p.exact(x, ['oid', 'totalBytes']); d.oid(x.oid, CONTROL_TYPES); p.uint(x.totalBytes, 1048576); }, x => x.oid);
    return this.result(await this.#call('POST', '/objects/reserve', {body: {scope: this.scope, requestId, channel: 'control', objects, leaseMillis}, write: true}), ['reservationId', 'expiresAtMillis', 'objects', 'reservedBytes'], v => {
      p.hexBytes(v.reservationId, 16); p.uint(v.expiresAtMillis); p.uint(v.reservedBytes);
      if (!Array.isArray(v.objects) || v.objects.length !== objects.length) p.fail('invalid_schema');
      v.objects.forEach((x, i) => { p.exact(x, ['oid', 'totalBytes', 'durableOffset']); if (x.oid !== objects[i].oid || x.totalBytes !== objects[i].totalBytes || p.uint(x.durableOffset) > x.totalBytes) p.fail('invalid_schema'); });
    });
  }
  async putPart(oid, offset, reservationId, requestId, part) {
    d.oid(oid, CONTROL_TYPES); p.uint(offset); p.hexBytes(reservationId, 16); p.hexBytes(requestId, 16);
    if (offset % 65536 || !Buffer.isBuffer(part) || part.length < 1 || part.length > 65536) p.fail('invalid_schema');
    const headers = {'x-watchrss-sync-repo-id': this.scope.repoId, 'x-watchrss-sync-library-epoch': this.scope.libraryEpoch,
      'x-watchrss-sync-content-generation': this.scope.contentGeneration, 'x-watchrss-sync-reservation-id': reservationId,
      'x-watchrss-sync-request-id': requestId, 'x-watchrss-sync-part-sha256': createHash('sha256').update(part).digest('hex')};
    return this.result(await this.#call('PUT', `/objects/${oid}/parts/${offset}`, {body: part, headers, write: true}), ['oid', 'durableOffset', 'receipt'], v => {
      if (v.oid !== oid || p.uint(v.durableOffset) < offset + part.length) p.fail('invalid_schema');
      d.receipt(v.receipt, this.scope, oid);
      if (v.receipt.body.durableOffset !== v.durableOffset || v.durableOffset > v.receipt.body.totalBytes ||
          v.durableOffset !== v.receipt.body.totalBytes && v.durableOffset % 65536) p.fail('invalid_schema');
    });
  }
  async complete(oid, reservationId, requestId, totalBytes) {
    d.oid(oid, CONTROL_TYPES); p.hexBytes(reservationId, 16); p.hexBytes(requestId, 16); p.uint(totalBytes, 1048576);
    return this.result(await this.#call('POST', `/objects/${oid}/complete`, {body: {scope: this.scope, reservationId, requestId, totalBytes}, write: true}), ['oid', 'receipt'], v => {
      if (v.oid !== oid) p.fail('invalid_schema'); d.receipt(v.receipt, this.scope, oid); if (v.receipt.body.durableOffset !== totalBytes || v.receipt.body.totalBytes !== totalBytes) p.fail('invalid_schema');
    });
  }
  verifyContentReceipt(value, oid, totalBytes, durableOffset) {
    d.receipt(value, this.scope, oid);
    const b = value.body, now = this.now(); p.uint(now);
    if (b.totalBytes !== totalBytes || b.durableOffset !== durableOffset || b.createdAtMillis > now || b.expiresAtMillis <= now) p.fail('invalid_schema');
    if (!this.#serviceKey || !require('./sync-objects-service-key').verifyServiceSignature(this.#serviceKey,
      'wrss.sync.v2/object-receipt-sign', b, value.signature)) p.fail('signature_invalid');
    return value;
  }
  async contentHaveWant(windowId, oids) {
    this.assertContent(); d.sorted(oids, 512, x => d.oid(x, 'blob|recipe'));
    const result = await this.haveWant(windowId, oids);
    this.assertContent();
    for (const item of result.objects) if (item.status !== 'missing') this.verifyContentReceipt(item.receipt, item.oid, item.totalBytes, item.durableOffset);
    return result;
  }
  async contentReserve(requestId, objects, leaseMillis = 600000, signal) {
    this.assertContent(); p.hexBytes(requestId, 16); if (p.uint(leaseMillis, 600000) < 1) p.fail('invalid_schema');
    d.sorted(objects, 512, x => { p.exact(x, ['oid', 'totalBytes']); d.oid(x.oid, 'blob|recipe'); if (p.uint(x.totalBytes, 266264) < 1) p.fail('invalid_schema'); }, x => x.oid);
    return this.result(await this.#call('POST', '/objects/reserve', {body: {scope: this.scope, requestId, channel: 'content', objects, leaseMillis}, content: true, signal}),
      ['reservationId', 'expiresAtMillis', 'objects', 'reservedBytes'], v => {
        p.hexBytes(v.reservationId, 16); p.uint(v.expiresAtMillis); p.uint(v.reservedBytes);
        if (!Array.isArray(v.objects) || v.objects.length !== objects.length) p.fail('invalid_schema');
        v.objects.forEach((x, i) => { p.exact(x, ['oid', 'totalBytes', 'durableOffset']);
          if (x.oid !== objects[i].oid || x.totalBytes !== objects[i].totalBytes || p.uint(x.durableOffset) > x.totalBytes || x.durableOffset !== x.totalBytes && x.durableOffset % 65536) p.fail('invalid_schema'); });
        if (v.expiresAtMillis <= this.now()) p.fail('reservation_expired');
      });
  }
  async contentPutPart(oid, offset, reservationId, requestId, part, totalBytes, signal) {
    this.assertContent(); d.oid(oid, 'blob|recipe'); p.uint(offset); p.hexBytes(reservationId, 16); p.hexBytes(requestId, 16); p.uint(totalBytes, 266264);
    if (offset % 65536 || !Buffer.isBuffer(part) || part.length < 1 || part.length > 65536 || offset + part.length > totalBytes || part.length !== 65536 && offset + part.length !== totalBytes) p.fail('invalid_schema');
    const headers = {'x-watchrss-sync-repo-id': this.scope.repoId, 'x-watchrss-sync-library-epoch': this.scope.libraryEpoch,
      'x-watchrss-sync-content-generation': this.scope.contentGeneration, 'x-watchrss-sync-reservation-id': reservationId,
      'x-watchrss-sync-request-id': requestId, 'x-watchrss-sync-part-sha256': createHash('sha256').update(part).digest('hex')};
    return this.result(await this.#call('PUT', `/objects/${oid}/parts/${offset}`, {body: part, headers, content: true, signal}), ['oid', 'durableOffset', 'receipt'], v => {
      if (v.oid !== oid || p.uint(v.durableOffset, totalBytes) < offset + part.length ||
          v.durableOffset !== totalBytes && v.durableOffset % 65536) p.fail('invalid_schema');
      this.verifyContentReceipt(v.receipt, oid, totalBytes, v.durableOffset);
    });
  }
  async contentComplete(oid, reservationId, requestId, totalBytes, signal) {
    this.assertContent(); d.oid(oid, 'blob|recipe'); p.hexBytes(reservationId, 16); p.hexBytes(requestId, 16); p.uint(totalBytes, 266264);
    return this.result(await this.#call('POST', `/objects/${oid}/complete`, {body: {scope: this.scope, reservationId, requestId, totalBytes}, content: true, signal}), ['oid', 'receipt'], v => {
      if (v.oid !== oid) p.fail('invalid_schema'); this.verifyContentReceipt(v.receipt, oid, totalBytes, totalBytes);
    });
  }
  async contentRange(oid, start, end, totalBytes, signal) {
    this.assertContent(); d.oid(oid, 'blob|recipe'); p.uint(start); p.uint(end); p.uint(totalBytes, 266264);
    if (start > end || end >= totalBytes || end - start + 1 > 65536) p.fail('invalid_range');
    const result = await this.#call('GET', '/objects/' + oid, {raw: true, range: {start, end}, maxBytes: end - start + 1, content: true, signal});
    if (result.headers.get('content-range') !== `bytes ${start}-${end}/${totalBytes}` ||
        result.headers.get('content-length') !== String(end - start + 1) || result.bytes.length !== end - start + 1) p.fail('invalid_range');
    if (![oid, `"${oid}"`].includes(result.headers.get('etag'))) p.fail('hash_mismatch');
    if (result.headers.has('content-encoding') && result.headers.get('content-encoding') !== 'identity') p.fail('invalid_encoding');
    this.assertContent(); return result.bytes;
  }
  async demand(body, signal) {
    this.assertContent(false);
    p.exact(body, ['scope', 'entityKey', 'bodyRevision', 'requesterDeviceId', 'demandId', 'demandAtMillis', 'expiresAtMillis']);
    d.sameScope(body.scope, this.scope); p.hexBytes(body.entityKey, 32); p.hexBytes(body.bodyRevision, 16); p.hexBytes(body.demandId, 16);
    if (body.requesterDeviceId !== this.deviceId) p.fail('scope_mismatch');
    p.uint(body.demandAtMillis); p.uint(body.expiresAtMillis); const now = this.now();
    if (Math.abs(body.demandAtMillis - now) > 30000 || body.expiresAtMillis <= now || body.expiresAtMillis > now + 600000) p.fail('invalid_schema');
    return this.result(await this.#call('POST', '/demand', {body, signal}), ['demandId', 'expiresAtMillis', 'accepted'], v => {
      if (v.accepted !== true || v.demandId !== body.demandId || v.expiresAtMillis !== body.expiresAtMillis) p.fail('invalid_schema');
    });
  }
  publishResult(value) {
    return this.result(value, ['account', 'device', 'serverRevision'], v => { d.account(v.account); d.ref(v.device); p.d64(v.serverRevision); if (v.device.ref !== `refs/devices/${this.deviceId}/index` || v.account.commitOid !== v.device.commitOid) p.fail('invalid_schema'); });
  }
  async stage(update) {
    p.exact(update, ['body', 'signature', 'relayGrant']);
    if (update.relayGrant !== null) p.fail('feature_disabled'); d.refUpdate({body: update.body, signature: update.signature}, this.scope);
    if (update.body.ref !== `refs/devices/${this.deviceId}/index`) p.fail('scope_mismatch');
    return this.result(await this.#call('POST', '/refs/cas', {body: update, write: true}), ['ref', 'commitOid', 'revision', 'serverRevision'], v => {
      d.ref({ref: v.ref, commitOid: v.commitOid, revision: v.revision}); p.d64(v.serverRevision);
      if (v.ref !== update.body.ref || v.commitOid !== update.body.newCommitOid) p.fail('invalid_schema');
    });
  }
  async publish(body) {
    d.publish(body, this.scope, this.deviceId);
    return this.publishResult(await this.#call('POST', '/account/publish', {body, write: true}));
  }
  repoInit() { require('./cli-policy').rejectKeyWrite(); }
  keyCommit() { require('./cli-policy').rejectKeyWrite(); }
  keyRotate() { require('./cli-policy').rejectKeyWrite(); }
}
module.exports = {SyncObjectsHTTP, accountId, legacyDeviceId, isolatedURL, nativeCredentials, readResponseBytes: bytes};
