// Durable control-object transfer. Reservation DTOs never select a cursor.
const p=require('./primitives'),schema=require('./content-schema');
const active=new WeakMap(),types='(?:meta|state|tree|commit)';
const fail=code=>{throw require('./cloud').failure(code,true);};
function fromProjection(store,client){
 const authBinding=p.hash(p.jb({scope:client.scope,deviceId:client.deviceId,origin:client.origin,binding:client.binding,projection:store.context}));
 // Projection ports store text. ContentStore supplies encrypted two-slot records
 // in a separate directory, outside account projection transactions.
 const port={identity:store.port.identity||store.port,mkdir:dir=>store.port.mkdir(dir),async read(file){const text=await store.port.read(file);return text===null?null:p.base64url(text);},write:(file,bytes)=>store.port.write(file,require('../util').base64UrlEncode(bytes))};
 return new(require('./content-store').ContentStore)({port,root:store.root+'/control-upload-'+authBinding,key:store.key,context:{scope:client.scope,authBinding}});
}
async function have(client,oid,total,windowId,options){
 const v=await client.request('POST','/objects/have-want',{scope:client.scope,windowId,oids:[oid]},options);
 p.exact(v,['version','scope','windowId','objects']);if(v.windowId!==windowId||!Array.isArray(v.objects)||v.objects.length!==1)p.fail('invalid_schema');
 const r=v.objects[0];p.exact(r,['oid','status','totalBytes','durableOffset','receipt']);if(r.oid!==oid)p.fail('invalid_schema');
 if(r.status==='missing'){if(r.totalBytes!==null||r.durableOffset!==0||r.receipt!==null)p.fail('invalid_schema');}
 else{
  if(r.totalBytes!==total||!['present','partial'].includes(r.status)||r.status==='present'&&r.durableOffset!==total||r.status==='partial'&&r.durableOffset>=total)p.fail('invalid_schema');
  schema.receipt(r.receipt,client.scope,client.serviceKey.publicHex,client.now(),oid,total,r.durableOffset,types);
 }
 return r;
}
async function upload(client,oid,bytes,requestId,{guard=()=>{},timeout=()=>30000}={}){
 const options=()=>({timeout:Math.min(30000,Math.max(1,typeof timeout==='function'?timeout():timeout))});await guard();client.write();
 p.objectOid(oid,types);p.hexBytes(requestId,16);if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>266264)p.fail('invalid_schema');
 const rawHash=p.hash(bytes);let digest=p.oid(oid.split(':')[0],bytes);if(oid.startsWith('commit:')){const value=require('./envelope').parse(bytes,true);p.exact(value,['body','signature']);require('./schema').commitBody(value.body);p.base64url(value.signature,64);digest=p.oid('commit',p.jb(value.body));}if(digest!==oid)p.fail('hash_mismatch');
 const store=client.uploadStore;if(!store||typeof store.load!=='function'||typeof store.update!=='function')p.fail('feature_disabled');
 const name='upload-'+p.hash(p.jb({scope:client.scope,deviceId:client.deviceId,origin:client.origin,binding:client.binding,oid})),identity=store.port?.identity||store;
 let locks=active.get(identity);if(!locks){locks=new Set();active.set(identity,locks);}const lock=store.root+'/'+name;if(locks.has(lock))fail('library_busy');locks.add(lock);
 try{
  let d=(await store.load(name)).value||{requestId,total:bytes.length,confirmed:0,sent:0,replay:0,round:0};
  if(d.total!==bytes.length)p.fail('invalid_schema');if(d.rawHash&&d.rawHash!==rawHash)p.fail('hash_mismatch');d.rawHash=rawHash;p.hexBytes(d.requestId,16);p.uint(d.confirmed,bytes.length);p.uint(d.sent,bytes.length);p.uint(d.replay,65536);p.uint(d.round);
  if(d.sent<d.confirmed||d.prefixHash&&d.prefixHash!==p.hash(bytes.subarray(0,d.confirmed)))p.fail('hash_mismatch');
  const save=async()=>{client.check();await store.update(name,()=>d);};
  const action=kind=>p.hash(p.lp([p.utf8('wrss.sync.v2/upload-request'),p.utf8(d.requestId),p.utf8(oid),p.utf8(kind)])).slice(0,32);
  const reserve=async()=>{
   const v=await client.request('POST','/objects/reserve',{scope:client.scope,requestId:action('reserve:'+d.round),channel:'control',objects:[{oid,totalBytes:bytes.length}],leaseMillis:600000},options());
   p.exact(v,['version','scope','reservationId','expiresAtMillis','objects','reservedBytes']);p.hexBytes(v.reservationId,16);p.uint(v.expiresAtMillis);p.uint(v.reservedBytes);
   if(!Array.isArray(v.objects)||v.objects.length!==1)p.fail('invalid_schema');const r=v.objects[0];p.exact(r,['oid','totalBytes','durableOffset']);p.uint(r.durableOffset,bytes.length);
   if(r.oid!==oid||r.totalBytes!==bytes.length||r.durableOffset!==bytes.length&&r.durableOffset%65536)p.fail('invalid_schema');if(v.expiresAtMillis<=client.now())fail('reservation_expired');return v.reservationId;
  };
  const finish=async reservationId=>{const v=await client.request('POST','/objects/'+encodeURIComponent(oid)+'/complete',{scope:client.scope,reservationId,requestId:action('complete:'+d.round),totalBytes:bytes.length},options());p.exact(v,['version','scope','oid','receipt']);if(v.oid!==oid)p.fail('invalid_schema');schema.receipt(v.receipt,client.scope,client.serviceKey.publicHex,client.now(),oid,bytes.length,bytes.length,types);return v;};
  const window=await client.negotiate([],[],options());let reservationId=null,renewals=0;
  while(true){
   await guard();try{
    if(d.renew){reservationId=await reserve();delete d.renew;await save();}
    const remote=await have(client,oid,bytes.length,window.windowId,options());
    if(remote.status==='present')return {version:2,scope:client.scope,oid,receipt:remote.receipt};
    const offset=p.uint(remote.durableOffset,bytes.length);if(offset!==bytes.length&&offset%65536)p.fail('invalid_schema');
    if(Math.max(d.confirmed,d.sent)-offset>65536)fail('offset_conflict');
    d.confirmed=Math.max(d.confirmed,offset);d.sent=Math.max(d.sent,offset);d.prefixHash=p.hash(bytes.subarray(0,d.confirmed));
    if(!reservationId)reservationId=await reserve();await guard();
    if(offset===bytes.length)return await finish(reservationId);
    const part=bytes.subarray(offset,Math.min(bytes.length,offset+65536)),replay=Math.max(0,Math.min(d.sent-offset,part.length));if(d.replay+replay>65536)fail('offset_conflict');
    d.replay+=replay;d.sent=Math.max(d.sent,offset+part.length);d.pending={offset,bytes:part.length,sha256:p.hash(part)};await save();await guard();
    const response=await client.request('PUT','/objects/'+encodeURIComponent(oid)+'/parts/'+offset,part,{...options(),raw:true,headers:require('./cloud').rawHeaders(client.scope,reservationId,action('part:'+offset+':round:'+d.round+':replay:'+d.replay),part)});
    p.exact(response,['version','scope','oid','durableOffset','receipt']);if(response.oid!==oid||p.uint(response.durableOffset,bytes.length)<offset+part.length||response.durableOffset!==bytes.length&&response.durableOffset%65536)p.fail('invalid_schema');
    schema.receipt(response.receipt,client.scope,client.serviceKey.publicHex,client.now(),oid,bytes.length,response.durableOffset,types);
    d.confirmed=Math.max(d.confirmed,response.durableOffset);d.sent=Math.max(d.sent,response.durableOffset);d.prefixHash=p.hash(bytes.subarray(0,d.confirmed));delete d.pending;await save();await guard();if(response.durableOffset===bytes.length)return await finish(reservationId);
   }catch(error){
    if(error.code!=='reservation_expired')throw error;
    // Persist the new identity before attempting renewal. Full expired prefixes
    // must renew before the next C8 query; no local bytes or high water is reset.
    d.round++;d.renew=true;reservationId=null;await save();if(++renewals>2)throw error;
   }
  }
 }finally{locks.delete(lock);}
}
module.exports={upload,fromProjection};
