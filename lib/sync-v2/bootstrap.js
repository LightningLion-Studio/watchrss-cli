const _excluded = ["domain", "salt", "nonce"],
  _excluded2 = ["salt", "nonce"];
function _objectWithoutPropertiesLoose(source, excluded) {
  if (source == null) return {};
  var target = {};
  var sourceKeys = Object.keys(source);
  var key, i;
  for (i = 0; i < sourceKeys.length; i++) {
    key = sourceKeys[i];
    if (excluded.indexOf(key) >= 0) continue;
    target[key] = source[key];
  }
  return target;
}
// Authentication and recovery of an EXISTING repo only. No repo-init or key writes.
// Existing-repo K_id delivery/recovery. No request sending, repo-init or key writes.
const p=require('./primitives'),crypto=require('../crypto'),util=require('../util');
const {idCommitment,descriptorOid,verifyDescriptor,mac}=require('./identity');
const equal=(a,b)=>p.canonical(a)===p.canonical(b);
function requestBody(b) {
  p.exact(b, ['version', 'accountId', 'scope', 'descriptorOid', 'recipientDeviceId', 'recipientPlatform', 'requestId', 'challenge', 'wrappingKeyVersion', 'expiresAtMillis']);
  p.hexBytes(b.accountId, 16);
  p.scope(b.scope);
  p.objectOid(b.descriptorOid, 'repo-descriptor');
  p.hexBytes(b.recipientDeviceId, 16);
  p.hexBytes(b.requestId, 16);
  p.hexBytes(b.challenge, 32);
  p.uint(b.expiresAtMillis);
  if (b.version !== 2 || !['watch', 'android', 'mini', 'cli'].includes(b.recipientPlatform) || p.uint(b.wrappingKeyVersion, 4294967295) < 1) p.fail('invalid_schema');
}
function deliveryRequest(body, wrapKey) {
  requestBody(body);
  return {
    body: p.clone(body),
    proof: mac(wrapKey, 'wrss.sync.v2/id-key-request', body)
  };
}
function verifyRequest(req, d, key, now, member) {
  p.exact(req, ['body', 'proof']);
  requestBody(req.body);
  const b = req.body;
  p.uint(now);
  if (!member.authorized || b.recipientDeviceId !== member.deviceId || b.recipientPlatform !== member.platform || b.accountId !== d.body.accountId || !equal(b.scope, d.body.scope) || b.descriptorOid !== descriptorOid(d) || b.wrappingKeyVersion !== d.body.wrappingKeyVersion || b.expiresAtMillis <= now || b.expiresAtMillis > now + 300000 || req.proof !== mac(key, 'wrss.sync.v2/id-key-request', b)) p.fail('authentication_required');
}
function unwrap(value, key) {
  p.exact(value, ['header', 'ciphertext']);
  const h = value.header,
    aad = p.jb(h),
    salt = p.base64url(h.salt, 32),
    nonce = p.base64url(h.nonce, 12),
    derived = crypto.hkdfSha256(p.hexBytes(key, 32), salt, p.lp([p.utf8(h.domain), p.sha(aad)]), 32);
  const bytes = crypto.aesGcmDecrypt(derived, nonce, p.base64url(value.ciphertext), aad),
    decoded = util.bytesToUtf8(bytes),
    v = JSON.parse(decoded);
  p.exact(v, ['idKeyHex']);
  p.hexBytes(v.idKeyHex, 32);
  if (p.canonical(v) !== decoded) p.fail('invalid_encoding');
  return v.idKeyHex;
}
function receive(value, req, d, key, now, member) {
  verifyDescriptor(d, key, req.body.accountId, req.body.scope, req.body.descriptorOid);
  verifyRequest(req, d, key, now, member);
  p.exact(value.header, ['domain', ...Object.keys(req.body), 'salt', 'nonce']);
  const _value$header = value.header,
    {
      domain
    } = _value$header,
    bound = _objectWithoutPropertiesLoose(_value$header, _excluded);
  if (domain !== 'wrss.sync.v2/id-key-delivery' || !equal(bound, req.body)) p.fail('authentication_required');
  const id = unwrap(value, key);
  if (idCommitment(id) !== d.body.idKeyCommitment) p.fail('fingerprint_mismatch');
  return id;
}
function recover(value, d, key, accountId, scope, pin) {
  verifyDescriptor(d, key, accountId, scope, pin);
  p.exact(value.header, ['version', 'domain', 'accountId', 'scope', 'descriptorOid', 'wrappingKeyVersion', 'salt', 'nonce']);
  const _value$header2 = value.header,
    bound = _objectWithoutPropertiesLoose(_value$header2, _excluded2);
  if (!equal(bound, {
    version: 2,
    domain: 'wrss.sync.v2/id-key-recovery',
    accountId,
    scope,
    descriptorOid: pin,
    wrappingKeyVersion: d.body.wrappingKeyVersion
  })) p.fail('authentication_required');
  const id = unwrap(value, key);
  if (idCommitment(id) !== d.body.idKeyCommitment) p.fail('fingerprint_mismatch');
  return id;
}

module.exports={deliveryRequest,receive,recover};
