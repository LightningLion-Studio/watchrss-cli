// Existing repo descriptor authentication; no network or creation.
const p = require('./primitives'),
  crypto = require('../crypto'),
  util = require('../util');
const equal = (a, b) => p.canonical(a) === p.canonical(b);
const idCommitment = key => p.hash(p.lp([p.utf8('wrss.sync.v2/id-key-commitment'), p.hexBytes(key, 32)]));
const mac = (key, domain, body) => util.base64UrlEncode(crypto.hmacSha256(p.hexBytes(key, 32), p.signedMessage(domain, body)));
const descriptorOid = d => p.oid('repo-descriptor', p.jb(d));
function verifyDescriptor(d, wrapKey, accountId, scope, pin) {
  p.exact(d, ['body', 'proof', 'signature']);
  const b = d.body;
  p.exact(b, ['version', 'accountId', 'scope', 'creationId', 'creatorDeviceId', 'creatorPlatform', 'wrappingKeyVersion', 'creatorPublicKey', 'idKeyCommitment']);
  p.hexBytes(b.accountId, 16);
  p.hexBytes(b.creationId, 16);
  p.hexBytes(b.creatorDeviceId, 16);
  p.hexBytes(b.creatorPublicKey, 65);
  p.hexBytes(b.idKeyCommitment, 32);
  p.scope(b.scope);
  if (b.version !== 2 || !['android', 'mini'].includes(b.creatorPlatform) || p.uint(b.wrappingKeyVersion, 4294967295) < 1) p.fail('invalid_schema');
  if (b.accountId !== accountId || !equal(b.scope, scope) || d.proof !== mac(wrapKey, 'wrss.sync.v2/repo-bootstrap-auth', b) || !p.checkSignature(b.creatorPublicKey, p.signedMessage('wrss.sync.v2/repo-bootstrap-sign', {
    body: b,
    proof: d.proof
  }), d.signature) || pin !== undefined && descriptorOid(d) !== pin) p.fail('authentication_required');
  return true;
}
module.exports={idCommitment,descriptorOid,verifyDescriptor,mac};
