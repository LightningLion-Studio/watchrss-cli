// RC7 authenticated candidate closure. No business writes and no applied ACK.
const p=require('./primitives'),e=require('./envelope'),control=require('./control'),codec=require('./note-segments');
const same=(a,b)=>p.canonical(a)===p.canonical(b);
function stateHeader(bytes){
  if(!(bytes instanceof Uint8Array))p.fail('invalid_schema');
  if(bytes.length>=8){const n=new DataView(bytes.buffer,bytes.byteOffset+4,4).getUint32(0,false);if(n<=4096&&8+n<=bytes.length)return e.parse(bytes.subarray(8,8+n),true);}
  return null;
}
function stateBounds(bytes,header){
  if(header&&typeof header.plainBytes==='number'&&header.plainBytes>codec.LIMIT||bytes.length>codec.LIMIT+4120)p.fail('object_too_large');
}
function stateSize(bytes){stateBounds(bytes,stateHeader(bytes));}
function refsEncoding(bytes){if(!(bytes instanceof Uint8Array))p.fail('invalid_schema');e.parse(bytes,true);}
function refsSize(bytes){refsEncoding(bytes);if(bytes.length>codec.LIMIT)p.fail('object_too_large');}
function sizes(bytes,objects,tables){
  // Check all obtained raw encodings before choosing a size failure. Neither
  // traversal order nor a missing sibling changes the protocol's first error.
  for(const t of tables.values())if(t?.bytes)refsEncoding(t.bytes);
  const headers=[bytes,...objects.values()].map(b=>[b,stateHeader(b)]);
  for(const t of tables.values())if(t?.bytes&&t.bytes.length>codec.LIMIT)p.fail('object_too_large');
  for(const [b,h]of headers)stateBounds(b,h);
}
function hashes(oid,bytes,objects,tables){
  if(p.oid('state',bytes)!==oid)p.fail('hash_mismatch');
  for(const [id,b]of objects)if(p.oid('state',b)!==id)p.fail('hash_mismatch');
  for(const t of tables.values())if(t?.bytes&&typeof t.info?.refsOid==='string'&&/^state-refs:sha256:[a-f0-9]{64}$/.test(t.info.refsOid)&&p.oid('state-refs',t.bytes)!==t.info.refsOid)p.fail('hash_mismatch');
}
function verifyRefs(t,oid,scope,keys){
  p.exact(t.info,['scope','parentOid','refsOid','authorDeviceId','keyId','totalBytes']);
  const value=e.parse(t.bytes,true);p.exact(value,['body','signature']);
  p.exact(value.body,['scope','stateOid','segmentOids']);
  const b=value.body;p.scope(b.scope);p.scope(t.info.scope);p.objectOid(b.stateOid,'state');
  if(typeof value.signature!=='string'||!Array.isArray(b.segmentOids)||b.segmentOids.length>2048||new Set(b.segmentOids).size!==b.segmentOids.length)p.fail('invalid_schema');
  for(const id of b.segmentOids)p.objectOid(id,'state');
  if(!same(t.info.scope,scope)||!same(b.scope,scope))p.fail('scope_mismatch');
  return control.refs('state-refs',t.bytes,t.info,oid,scope,keys,b.segmentOids).body.segmentOids;
}
function authenticate({state,oid,bytes,objects,tables,scope,idKey,contentKeys,keys,maxBytes=2*1024*1024,supported}) {
  if(!codec.structure(state,supported))return {state,segments:[]};
  if(!(objects instanceof Map)||!(tables instanceof Map))p.fail('invalid_schema');
  const ids=state.noteSegments,all=[oid,...ids],visibleObjects=new Map(ids.filter(id=>objects.has(id)).map(id=>[id,objects.get(id)])),visibleTables=new Map(all.filter(id=>tables.has(id)).map(id=>[id,tables.get(id)]));
  sizes(bytes,visibleObjects,visibleTables);
  for(const id of all)if(!tables.get(id)?.bytes||!tables.get(id)?.info||id!==oid&&!objects.has(id))p.fail('closure_incomplete');
  let resident=bytes.length;
  for(const t of visibleTables.values())resident+=t.bytes.length;
  for(const b of visibleObjects.values())resident+=b.length;
  if(resident>maxBytes)p.fail('storage_pressure');
  hashes(oid,bytes,visibleObjects,visibleTables);
  const opened=e.open(bytes,oid,scope,idKey,contentKeys).value;
  if(!same(opened,state))p.fail('invalid_schema');
  const values=ids.map(id=>e.open(objects.get(id),id,scope,idKey,contentKeys).value),refs=new Map();
  for(const id of all)refs.set(id,verifyRefs(tables.get(id),id,scope,keys));
  if(!same(refs.get(oid),ids))p.fail('invalid_schema');
  for(const id of ids)if(refs.get(id).length)p.fail('invalid_schema');
  const ordinary=codec.reassemble(state,values,maxBytes);
  return {state:ordinary,segments:ids.map((id,i)=>({oid:id,bytes:require('../util').base64UrlEncode(objects.get(id)),value:values[i],table:tables.get(id)}))};
}
async function read(reader,state,oid,bytes,windowId,guard=()=>{}) {
  codec.structure(state,reader.noteSegmentsSupported===false?['note-conflicts.v1']:undefined);
  const objects=new Map(),tables=new Map(),maxBytes=Math.floor((reader.store.maxBytes||8*1024*1024)/4),failures=[],budgetStop=new WeakSet();
  let charged=bytes.length,missing=false;
  const defer=error=>{
    if(budgetStop.has(error))throw error;
    // A missing item cannot hide a size failure in another obtained item.
    if(['object_missing','not_found','closure_incomplete'].includes(error.code)){missing=true;return;}
    if(['object_too_large','invalid_schema','hash_mismatch','scope_mismatch','signature_invalid','aead_invalid','fingerprint_mismatch'].includes(error.code)){failures.push(error);return;}
    throw error;
  };
  const inspect=fn=>{try{fn();}catch(error){if(error.code==='object_too_large')failures.push(error);else throw error;}};
  const charge=n=>{charged+=n;if(charged>maxBytes){const size=failures.find(e=>e.code==='object_too_large');if(size){budgetStop.add(size);throw size;}p.fail('storage_pressure');}};
  inspect(()=>stateSize(bytes));charge(0);
  for(const id of [oid,...state.noteSegments]) {
    guard();
    try{
      const info=await reader.client.request('GET','/state-refs/'+encodeURIComponent(id),{windowId});
      p.exact(info,['version','scope','parentOid','refsOid','authorDeviceId','keyId','totalBytes']);const {version,...mapping}=info;
      if(version!==2)failures.push(Object.assign(Error('invalid_schema'),{code:'invalid_schema'}));
      p.objectOid(info.refsOid,'state-refs');
      const raw=await reader.client.rawGet(info.refsOid,windowId);if(!(raw instanceof Uint8Array))p.fail('invalid_schema');tables.set(id,{bytes:raw,info:mapping});inspect(()=>refsSize(raw));charge(raw.length);
    }catch(error){defer(error);}
    if(id!==oid)try{
      const received=await reader.client.objects([id],windowId);if(!(received instanceof Map))p.fail('invalid_schema');const b=received.get(id);
      if(!b){missing=true;continue;}
      if(!(b instanceof Uint8Array))p.fail('invalid_schema');objects.set(id,b);inspect(()=>stateSize(b));charge(b.length);
    }catch(error){defer(error);}
  }
  sizes(bytes,objects,tables);
  const sizeFailure=failures.find(error=>error.code==='object_too_large');if(sizeFailure)throw sizeFailure;
  if(missing)p.fail('closure_incomplete');
  hashes(oid,bytes,objects,tables);
  if(failures.length)throw failures.find(error=>error.code==='hash_mismatch')||failures[0];
  if(!state.noteSegments.length){const t=tables.get(oid);if(!t)p.fail('closure_incomplete');if(verifyRefs(t,oid,reader.client.scope,reader.keys).length)p.fail('invalid_schema');return {state,segments:[],refs:t.bytes};}
  return {...authenticate({state,oid,bytes,objects,tables,scope:reader.client.scope,idKey:reader.idKey,contentKeys:reader.contentKeys,keys:reader.keys,maxBytes,supported:reader.noteSegmentsSupported===false?['note-conflicts.v1']:undefined}),refs:tables.get(oid).bytes};
}
function reusable(entries,context) {
  const cache=new Map();
  for(const item of entries||[]) {
    const bytes=p.base64url(item.bytes),opened=e.open(bytes,item.oid,context.scope,context.idKey,context.contentKeys);
    if(opened.header.type!=='state')p.fail('invalid_schema');
    const t=item.table;if(!t)p.fail('closure_incomplete');
    const refs=verifyRefs({...t,bytes:t.bytes instanceof Uint8Array?t.bytes:p.base64url(t.bytes)},item.oid,context.scope,context.keys);
    if(refs.length)p.fail('invalid_schema');
    cache.set(p.hash(opened.plain),{oid:item.oid,bytes,plain:opened.plain});
  }
  return cache;
}
module.exports={authenticate,read,reusable};
