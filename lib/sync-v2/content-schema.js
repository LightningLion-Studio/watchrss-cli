// Content schemas are independent of business apply and deletion authority.
const p = require('./primitives'), e = require('./envelope');
const same = (a, b) => p.canonical(a) === p.canonical(b);
function recipe(r, binding) {
  p.exact(r, ['version','entityKey','bodyRevision','opaqueContentId','totalPlainBytes','plaintextSha256','blocks','ranges']);
  if (r.version !== 2) p.fail('invalid_schema');
  p.hexBytes(r.entityKey,32); p.hexBytes(r.bodyRevision,16);
  p.hexBytes(r.opaqueContentId,32); p.hexBytes(r.plaintextSha256,32); p.uint(r.totalPlainBytes);
  if (!Array.isArray(r.blocks) || !Array.isArray(r.ranges)) p.fail('invalid_schema');
  if (r.blocks.length > 2048 || r.ranges.length > 100000 || p.jb(r).length > 262144) p.fail('object_too_large');
  let total = 0;
  r.blocks.forEach((b,i) => {
    p.exact(b,['index','oid','plainBytes','opaqueContentId']); p.objectOid(b.oid,'blob'); p.hexBytes(b.opaqueContentId,32);
    if (b.index !== i || !p.uint(b.plainBytes,262144) || i < r.blocks.length-1 && b.plainBytes !== 262144) p.fail('invalid_schema');
    total += b.plainBytes;
  });
  if (total !== r.totalPlainBytes) p.fail('invalid_schema');
  let prior = null; const parts = new Set();
  for (const v of r.ranges) {
    p.exact(v,['logicalPart','offset','length']); p.text(v.logicalPart,1024); p.uint(v.offset); p.uint(v.length);
    if (!Number.isSafeInteger(v.offset+v.length) || v.offset+v.length > total || parts.has(v.logicalPart)) p.fail('invalid_schema');
    if (prior && (prior.offset > v.offset || prior.offset === v.offset && (prior.logicalPart > v.logicalPart || prior.logicalPart === v.logicalPart && prior.length > v.length))) p.fail('invalid_schema');
    parts.add(v.logicalPart); prior = v;
  }
  if (binding) for (const k of ['entityKey','bodyRevision','opaqueContentId','totalPlainBytes']) {
    if (binding[k] !== undefined && binding[k] !== r[k]) p.fail('body_revision_changed');
  }
  if(binding?.contentBytes!==undefined&&binding.contentBytes!==r.totalPlainBytes)p.fail('body_revision_changed');
  return r;
}
function signed(value, fields, domain, scope, pub) {
  p.exact(value,['body','signature']); p.exact(value.body,fields); p.scope(value.body.scope);
  if (!same(value.body.scope,scope)) p.fail('scope_mismatch');
  if (!p.checkSignature(pub,p.signedMessage('wrss.sync.v2/'+domain,value.body),value.signature)) p.fail('signature_invalid');
  return value.body;
}
function lifetime(b,now) {
  p.hexBytes(b.storeId,16); if(p.d64(b.receiptRevision)<1n) p.fail('invalid_schema');
  p.uint(b.createdAtMillis); p.uint(b.expiresAtMillis); p.uint(now);
  if (b.expiresAtMillis <= b.createdAtMillis || b.expiresAtMillis-b.createdAtMillis > 604800000) p.fail('invalid_schema');
  if (b.createdAtMillis > now+30000 || b.expiresAtMillis <= now) p.fail('window_expired');
}
function receipt(value,scope,pub,now,oid,total,offset,types='(?:blob|recipe|state)') {
  const b = signed(value,['version','scope','oid','totalBytes','durableOffset','storeId','receiptRevision','createdAtMillis','expiresAtMillis'],'object-receipt-sign',scope,pub);
  p.objectOid(b.oid,types); p.uint(b.totalBytes,266264); p.uint(b.durableOffset,b.totalBytes); lifetime(b,now);
  if (b.version!==2 || b.oid!==oid || b.totalBytes!==total || b.durableOffset!==offset) p.fail('invalid_schema');
  return b;
}
function availability(value,scope,pub,now,binding,blobOids) {
  const b = signed(value,['version','scope','entityKey','bodyRevision','recipeOid','status','blobOidsHash','storeId','receiptRevision','createdAtMillis','expiresAtMillis'],'availability-sign',scope,pub);
  p.hexBytes(b.entityKey,32); p.hexBytes(b.bodyRevision,16); p.objectOid(b.recipeOid,'recipe'); lifetime(b,now);
  if (b.version!==2 || !['source-pending','cloud-ready','source-unavailable'].includes(b.status)) p.fail('invalid_schema');
  for (const k of ['entityKey','bodyRevision','recipeOid']) if (b[k]!==binding[k]) p.fail('body_revision_changed');
  if (b.status==='cloud-ready') {
    if(!Array.isArray(blobOids)||blobOids.length>2048) p.fail('invalid_schema');
    blobOids.forEach(oid=>p.objectOid(oid,'blob'));
    if(b.blobOidsHash!==p.hash(p.jb(blobOids))) p.fail('hash_mismatch');
  } else if(b.blobOidsHash!==null) p.fail('invalid_schema');
  return b;
}
function openRecipe(bytes,oid,scope,idKey,keys,binding) {
  const r=recipe(e.open(bytes,oid,scope,idKey,keys).value,binding);if(binding?.contentBytes!==undefined&&binding.contentBytes!==r.totalPlainBytes)p.fail('body_revision_changed');return r;
}
function openBlock(bytes,block,scope,idKey,keys) {
  const opened=e.open(bytes,block.oid,scope,idKey,keys);
  if(opened.header.type!=='blob'||opened.plain.length!==block.plainBytes||opened.header.opaqueContentId!==block.opaqueContentId) p.fail('fingerprint_mismatch');
  return opened.plain;
}
// C7: no segmented note encoding or note-segments.v1 in P3A.
function singleState(state) {
  if(p.jb(state).length>262144)p.fail('object_too_large');
  if(state.noteSegments?.length||state.requiredFeatures?.includes('note-segments.v1'))p.fail('unsupported_feature');
  return state;
}
module.exports={recipe,receipt,availability,openRecipe,openBlock,singleState};
