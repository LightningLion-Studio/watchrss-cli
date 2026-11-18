'use strict';

// Node HTTP DTO checks, separate from the committed mini protocol port.
// Transport results are not authenticated HeadPins or business application ACKs.
const p = require('./sync-v2/primitives');
const schema = require('./sync-v2/schema');
const PREFIX = '/functions/v1/sync/v2';
const TYPES = 'meta|state|blob|recipe|tree|commit|state-refs|recipe-refs|commit-header|repo-descriptor|id-key-recovery';
const oid = (value, type = TYPES, nullable = false) => p.objectOid(value, type, nullable);
const sameScope = (a, b) => { p.scope(a); if (p.canonical(a) !== p.canonical(b)) p.fail('scope_mismatch'); };
const bool = value => { if (typeof value !== 'boolean') p.fail('invalid_schema'); };
const array = (value, max, check) => {
  if (!Array.isArray(value) || value.length > max) p.fail('invalid_schema');
  for (const item of value) check(item);
};
function sorted(value, max, check, key = x => x) {
  array(value, max, check);
  for (let i = 1; i < value.length; i++) if (key(value[i - 1]) >= key(value[i])) p.fail('invalid_schema');
}
const feature = value => { if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(value)) p.fail('invalid_schema'); };
const page = value => { if (value !== null) p.text(value, 2048); };
function account(value) {
  p.exact(value, ['commitOid', 'revision', 'rollbackGeneration']);
  oid(value.commitOid, 'commit', true); p.d64(value.revision); p.d64(value.rollbackGeneration);
  if ((value.commitOid === null) !== (value.revision === '0') || value.commitOid === null && value.rollbackGeneration !== '0') p.fail('invalid_schema');
}
function refName(value) {
  if (typeof value !== 'string' || !/^refs\/(account\/current|devices\/[a-f0-9]{32}\/index)$/.test(value)) p.fail('invalid_schema');
}
function ref(value) {
  p.exact(value, ['ref', 'commitOid', 'revision']); refName(value.ref);
  oid(value.commitOid, 'commit', true); p.d64(value.revision);
  if ((value.commitOid === null) !== (value.revision === '0')) p.fail('invalid_schema');
}
const WINDOW = ['account', 'serverRevision', 'historyFloorRevision', 'windowId', 'expiresAtMillis'];
function window(value) {
  account(value.account); p.d64(value.serverRevision); p.d64(value.historyFloorRevision);
  if (p.d64(value.historyFloorRevision) > p.d64(value.serverRevision)) p.fail('invalid_schema');
  p.hexBytes(value.windowId, 16); p.uint(value.expiresAtMillis);
}
function response(value, scope, fields, check) {
  p.exact(value, ['version', 'scope', ...fields]);
  if (value.version !== 2) p.fail('upgrade_required');
  sameScope(value.scope, scope); check(value); return value;
}
function signature(value) { p.base64url(value, 64); }
function refUpdate(value, scope) {
  p.exact(value, ['body', 'signature']); signature(value.signature);
  const b = value.body;
  p.exact(b, ['version', 'scope', 'ref', 'expectedOid', 'expectedRevision', 'newCommitOid', 'requestId', 'issuedAtMillis', 'expiresAtMillis']);
  if (b.version !== 2) p.fail('invalid_schema'); sameScope(b.scope, scope); refName(b.ref);
  oid(b.expectedOid, 'commit', true); oid(b.newCommitOid, 'commit'); p.d64(b.expectedRevision); p.hexBytes(b.requestId, 16);
  p.uint(b.issuedAtMillis); p.uint(b.expiresAtMillis);
  if (b.expiresAtMillis <= b.issuedAtMillis || b.expiresAtMillis - b.issuedAtMillis > 300000) p.fail('invalid_schema');
}
function publish(value, scope, deviceId) {
  p.exact(value, ['account', 'device', 'relayGrant']);
  if (value.relayGrant !== null) p.fail('feature_disabled');
  refUpdate(value.account, scope); refUpdate(value.device, scope);
  const a = value.account.body, d = value.device.body;
  if (a.ref !== 'refs/account/current' || d.ref !== `refs/devices/${deviceId}/index` ||
      a.requestId !== d.requestId || a.newCommitOid !== d.newCommitOid) p.fail('invalid_schema');
}
function receipt(value, scope, expectedOid) {
  p.exact(value, ['body', 'signature']); signature(value.signature); const b = value.body;
  p.exact(b, ['version', 'scope', 'oid', 'totalBytes', 'durableOffset', 'storeId', 'receiptRevision', 'createdAtMillis', 'expiresAtMillis']);
  if (b.version !== 2 || b.oid !== expectedOid) p.fail('invalid_schema');
  sameScope(b.scope, scope); oid(b.oid); p.uint(b.totalBytes); p.uint(b.durableOffset); p.hexBytes(b.storeId, 16);
  if (b.durableOffset > b.totalBytes || p.d64(b.receiptRevision) < 1n) p.fail('invalid_schema');
  p.uint(b.createdAtMillis); p.uint(b.expiresAtMillis);
  if (b.expiresAtMillis <= b.createdAtMillis || b.expiresAtMillis - b.createdAtMillis > 604800000) p.fail('invalid_schema');
}
function signedCommit(value) {
  p.exact(value, ['body', 'signature']); schema.commitBody(value.body); signature(value.signature);
  if (p.jb(value).length > 262144) p.fail('object_too_large');
}
function checkpoint(value, scope) {
  p.exact(value, ['body', 'signature']); signature(value.signature); const b = value.body;
  p.exact(b, ['scope', 'checkpointId', 'serverRevision', 'refs', 'account', 'historyFloorRevision', 'historyFloorMillis', 'windowId', 'issuedAtMillis', 'expiresAtMillis']);
  if (scope) sameScope(b.scope, scope); else p.scope(b.scope);
  window(b); p.hexBytes(b.checkpointId, 16); p.uint(b.historyFloorMillis); p.uint(b.issuedAtMillis);
  if (b.expiresAtMillis <= b.issuedAtMillis || b.expiresAtMillis - b.issuedAtMillis > 300000) p.fail('invalid_schema');
  sorted(b.refs, 64, r => { p.exact(r, ['deviceId', 'commitOid', 'refRevision']); p.hexBytes(r.deviceId, 16); oid(r.commitOid, 'commit'); if (p.d64(r.refRevision) < 1n) p.fail('invalid_schema'); }, r => r.deviceId);
  return value;
}
function errorDTO(value, status, scope) {
  p.exact(value, ['error']); const e = value.error;
  p.exact(e, ['code', 'retryable', 'retryAfterMillis', 'details']);
  if (typeof e.code !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(e.code)) p.fail('invalid_schema');
  bool(e.retryable);
  if ([429, 503].includes(status)) { if (p.uint(e.retryAfterMillis, 60000) < 1) p.fail('invalid_schema'); }
  else if (e.retryAfterMillis !== null) p.fail('invalid_schema');
  switch (e.code) {
    case 'ref_conflict': p.exact(e.details, ['currentOid', 'currentRevision']); oid(e.details.currentOid, 'commit', true); p.d64(e.details.currentRevision); break;
    case 'rollback_conflict': p.exact(e.details, ['currentGeneration', 'currentAccountOid', 'currentRevision']); p.d64(e.details.currentGeneration); oid(e.details.currentAccountOid, 'commit'); p.d64(e.details.currentRevision); break;
    case 'offset_conflict': p.exact(e.details, ['durableOffset']); p.uint(e.details.durableOffset); break;
    case 'closure_incomplete': p.exact(e.details, ['missing']); array(e.details.missing, 512, x => oid(x)); break;
    case 'unsupported_feature': case 'upgrade_required': p.exact(e.details, ['requiredFeatures']); sorted(e.details.requiredFeatures, 32, feature); break;
    // The checkpoint remains untrusted transport input until protocol verification.
    case 'history_expired': p.exact(e.details, ['checkpoint']); checkpoint(e.details.checkpoint, scope); break;
    default: p.exact(e.details, []);
  }
  return Object.assign(Error(e.code), {code: e.code, status, retryable: e.retryable, retryAfterMillis: e.retryAfterMillis, details: p.clone(e.details)});
}
module.exports = {p, PREFIX, oid, sameScope, bool, array, sorted, feature, page, account, ref, refName, WINDOW, window, response, signature, refUpdate, publish, receipt, signedCommit, checkpoint, errorDTO};
