'use strict';

// Metadata-only journal for the fixed shared control uploader. This native
// adapter never requires the mini projection's text port, root or key fields.
const path = require('node:path');
const p = require('./sync-v2/primitives');
const {ProjectionStore, acquireLocalLock} = require('./projection-store');
const {ContentFilePort} = require('./sync-objects-content-port');
class ControlUploadStore {
  #key;
  constructor(client, {root, mode, localKey, checkIdentity = () => {}}) {
    if (!['hybrid', 'cloud'].includes(mode) || !(localKey instanceof Uint8Array) || localKey.length !== 32) p.fail('invalid_schema');
    this.#key = Buffer.from(localKey);
    this.context = p.clone({scope: client.scope, deviceId: client.deviceId, mode, origin: client.origin, binding: client.binding});
    this.check = () => {
      checkIdentity(); client.check();
      if (p.canonical({...this.context, scope: client.scope, deviceId: client.deviceId, origin: client.origin, binding: client.binding}) !== p.canonical(this.context)) p.fail('scope_mismatch');
    };
    this.port = new ContentFilePort(root, this.check);
    this.root = path.join(this.port.root, 'control-upload-v1', p.hash(p.jb(this.context)));
  }
  native(name) {
    this.check();
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(name)) p.fail('invalid_storage_path');
    return new ProjectionStore({root: this.root, enabled: true, accountId: this.context.binding.accountId,
      repoId: this.context.scope.repoId, localLibraryId: p.hash(p.jb(['control-upload', this.context, name])).slice(0, 32),
      key: this.#key, checkIdentity: this.check});
  }
  close() { this.#key.fill(0); this.check = () => p.fail('feature_disabled'); }
  async load(name) {
    const native = this.native(name);
    try { const state = native.read(); return {version: state.stateVersion, value: p.clone(state.controlUpload || null)}; }
    finally { native.close(); }
  }
  async update(name, fn) {
    const native = this.native(name);
    try {
      const state = native.read(), value = await fn(p.clone(state.controlUpload || null));
      native.transaction(state.stateVersion, tx => { tx.state.controlUpload = p.clone(value); }); return value;
    } catch (error) {
      if (/ENOSPC|quota|no space|storage.*limit/i.test(error.code || error.message || '')) p.fail('storage_pressure');
      throw error;
    } finally { native.close(); }
  }
  async run(oid, fn) {
    this.check(); p.objectOid(oid, '(?:meta|state|tree|commit)');
    await this.port.mkdir(this.root);
    // This lock is independent of projection transactions and other objects.
    // Reopening a dead process retains the same journal and replay charge.
    let release;
    try { release = acquireLocalLock(path.join(this.root, 'upload-' + p.hash(p.utf8(oid)) + '.lock')); }
    catch (error) {
      if (error.code === 'projection_busy') throw require('./sync-v2/cloud').failure('library_busy', true, 10);
      throw error;
    }
    try { return await fn(); } finally { release(); }
  }
}
function configure(client, options) {
  const uploadStore = new ControlUploadStore(client, options), upload = client.upload.bind(client);
  client.uploadStore = uploadStore;
  client.upload = async (...args) => { client.write(); return uploadStore.run(args[0], () => upload(...args)); };
  return uploadStore;
}
module.exports = {ControlUploadStore, configure};
