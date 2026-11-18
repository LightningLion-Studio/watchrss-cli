// Authenticated commit header verification for the local projection.
const {oid,jb,checkSignature,lp,utf8}=require('./primitives');
function validateSignedCommit(value, pub) {
  if (!value || !value.body || typeof value.oid !== "string" || oid("commit", jb(value.body)) !== value.oid) return false;
  return checkSignature(pub, lp([utf8("wrss.sync.v2/commit-sign"), utf8(value.oid)]), value.signature);
}

module.exports={validateSignedCommit};
