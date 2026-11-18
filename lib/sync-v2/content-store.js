// Per-body encrypted descriptors; immutable ciphertext frames. No business files,
// no giant wx KV, no deletion, no scan of other bodies on a cache lookup.
const p=require('./primitives'),util=require('../util'),crypto=require('../crypto'),env=require('./envelope');
const MAX_BATCH_BYTES=1048576,MAX_BATCH_ITEMS=16;
function batch(items){if(!Array.isArray(items)||items.length>MAX_BATCH_ITEMS||items.reduce((n,x)=>n+x.bytes.length,0)>MAX_BATCH_BYTES)p.fail('object_too_large');}
class ContentStore {
  constructor({port,root,key,context}){
    if(!port||key?.length!==32||!root)p.fail('invalid_schema');p.scope(context.scope);p.hexBytes(context.authBinding,32);
    this.port=port;this.root=root;this.key=key;this.context=p.clone(context);this.metrics={fileReads:0,readBytes:0,fileWrites:0,writeBytes:0,bridgeCalls:0,checkpoints:0};this.serial=Promise.resolve();
  }
  path(name){if(!/^[a-zA-Z0-9_-]{1,160}$/.test(name))p.fail('invalid_schema');return this.root+'/'+name;}
  async read(names){
    if(names.length>MAX_BATCH_ITEMS)p.fail('object_too_large');const paths=names.map(x=>this.path(x));
    this.metrics.bridgeCalls+=this.port.readBatch?1:names.length;
    const values=this.port.readBatch?await this.port.readBatch(paths):await Promise.all(paths.map(x=>this.port.read(x)));
    if(!Array.isArray(values)||values.length!==names.length)p.fail('invalid_schema');
    let bytes=0;for(const v of values){this.metrics.fileReads++;if(v!==null){if(!(v instanceof Uint8Array))p.fail('invalid_encoding');bytes+=v.length;}}
    if(bytes>MAX_BATCH_BYTES)p.fail('object_too_large');this.metrics.readBytes+=bytes;return values;
  }
  async write(items){
    batch(items);await this.port.mkdir(this.root);const values=items.map(x=>({path:this.path(x.name),bytes:x.bytes}));
    this.metrics.bridgeCalls+=this.port.writeBatch?1:items.length;
    try{if(this.port.writeBatch)await this.port.writeBatch(values);else for(const x of values)await this.port.write(x.path,x.bytes);}catch(error){if(/ENOSPC|quota|no space|storage.*limit/i.test(error.code||error.errMsg||error.message||''))p.fail('storage_pressure');throw error;}
    this.metrics.fileWrites+=items.length;this.metrics.writeBytes+=items.reduce((n,x)=>n+x.bytes.length,0);
    const read=await this.read(items.map(x=>x.name));for(let i=0;i<items.length;i++)if(!read[i]||!util.bytesEqual(read[i],items[i].bytes))p.fail('storage_pressure');
  }
  pack(name,version,value){
    const plain=p.jb({version,value});if(plain.length>524288)p.fail('object_too_large');
    const nonce=crypto.randomBytes(12),header={domain:'wrss.sync.v2/local-content',context:this.context,name};
    return p.jb({header,nonce:util.base64UrlEncode(nonce),ciphertext:util.base64UrlEncode(crypto.aesGcmEncrypt(this.key,nonce,plain,p.jb(header)))});
  }
  unpack(name,bytes){
    const v=env.parse(bytes,true);p.exact(v,['header','nonce','ciphertext']);
    if(p.canonical(v.header)!==p.canonical({domain:'wrss.sync.v2/local-content',context:this.context,name}))p.fail('scope_mismatch');
    const r=env.parse(crypto.aesGcmDecrypt(this.key,p.base64url(v.nonce,12),p.base64url(v.ciphertext),p.jb(v.header)),true);
    p.exact(r,['version','value']);p.d64(r.version);return r;
  }
  async load(name){
    const bytes=[(await this.read([name+'-A']))[0],(await this.read([name+'-B']))[0]],records=[];
    for(let i=0;i<2;i++)if(bytes[i]){try{records.push({...this.unpack(name,bytes[i]),slot:i?'B':'A'});}catch(error){if(error.code==='scope_mismatch')throw error;}}
    records.sort((a,b)=>p.d64(a.version)>p.d64(b.version)?-1:1);
    if(records.length===2&&records[0].version===records[1].version&&!util.bytesEqual(bytes[0],bytes[1]))p.fail('replay_detected');
    return records[0]||{version:'0',slot:'B',value:null};
  }
  update(name,fn){
    const next=this.serial.catch(()=>{}).then(async()=>{const old=await this.load(name),version=p.nextD64(old.version),value=await fn(p.clone(old.value)),slot=old.slot==='A'?'B':'A';await this.write([{name:name+'-'+slot,bytes:this.pack(name,version,value)}]);this.metrics.checkpoints++;return value;});
    this.serial=next;return next;
  }
  async object(oid){const bytes=(await this.read(['o-'+oid.slice(-64)]))[0];if(!bytes||p.oid(oid.split(':')[0],bytes)!==oid)p.fail('object_missing');return bytes;}
  async putObject(oid,bytes){if(bytes.length>266264||p.oid(oid.split(':')[0],bytes)!==oid)p.fail('hash_mismatch');await this.write([{name:'o-'+oid.slice(-64),bytes}]);}
  // A single bounded operation publishes an immutable frame then its checkpoint.
  // Host durable ports fsync here; wx's read-back contract is weaker (P3 gate).
  async frame(id,offset,bytes){
    if(offset%65536||!bytes.length||bytes.length>65536)p.fail('invalid_schema');const hash=p.hash(bytes),name='f-'+id+'-'+offset+'-'+hash;
    await this.write([{name,bytes}]);return {name,bytes:bytes.length,hash};
  }
  async frames(rows){
    if(rows.length>5)p.fail('object_too_large');const bytes=await this.read(rows.map(x=>x.name));
    for(let i=0;i<rows.length;i++)if(!bytes[i]||bytes[i].length!==rows[i].bytes||p.hash(bytes[i])!==rows[i].hash)p.fail('hash_mismatch');return util.bytesConcat(bytes);
  }
}
module.exports={ContentStore,MAX_BATCH_BYTES,MAX_BATCH_ITEMS};
