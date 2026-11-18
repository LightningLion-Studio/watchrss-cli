const p=require('./primitives'),crypto=require('../crypto'),util=require('../util');
function seal({type,plain,scope,idKey,contentKey,keyVersion,compress=false,salt=crypto.randomBytes(32),nonce=crypto.randomBytes(12)}){
  if(!['blob','recipe'].includes(type)||!(plain instanceof Uint8Array)||plain.length>262144||idKey.length!==32||contentKey.length!==32||p.uint(keyVersion,4294967295)<1)p.fail('invalid_schema');
  p.scope(scope);if(salt.length!==32||nonce.length!==12)p.fail('invalid_schema');
  const zipped=compress&&plain.length?require('../../vendor/fflate-browser').gzipSync(plain):null;
  const gzip=zipped&&zipped.length*100<=plain.length*95,encoded=gzip?zipped:plain;
  const header={domain:'wrss.sync.v2/sealed',version:2,scope,keyVersion,type,opaqueContentId:p.opaque(idKey,scope,type,plain),encoding:gzip?'gzip':'identity',plainBytes:plain.length,encodedBytes:encoded.length,salt:util.base64UrlEncode(salt),nonce:util.base64UrlEncode(nonce)};
  const aad=p.jb(header),key=crypto.hkdfSha256(contentKey,salt,p.lp([p.utf8('wrss.sync.v2/aead'),p.sha(aad)]),32),len=new Uint8Array(4);new DataView(len.buffer).setUint32(0,aad.length,false);
  const bytes=util.bytesConcat([p.utf8('WRS2'),len,aad,crypto.aesGcmEncrypt(key,nonce,encoded,aad)]);
  return {oid:p.oid(type,bytes),bytes,header};
}
module.exports={seal};
