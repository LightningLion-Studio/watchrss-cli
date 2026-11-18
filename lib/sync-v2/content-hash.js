// Versioned checkpoint for the pinned bundled noble SHA256 implementation.
// Only encrypted local descriptors contain this state; never network input.
const p=require('./primitives'),{sha256}=require('../../vendor/noble-crypto');
function restore(v){
  const h=sha256.create();if(!v)return h;
  p.exact(v,['version','words','buffer','length','pos']);p.uint(v.length,536870912);p.uint(v.pos,63);
  if(v.version!==1||!Array.isArray(v.words)||v.words.length!==8||v.words.some(x=>!Number.isInteger(x)||x<-2147483648||x>2147483647)||v.pos!==v.length%64)p.fail('invalid_schema');
  h.set(...v.words);h.buffer.set(p.base64url(v.buffer,64));h.length=v.length;h.pos=v.pos;return h;
}
function snapshot(h){return {version:1,words:h.get(),buffer:require('../util').base64UrlEncode(h.buffer),length:h.length,pos:h.pos};}
function opaqueDigest(idKey,scope,digest){return require('../util').hexEncode(require('../crypto').hmacSha256(idKey,p.lp([p.utf8('wrss.sync.v2/content'),p.jb(scope),p.utf8('recipe'),digest])));}
module.exports={restore,snapshot,opaqueDigest};
