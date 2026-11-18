// Authorized fixed signing bindings and immutable public control-edge objects.
const p=require('./primitives'),util=require('../util'),e=require('./envelope');
function deviceMapping(mapping,scope,servicePublicHex){
 p.exact(mapping,['body','signature']);const m=mapping.body;
 p.exact(m,['scope','deviceId','keyId','legacyDeviceId','approvalRevision']);p.scope(m.scope);p.hexBytes(m.deviceId,16);p.hexBytes(m.keyId,16);p.text(m.legacyDeviceId,128);p.d64(m.approvalRevision);
 if(!m.legacyDeviceId)p.fail('invalid_schema');
 if(!p.checkSignature(servicePublicHex,p.signedMessage('wrss.sync.v2/device-mapping',m),mapping.signature))p.fail('signature_invalid');
 if(p.canonical(m.scope)!==p.canonical(scope))p.fail('scope_mismatch');return m;
}
function signingBinding(value,idKey,scope,members,revision,servicePublicHex,previous=null){
 p.exact(value,['body','bindingProof','possessionSignature','deviceMapping']);const b=value.body;
 p.exact(b,['version','scope','deviceId','keyId','publicKey','authorizedAtMillis','revocationRevision']);p.scope(b.scope);p.hexBytes(b.deviceId,16);p.hexBytes(b.keyId,16);p.uint(b.authorizedAtMillis);p.d64(b.revocationRevision);
 const pub=util.hexEncode(p.base64url(b.publicKey,65));
 p.d64(revision);
 if(b.version!==2||p.canonical(scope)!==p.canonical(b.scope)||p.d64(b.revocationRevision)>p.d64(revision))p.fail('authentication_required');
 const proof=util.base64UrlEncode(require('../crypto').hmacSha256(idKey,p.signedMessage('wrss.sync.v2/signing-key-bind',b)));
 if(proof!==value.bindingProof||!p.checkSignature(pub,p.lp([p.utf8('wrss.sync.v2/signing-key-possession'),p.jb(b),p.utf8(proof)]),value.possessionSignature))p.fail('signature_invalid');
 const m=deviceMapping(value.deviceMapping,scope,servicePublicHex);
 if(m.deviceId!==b.deviceId||m.keyId!==b.keyId)p.fail('authentication_required');
 if(!p.own(members,m.legacyDeviceId)||members[m.legacyDeviceId]?.approved!==true||members[m.legacyDeviceId]?.revoked===true)p.fail('authentication_required');
 const result={deviceId:b.deviceId,keyId:b.keyId,publicHex:pub,legacyDeviceId:m.legacyDeviceId,approvalRevision:m.approvalRevision,revocationRevision:revision};
 if(previous&&(previous.keyId!==result.keyId||previous.publicHex!==result.publicHex||previous.legacyDeviceId!==result.legacyDeviceId||previous.approvalRevision!==result.approvalRevision))p.fail('replay_detected');
 return result;
}
function stateRefs(scope,stateOid,segments,key){const body={scope,stateOid,segmentOids:segments};return {body,signature:p.sign(key,p.signedMessage('wrss.sync.v2/state-refs-sign',body))};}
function refUpdate(value,scope,ref){p.exact(value,['body','signature']);const b=value.body;p.exact(b,['version','scope','ref','expectedOid','expectedRevision','newCommitOid','requestId','issuedAtMillis','expiresAtMillis']);p.scope(b.scope);p.objectOid(b.expectedOid,'commit',true);p.objectOid(b.newCommitOid,'commit');p.d64(b.expectedRevision);p.hexBytes(b.requestId,16);p.uint(b.issuedAtMillis);p.uint(b.expiresAtMillis);p.base64url(value.signature,64);if(b.version!==2||b.ref!==ref||p.canonical(b.scope)!==p.canonical(scope)||b.expiresAtMillis<=b.issuedAtMillis||b.expiresAtMillis-b.issuedAtMillis>300000)p.fail('invalid_schema');}
function refs(type,bytes,info,parent,scope,keys,expected){
 const parentType=type==='state-refs'?'state':'recipe',field=parentType==='state'?'segmentOids':'blobOids';
 p.exact(info,['scope','parentOid','refsOid','authorDeviceId','keyId','totalBytes']);p.scope(info.scope);p.objectOid(info.parentOid,parentType);p.objectOid(info.refsOid,type);p.hexBytes(info.authorDeviceId,16);p.hexBytes(info.keyId,16);p.uint(info.totalBytes,262144);
 if(info.totalBytes!==bytes.length||info.parentOid!==parent||p.canonical(info.scope)!==p.canonical(scope)||p.oid(type,bytes)!==info.refsOid)p.fail('hash_mismatch');
 const value=e.parse(bytes,true),b=value.body;p.exact(value,['body','signature']);p.exact(b,['scope',parentType+'Oid',field]);p.scope(b.scope);p.objectOid(b[parentType+'Oid'],parentType);
 if(p.canonical(b.scope)!==p.canonical(scope)||b[parentType+'Oid']!==parent||!Array.isArray(b[field])||b[field].length>2048)p.fail('invalid_schema');
 for(const oid of b[field])p.objectOid(oid,parentType==='state'?'state':'blob');if(parentType==='state'&&new Set(b[field]).size!==b[field].length)p.fail('invalid_schema');
 const binding=keys[info.authorDeviceId];if(!binding||binding.keyId!==info.keyId||!p.checkSignature(binding.publicHex,p.signedMessage('wrss.sync.v2/'+type+'-sign',b),value.signature))p.fail('signature_invalid');
 if(p.canonical(b[field])!==p.canonical(expected))p.fail('closure_incomplete');return value;
}
function signedCommit(bytes,oid,scope,keys){
 const value=e.parse(bytes,true);p.exact(value,['body','signature']);require('./schema').commitBody(value.body);
 if(p.canonical(value.body.scope)!==p.canonical(scope))p.fail('scope_mismatch');
 if(!require('./trust').validateSignedCommit({...value,oid},keys[value.body.authorDeviceId]?.publicHex))p.fail('signature_invalid');return {...value,oid};
}
module.exports={deviceMapping,signingBinding,stateRefs,refUpdate,refs,signedCommit};
