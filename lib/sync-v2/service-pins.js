// C3: trust comes from the existing authenticated bootstrap, never capabilities.
const p=require('./primitives'),crypto=require('../crypto'),util=require('../util'),env=require('./envelope');
const locks=new WeakMap();
function changed(){return Object.assign(Error('云同步服务密钥变化，请更新应用'),{code:'service_key_changed',retryable:false});}
function key(value){p.exact(value,['receiptKeyId','receiptSigningPublicKey','algorithm']);p.hexBytes(value.receiptKeyId,16);if(value.algorithm!=='ES256')p.fail('unsupported_feature');const bytes=p.base64url(value.receiptSigningPublicKey,91);let pub;try{pub=crypto.publicKeyUncompressedFromSpki(bytes);require('../../vendor/noble-crypto').p256.ProjectivePoint.fromHex(pub).assertValidity();}catch{p.fail('invalid_encoding');}return {value:p.clone(value),publicHex:util.hexEncode(pub)};}
function nativePinPort(){p.fail('service_pin_port_required');}

class ServicePins{
 constructor(port=nativePinPort()){this.port=port;}
 async accept(accountId,origin,bootstrap,check=()=>{}){
  p.hexBytes(accountId,16);const incoming=key(bootstrap?.syncV2);let roots=locks.get(this.port.identity||this.port);if(!roots){roots=new Map();locks.set(this.port.identity||this.port,roots);}const name=accountId+'@'+origin;
  const task=(roots.get(name)||Promise.resolve()).catch(()=>{}).then(async()=>{
   check();const old=await this.port.read(accountId,origin);check();
   if(old){p.exact(old,['accountId','origin','key']);key(old.key);if(old.accountId!==accountId||old.origin!==origin||p.canonical(old.key)!==p.canonical(incoming.value))throw changed();}
   else{await this.port.write(accountId,origin,{accountId,origin,key:incoming.value});check();const persisted=await this.port.read(accountId,origin);if(p.canonical(persisted)!==p.canonical({accountId,origin,key:incoming.value}))p.fail('local_storage_write_failed');}
   return incoming;
  });roots.set(name,task);try{return await task;}finally{if(roots.get(name)===task)roots.delete(name);}
 }
}
module.exports={ServicePins,key,changed};
