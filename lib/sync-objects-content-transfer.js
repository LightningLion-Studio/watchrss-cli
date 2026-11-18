'use strict';

// Bounded, single-object native operations. The fixed-source P3 worker owns
// rank scheduling, recipe/AEAD authentication and business publication. Both
// upload helpers require `resume`: {root, accountId, scope, mode, authBinding,
// localKey, checkIdentity?}. Keep this binding/root/key stable across windows.
// Raw SyncObjectsHTTP part methods are transport primitives, not upload loops.
const {randomBytes, createHash} = require('node:crypto');
const {setImmediate: yieldIO} = require('node:timers/promises');
const {performance} = require('node:perf_hooks');
const d = require('./sync-objects-dto'), {p} = d;
const {FRAME, MAX} = require('./sync-objects-content-store');
const requestId = () => randomBytes(16).toString('hex');
const {UploadJournal} = require('./sync-objects-upload-journal');
function windowBudget({byteBudget = 32 * 1024 * 1024, budgetMillis = 300000, reserveMillis = 10000, monotonic = () => performance.now()} = {}) {
  p.uint(byteBudget, 32 * 1024 * 1024); p.uint(budgetMillis, 300000); p.uint(reserveMillis, 10000);
  if (budgetMillis < reserveMillis || typeof monotonic !== 'function') p.fail('invalid_schema');
  const end = monotonic() + budgetMillis - reserveMillis; let used = 0;
  return {can: size => used + size <= byteBudget && monotonic() < end, add: size => { used += size; }};
}
function descriptor(oid, totalBytes) { d.oid(oid, 'blob|recipe'); if (p.uint(totalBytes, MAX) < 1) p.fail('invalid_schema'); }
function abort(signal) { if (signal?.aborted) p.fail('cloud_operation_cancelled'); }
async function downloadWindow({http, store, oid, totalBytes, signal, ...budget}) {
  descriptor(oid, totalBytes); http.assertContent(); abort(signal);
  const state = await store.status(oid, totalBytes), limit = windowBudget(budget);
  let offset = state.durableOffset;
  while (offset < totalBytes) {
    const size = Math.min(FRAME, totalBytes - offset); if (!limit.can(size)) break;
    http.assertContent(); abort(signal);
    const bytes = await http.contentRange(oid, offset, offset + size - 1, totalBytes, signal);
    offset = await store.append(oid, totalBytes, offset, bytes); limit.add(size); await yieldIO();
  }
  const final = offset === totalBytes ? await store.verifyHash(oid, totalBytes) : await store.status(oid, totalBytes);
  return {...final, persistedBytes: offset - state.durableOffset, status: offset === totalBytes ? 'hash-complete' : 'budget-paused'};
}
async function uploadWindow(options) { return uploadObjectWindow(options, 'content'); }
async function uploadControlWindow(options) { return uploadObjectWindow(options, 'control'); }
async function uploadObjectWindow({http, windowId, oid, totalBytes, readSealedRange, resume, signal, ...budget}, channel) {
  const content = channel === 'content';
  if (content) { descriptor(oid, totalBytes); http.assertContent(); }
  else { d.oid(oid, 'meta|state|tree|commit|state-refs|recipe-refs|commit-header'); if (p.uint(totalBytes, 1048576) < 1) p.fail('invalid_schema'); }
  abort(signal); if (typeof readSealedRange !== 'function') p.fail('invalid_schema');
  const limit = windowBudget(budget), journal = new UploadJournal(resume, oid, totalBytes, channel);
  const check = () => { if (content) http.assertContent(); abort(signal); journal.assertBinding(http); };
  const query = async () => {
    const item = (await (content ? http.contentHaveWant(windowId, [oid]) : http.haveWant(windowId, [oid]))).objects[0];
    check();
    if (item.status !== 'missing') {
      if (item.totalBytes !== totalBytes) p.fail('hash_mismatch');
      http.verifyContentReceipt(item.receipt, oid, totalBytes, item.durableOffset);
    }
    return item;
  };
  const reserve = async renew => {
    const intent = journal.reservation(http.now(), renew);
    if (intent.reservationId) return intent;
    const args = [intent.requestId, [{oid, totalBytes}], 600000];
    const result = content ? await http.contentReserve(...args, signal) : await http.reserve(...args);
    check();
    if (result.expiresAtMillis <= http.now()) p.fail('reservation_expired');
    journal.reserved(result); return journal.value.reservation;
  };
  let readBytes = 0, persistedBytes = 0;
  try {
    // Retry only explicit reservation expiry, never ambiguous PUTs or busy.
    // Expired full prefixes can fail have BEFORE reserve (C8).
    for (let renewal = 0; renewal < 3; renewal++) {
      try {
        let remote = await query();
        if (remote.status === 'present') { journal.reconcile(totalBytes); return {status: 'cloud-present', confirmed: true, persistedBytes, readBytes}; }
        let offset = remote.durableOffset; journal.reconcile(offset);
        if (!limit.can(Math.min(FRAME, totalBytes - offset))) return {status: 'budget-paused', confirmed: false, persistedBytes, readBytes};
        const reservation = await reserve(false);
        // reserve DTOs are immutable request results, never current cursors.
        remote = await query();
        if (remote.status === 'present') { journal.reconcile(totalBytes); return {status: 'cloud-present', confirmed: true, persistedBytes, readBytes}; }
        offset = remote.durableOffset; journal.reconcile(offset);
        while (offset < totalBytes) {
          const size = Math.min(FRAME, totalBytes - offset); if (!limit.can(size)) break;
          check(); const part = await readSealedRange(offset, size); check();
          if (!Buffer.isBuffer(part) || part.length !== size) p.fail('invalid_schema');
          readBytes += size;
          const intent = await journal.prepare(offset, part); check();
          const result = content
            ? await http.contentPutPart(oid, offset, reservation.reservationId, intent.requestId, part, totalBytes, signal)
            : await http.putPart(oid, offset, reservation.reservationId, intent.requestId, part);
          check(); http.verifyContentReceipt(result.receipt, oid, totalBytes, result.durableOffset);
          journal.reconcile(result.durableOffset); persistedBytes += result.durableOffset - offset;
          offset = result.durableOffset; limit.add(size); await yieldIO();
        }
        if (offset === totalBytes) {
          const result = content
            ? await http.contentComplete(oid, reservation.reservationId, requestId(), totalBytes, signal)
            : await http.complete(oid, reservation.reservationId, requestId(), totalBytes);
          check(); http.verifyContentReceipt(result.receipt, oid, totalBytes, totalBytes);
          return {status: 'cloud-present', confirmed: true, persistedBytes, readBytes};
        }
        return {status: 'budget-paused', confirmed: false, persistedBytes, readBytes};
      } catch (error) {
        if (error.code !== 'reservation_expired' || renewal === 2) throw error;
        await reserve(true);
      }
    }
  } finally { journal.close(); }
}
async function readCloudObject({http, oid, totalBytes, signal}) {
  descriptor(oid, totalBytes); const parts = [];
  for (let offset = 0; offset < totalBytes; offset += FRAME) {
    http.assertContent(); abort(signal);
    parts.push(await http.contentRange(oid, offset, Math.min(totalBytes, offset + FRAME) - 1, totalBytes, signal)); await yieldIO();
  }
  const bytes = Buffer.concat(parts);
  if (oid !== oid.split(':')[0] + ':sha256:' + createHash('sha256').update(bytes).digest('hex')) p.fail('hash_mismatch');
  return bytes; // caller still MUST authenticate AEAD, schema and references
}
module.exports = {downloadWindow, uploadWindow, uploadControlWindow, readCloudObject};
