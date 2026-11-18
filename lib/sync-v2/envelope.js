// Strict v2 network bytes. Reuses the existing AES API with the FINAL AAD.
const p=require('./primitives'),crypto=require('../crypto'),util=require('../util');
function parse(bytes,canonical=false){
 const text=typeof bytes==='string'?bytes:util.bytesToUtf8(bytes);
 if(typeof bytes!=='string'&&!util.bytesEqual(bytes,p.utf8(text)))p.fail('invalid_encoding');
 let result;try{result=require('../json-raw').parse(text);}catch{p.fail('invalid_encoding');}
 // J's integer subset also rejects -0, fractions, nonfinite and unsafe values.
 const encoded=p.canonical(result);if(canonical&&encoded!==text)p.fail('invalid_encoding');return result;
}
function header(h,size){
 p.exact(h,['domain','version','scope','keyVersion','type','opaqueContentId','encoding','plainBytes','encodedBytes','salt','nonce']);
 if(h.domain!=='wrss.sync.v2/sealed'||h.version!==2||!['meta','state','blob','recipe'].includes(h.type)||!['identity','gzip'].includes(h.encoding))p.fail('invalid_schema');
 p.scope(h.scope);if(p.uint(h.keyVersion,4294967295)<1)p.fail('invalid_schema');p.hexBytes(h.opaqueContentId,32);p.base64url(h.salt,32);p.base64url(h.nonce,12);p.uint(h.plainBytes,262144);p.uint(h.encodedBytes,262144);
 if(h.encodedBytes!==size||(h.encoding==='identity'&&h.encodedBytes!==h.plainBytes)||(h.encoding==='gzip'&&(!h.plainBytes||h.encodedBytes*100>h.plainBytes*95)))p.fail('invalid_schema');
}
function crc32(bytes){let crc=0xffffffff;for(const b of bytes){crc^=b;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}return (crc^0xffffffff)>>>0;}
function gzipMember(bytes,plainBytes){
 try{
  if(bytes.length<18||bytes[0]!==31||bytes[1]!==139||bytes[2]!==8||(bytes[3]&0xe0))p.fail('invalid_encoding');
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),flags=bytes[3];let at=10;
  const need=n=>{if(at+n>bytes.length-8)p.fail('invalid_encoding');};
  if(flags&4){need(2);const n=view.getUint16(at,true);at+=2;need(n);at+=n;}
  for(const flag of [8,16])if(flags&flag){while(true){need(1);if(bytes[at++]===0)break;}}
  if(flags&2){need(2);if((crc32(bytes.subarray(0,at))&65535)!==view.getUint16(at,true))p.fail('invalid_encoding');at+=2;}
  const output=new Uint8Array(plainBytes);let size=0,fed=0;
  // Pinned fflate Inflate exposes consumed-bit state. Small input slices bound
  // transient expansion; output never grows past the authenticated plainBytes.
  const inflate=new(require('../../vendor/fflate-browser').Inflate)(chunk=>{if(size+chunk.length>plainBytes)p.fail('invalid_encoding');output.set(chunk,size);size+=chunk.length;});
  while(at+fed<bytes.length){const part=bytes.subarray(at+fed,Math.min(at+fed+128,bytes.length));fed+=part.length;inflate.push(part,false);if(inflate.s.f&&!inflate.s.l)break;}
  const consumed=fed-inflate.p.length+Math.ceil(inflate.s.p/8),end=at+consumed;
  if(!inflate.s.f||inflate.s.l||end+8!==bytes.length||size!==plainBytes||view.getUint32(end,true)!==crc32(output)||view.getUint32(end+4,true)!==plainBytes)p.fail('invalid_encoding');
  return output;
 }catch{p.fail('invalid_encoding');}
}
function open(bytes,oid,scope,idKey,contentKeys){
 p.scope(scope);if(!(bytes instanceof Uint8Array)||bytes.length<24||bytes.length>266264)p.fail('invalid_encoding');
 const size=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(4,false);
 if(util.bytesToUtf8(bytes.subarray(0,4))!=='WRS2'||size>4096||8+size+16>bytes.length)p.fail('invalid_encoding');
 const aad=bytes.subarray(8,8+size),h=parse(aad,true);header(h,bytes.length-8-size-16);p.objectOid(oid,h.type);
 if(p.oid(h.type,bytes)!==oid)p.fail('hash_mismatch');if(p.canonical(h.scope)!==p.canonical(scope))p.fail('scope_mismatch');
 const key=contentKeys[h.keyVersion];if(!key||key.length!==32||idKey.length!==32)p.fail('authentication_required');
 const derived=crypto.hkdfSha256(key,p.base64url(h.salt,32),p.lp([p.utf8('wrss.sync.v2/aead'),p.sha(aad)]),32);let encoded;
 try{encoded=crypto.aesGcmDecrypt(derived,p.base64url(h.nonce,12),bytes.subarray(8+size),aad);}catch{p.fail('aead_invalid');}
 const plain=h.encoding==='gzip'?gzipMember(encoded,h.plainBytes):encoded;
 if(plain.length!==h.plainBytes||p.opaque(idKey,scope,h.type,plain)!==h.opaqueContentId)p.fail('fingerprint_mismatch');
 return {header:h,plain,value:h.type==='blob'?null:parse(plain,true)};
}
module.exports={parse,header,gzipMember,open};
