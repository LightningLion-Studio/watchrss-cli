'use strict';
// Native product constructor for the frozen CloudClient methods. The shared
// wire implementation and its source hashes stay unchanged.
const {CloudClient, legacyIdentity} = require('./sync-v2/cloud');
const p = require('./sync-v2/primitives');
class NodeCloudClient extends CloudClient {
  constructor(options) {
    const client = Object.create(new.target.prototype);
    p.scope(options.scope); p.hexBytes(options.deviceId, 16);
    client.scope = p.clone(options.scope); client.deviceId = options.deviceId;
    client.origin = require('./sync-objects-origin').origin(options.isolatedOrigin, options.backendBaseUrl ?? options.isolatedOrigin);
    Object.assign(client, {uploadStore: options.uploadStore, transport: options.transport, session: options.session,
      binding: legacyIdentity(options.session()), flags: {indexWrite: options.indexWrite === true, historyRestore: options.historyRestore === true, noteSegments: options.noteSegments === true},
      now: options.now || Date.now, metrics: {requests: 0, networkMillis: 0},
      pins: new(require('./sync-v2/service-pins').ServicePins)(options.servicePinPort), serviceKey: null, blocked: false});
    client.approvedDevices = options.approvedDevices || (() => require('./sync').authenticatedDevices(client.session().userId, client.bootstrap));
    client.ready = client.bindBootstrap(options.bootstrap); client.ready.catch(() => {});
    return client;
  }
  request(method, path, ...args) {
    // Paths are assembled only by the protocol, never used as absolute URLs.
    if (typeof path !== 'string' || !/^\/[a-zA-Z0-9/:%-]+$/.test(path) || path.includes('..') || path.startsWith('//')) p.fail('isolated_backend_required');
    return super.request(method, path, ...args);
  }
}
module.exports = {NodeCloudClient};
