'use strict';

// Encrypted metadata only. Original bodies and sealed frames remain owned by
// the caller. ProjectionStore supplies crash recovery, fsync and local CAS.
const {randomBytes, createHash} = require('node:crypto');
const fs = require('node:fs'), path = require('node:path');
const {ProjectionStore, acquireLocalLock} = require('./projection-store');
const {storageContext, FRAME} = require('./sync-objects-content-store');
const {p} = require('./sync-objects-dto');
const requestId = () => randomBytes(16).toString('hex');
class UploadJournal {
  constructor(options, oid, totalBytes, channel) {
    if (!options) p.fail('upload_journal_required');
    const context = storageContext(options);
    const localLibraryId = p.hash(p.jb(['wrss.cli.upload.v1', context, oid, totalBytes, channel])).slice(0, 32);
    this.store = new ProjectionStore({root: options.root, enabled: true, accountId: context.accountId,
      repoId: context.scope.repoId, localLibraryId, key: options.localKey, checkIdentity: options.checkIdentity});
    this.context = context; this.totalBytes = totalBytes; this.fault = options.fault || (() => {});
    let state = this.store.read();
    if (!fs.existsSync(this.store.dir)) this.store.transaction(state.stateVersion, () => {});
    // Independent per-object admission, not the projection writer lock. A
    // network await never holds the business/projection writer. Dead process
    // owners use the same conservative recovery as ProjectionStore.
    this.release = acquireLocalLock(path.join(this.store.dir, 'upload.lock'));
    try {
      state = this.store.read(); this.version = state.stateVersion;
      this.value = state.upload || {confirmedOffset: 0, sentOffset: 0, replayBytes: 0, hashes: {}, reservation: null, pending: null};
    } catch (error) { this.release(); this.store.close(); throw error; }
  }
  close() { try { this.release(); } finally { this.store.close(); } }
  update(change) {
    const next = p.clone(this.value); change(next);
    const result = this.store.transaction(this.version, tx => { tx.state.upload = next; });
    this.version = result.stateVersion; this.value = next;
  }
  assertBinding(http) {
    if (p.canonical(http.identityBinding()) !== p.canonical(this.context.authBinding)) p.fail('scope_mismatch');
  }
  reconcile(offset) {
    if (offset !== this.totalBytes && offset % FRAME || this.value.sentOffset - offset > FRAME) p.fail('offset_conflict');
    // Keep the confirmed high water even when repairing a server rollback.
    this.update(v => { v.confirmedOffset = Math.max(v.confirmedOffset, offset); v.sentOffset = Math.max(v.sentOffset, offset); v.pending = null; });
  }
  reservation(now, renew = false) {
    const old = this.value.reservation;
    if (!old || renew || old.expiresAtMillis !== null && old.expiresAtMillis <= now)
      this.update(v => { v.reservation = {requestId: requestId(), reservationId: null, expiresAtMillis: null}; });
    return this.value.reservation;
  }
  reserved(result) {
    this.update(v => { v.reservation.reservationId = result.reservationId; v.reservation.expiresAtMillis = result.expiresAtMillis; });
  }
  async prepare(offset, bytes) {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    this.update(v => {
      if (v.hashes[offset] && v.hashes[offset] !== sha256) p.fail('part_conflict');
      const replay = Math.max(0, Math.min(v.sentOffset - offset, bytes.length));
      if (v.replayBytes + replay > FRAME) p.fail('offset_conflict');
      v.hashes[offset] = sha256; v.replayBytes += replay; v.sentOffset = Math.max(v.sentOffset, offset + bytes.length);
      v.pending = {offset, bytes: bytes.length, sha256, requestId: requestId()};
    });
    // A failure here models death after the durable intent but before PUT.
    await this.fault('before-put'); return this.value.pending;
  }
}
module.exports = {UploadJournal};
