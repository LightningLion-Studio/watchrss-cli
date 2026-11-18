// Explicit foreground windows only. No self-renewing timer, account writer,
// business replacement, deletion, applied ACK or custody ACK.
const p=require('./primitives'),policy=require('./content-policy'),schema=require('./content-schema'),hash=require('./content-hash'),{seal}=require('./content-seal'),util=require('../util');
const lanes=new WeakMap();
class ContentWorker {
  constructor({client,store,idKey,contentKeys,keyVersion,signing,keys,now=Date.now,signals=()=>({}),foreground=()=>false,yieldControl=()=>new Promise(r=>setTimeout(r,0)),hook=()=>{},compress=false,approvedDeviceIds,measureNow=Date.now,contentPublisher,WindowClass=policy.Window}){
    this.WindowClass=WindowClass;this.client=client;this.store=store;this.contentPublisher=contentPublisher;this.idKey=idKey;this.contentKeys=contentKeys;this.keyVersion=keyVersion;this.signing=signing;this.keys=keys;
    this.now=now;this.measureNow=measureNow;this.signals=signals;this.foreground=foreground;this.yieldControl=yieldControl;this.hook=hook;this.compress=compress;
    this.metrics={sourceReads:0,sourceBytes:0,exports:0,compressions:0,encryptions:0,authentications:0,recipeAuthentications:0,publicRefAuthentications:0,decompressions:0,hashBytes:0,networkBytes:0,durableBytes:0,replayBudgetBytes:0,completedObjects:0,yields:0,stages:{},stageMillis:{}};
    this.approvedDeviceIds=approvedDeviceIds||(()=>p.fail('authentication_required'));this.demands=[];this.demandReadAt=null;this.demandClockOffset=0;this.demandTimer=null;this.demandError=null;this.client.afterDemand=()=>this.refreshDemands();
    this.window=null;this.running=false;this.reservationRenewals=new Set();this.client.guard=()=>this.check();this.client.timeout=()=>this.window?.remaining()||1;
  }
  check(bytes=0){if(this.demandError)throw this.demandError;if(!this.window)p.fail('feature_disabled');this.window.check(bytes);this.client.check();}
  async stage(name,fn){const start=this.measureNow();this.metrics.stages[name]=(this.metrics.stages[name]||0)+1;try{return await fn();}finally{this.metrics.stageMillis[name]=(this.metrics.stageMillis[name]||0)+Math.max(0,this.measureNow()-start);}}
  id(item){p.hexBytes(item.entityKey,32);p.hexBytes(item.bodyRevision,16);return p.hash(p.jb({scope:this.client.scope,authBinding:this.store.context.authBinding,entityKey:item.entityKey,bodyRevision:item.bodyRevision,direction:item.direction,recipeOid:item.recipeOid||null}));}
  async save(id,value){await this.stage('checkpoint',()=>this.store.update('body-'+id,()=>value));await this.hook('checkpoint',value);return value;}
  async completedBlob(id,d,oid){
    const saved=(await this.store.load('fairness')).value||{demanded:0,ordinary:1,pending:null};
    if(saved.pending)p.fail('library_busy');
    const next={...policy.completed({demanded:saved.demanded,ordinary:saved.ordinary},{rank:this.activeRank}),pending:{id,value:d,oid}};
    // WAL owns both the fairness award and the next body descriptor. Recovery
    // replays this bounded local write, never authentication or network IO.
    await this.store.update('fairness',()=>next);
    await this.save(id,d);
    await this.store.update('fairness',()=>({...next,pending:null}));
  }
  async recoverFairness(){
    let f=(await this.store.load('fairness')).value||{demanded:0,ordinary:1,pending:null};
    if(f.pending){await this.save(f.pending.id,f.pending.value);f={...f,pending:null};await this.store.update('fairness',()=>f);}
    return f;
  }
  async refreshDemands(){
    const window=this.window,approved=await this.approvedDeviceIds();this.client.check();
    const value=await this.client.demands(approved);if(this.window!==window)return;this.demands=value.demands;
    this.demandReadAt=this.now();this.demandClockOffset=value.serverNowMillis-this.demandReadAt;
    if(this.demandTimer!==null)clearTimeout(this.demandTimer);
    if(this.running)this.demandTimer=setTimeout(()=>{if(this.running)this.refreshDemands().catch(error=>{this.demandError=error;});},30000);
  }
  requestId(id,action){return p.hash(p.jb(['wrss.sync.v2/content-request',id,action])).slice(0,32);}
  reconcilePrefix(oid,bytes,d,remote){
    const old=d.transfer?.oid===oid?d.transfer:{oid,offset:0},local=p.uint(old.offset,bytes.length),confirmed=p.uint(old.confirmedOffset??local,bytes.length),sent=p.uint(old.sentOffset??local,bytes.length),server=p.uint(remote.durableOffset,bytes.length);
    const aligned=n=>n===bytes.length||n%65536===0;
    if(!aligned(local)||!aligned(confirmed)||!aligned(sent)||!aligned(server)||confirmed<local||sent<confirmed||sent<local||old.totalBytes!==undefined&&old.totalBytes!==bytes.length)p.fail('invalid_schema');
    if(old.prefixSha256!==undefined&&old.prefixSha256!==p.hash(bytes.subarray(0,local)))p.fail('hash_mismatch');
    if(old.confirmedPrefixSha256!==undefined&&old.confirmedPrefixSha256!==p.hash(bytes.subarray(0,confirmed)))p.fail('hash_mismatch');
    if(old.pendingOffset!==undefined){
      p.uint(old.pendingOffset,bytes.length);p.uint(old.pendingBytes,65536);
      if(!old.pendingBytes||old.pendingOffset%65536||old.pendingOffset+old.pendingBytes>bytes.length||old.pendingSha256!==p.hash(bytes.subarray(old.pendingOffset,old.pendingOffset+old.pendingBytes)))p.fail('hash_mismatch');
    }
    // have() authenticates scope/OID/length/durableOffset. The cached ciphertext
    // OID and local prefix/intent hashes bind this observation to immutable bytes.
    // A partial receipt is not whole-object verification: complete/present is.
    if(Math.max(confirmed,sent)-server>65536)throw require('./cloud').failure('offset_conflict',true,null,{durableOffset:server});
    const high=Math.max(confirmed,server);
    d.transfer={oid,offset:server,totalBytes:bytes.length,confirmedOffset:high,sentOffset:Math.max(sent,server),prefixSha256:p.hash(bytes.subarray(0,server)),confirmedPrefixSha256:p.hash(bytes.subarray(0,high)),receiptHash:remote.receipt?p.hash(p.jb(remote.receipt)):null};
    return server;
  }
  async prepare(item,id,d){
    const source=item.source;if(!source||typeof source.read!=='function'||typeof source.check!=='function')p.fail('invalid_schema');
    p.uint(source.size,536870912);if(Math.ceil(source.size/262144)>2048||!Array.isArray(item.ranges||[])||(item.ranges||[]).length>100000)p.fail('object_too_large');
    await source.check(item.bodyRevision);this.check();
    if(d.size!==undefined&&d.size!==source.size)p.fail('body_revision_changed');d.size=source.size;
    if(d.prepared)return {d,done:false};
    d=d||{};d.blocks=d.blocks||[];d.offset=d.offset||0;
    if(d.offset<source.size){
      const size=Math.min(262144,source.size-d.offset);this.check(size);
      const plain=await this.stage('prepare',()=>source.read(d.offset,size));await source.check(item.bodyRevision);this.check();
      if(!(plain instanceof Uint8Array)||plain.length!==size)p.fail('body_revision_changed');
      this.metrics.sourceReads++;this.metrics.sourceBytes+=plain.length;
      const h=hash.restore(d.hash);h.update(plain);this.metrics.hashBytes+=plain.length;
      const object=await this.stage('seal',()=>seal({scope:this.client.scope,idKey:this.idKey,contentKey:this.contentKeys[this.keyVersion],keyVersion:this.keyVersion,type:'blob',plain,compress:this.compress}));
      this.metrics.encryptions++;if(this.compress)this.metrics.compressions++;
      await this.stage('fileIO',()=>this.store.putObject(object.oid,object.bytes));
      d.blocks.push({index:d.blocks.length,oid:object.oid,plainBytes:plain.length,opaqueContentId:object.header.opaqueContentId});d.offset+=plain.length;d.hash=hash.snapshot(h);
      this.window.bytes+=plain.length;this.metrics.durableBytes+=plain.length;await this.save(id,d);return {d,blob:false};
    }
    const digest=hash.restore(d.hash).digest(),r={version:2,entityKey:item.entityKey,bodyRevision:item.bodyRevision,opaqueContentId:hash.opaqueDigest(this.idKey,this.client.scope,digest),totalPlainBytes:source.size,plaintextSha256:util.hexEncode(digest),blocks:d.blocks,ranges:item.ranges||[]};
    schema.recipe(r);await source.check(item.bodyRevision);this.check();
    const object=seal({scope:this.client.scope,idKey:this.idKey,contentKey:this.contentKeys[this.keyVersion],keyVersion:this.keyVersion,type:'recipe',plain:p.jb(r),compress:this.compress});this.metrics.encryptions++;
    await this.store.putObject(object.oid,object.bytes);d.recipe=r;delete d.blocks;d.recipeOid=object.oid;d.prepared=true;d.uploaded={};this.metrics.exports++;await this.save(id,d);return {d,blob:false};
  }
  async upload(item,id,d,windowId){
    if(!d?.prepared)return this.prepare(item,id,d||{});
    await item.source.check(item.bodyRevision);this.check();if(item.source.size!==d.recipe.totalPlainBytes)p.fail('body_revision_changed');
    const oids=[...d.recipe.blocks.map(b=>b.oid),d.recipeOid],oid=oids.find(x=>!d.uploaded[x]);
    if(oid){
      try{
      // Renew before have: C8 cannot settle an expired full reservation.
      if(d.renewReservationFor===oid){const cached=await this.stage('fileIO',()=>this.store.object(oid));await this.stage('reserve',()=>this.client.reserve(oid,cached.length,this.requestId(id,'reserve:'+oid+':'+d.reservationRound)));delete d.renewReservationFor;await this.save(id,d);}
      // Precise query before cache/object read, including after lost PUT/complete.
      const remote=(await this.stage('have',()=>this.client.have([oid],windowId)))[0];
      if(remote.status==='present'){
        d.uploaded[oid]={receiptHash:p.hash(p.jb(remote.receipt)),expiresAtMillis:remote.receipt.body.expiresAtMillis};delete d.transfer;if(oid.startsWith('blob:'))await this.completedBlob(id,d,oid);else await this.save(id,d);this.metrics.completedObjects++;return {d,blob:oid.startsWith('blob:')};
      }
      const bytes=await this.stage('fileIO',()=>this.store.object(oid));
      if(remote.totalBytes!==null&&remote.totalBytes!==bytes.length)p.fail('invalid_schema');
      const offset=this.reconcilePrefix(oid,bytes,d,remote);
      const reservation=await this.stage('reserve',()=>this.client.reserve(oid,bytes.length,this.requestId(id,'reserve:'+oid+':'+(d.reservationRound||0))));
      // C11: reserve's frozen DTO provides a reservation identity, never a cursor.
      if(offset<bytes.length){
        const part=bytes.subarray(offset,Math.min(bytes.length,offset+65536));this.check(part.length);
        const replay=Math.max(0,Math.min(d.transfer.sentOffset-offset,part.length)),used=p.uint(d.replayBytes||0,65536);
        if(used+replay>65536)throw require('./cloud').failure('offset_conflict',true,null,{durableOffset:offset});
        d.replayBytes=used+replay;d.transfer.sentOffset=Math.max(d.transfer.sentOffset,offset+part.length);d.transfer.pendingOffset=offset;d.transfer.pendingBytes=part.length;d.transfer.pendingSha256=p.hash(part);
        // Persist uncertainty/replay charge before PUT so reopening cannot reset
        // the bound when an acknowledgement or the following checkpoint is lost.
        await this.save(id,d);this.metrics.replayBudgetBytes+=replay;this.check(part.length);
        const result=await this.stage('network',()=>this.client.part(oid,reservation.reservationId,offset,part,bytes.length,this.requestId(id,'part:'+oid+':'+offset+':replay:'+d.replayBytes+':round:'+(d.reservationRound||0)),Math.min(30000,this.window.remaining())));
        this.window.bytes+=part.length;this.metrics.networkBytes+=part.length;this.metrics.durableBytes+=result.durableOffset-offset;
        const high=Math.max(d.transfer.confirmedOffset,result.durableOffset);d.transfer={...d.transfer,offset:result.durableOffset,confirmedOffset:high,sentOffset:Math.max(d.transfer.sentOffset,result.durableOffset),prefixSha256:p.hash(bytes.subarray(0,result.durableOffset)),confirmedPrefixSha256:p.hash(bytes.subarray(0,high)),receiptHash:p.hash(p.jb(result.receipt))};
        delete d.transfer.pendingOffset;delete d.transfer.pendingBytes;delete d.transfer.pendingSha256;
        await this.save(id,d);return {d,blob:false};
      }
      const receipt=await this.stage('complete',()=>this.client.complete(oid,reservation.reservationId,bytes.length,this.requestId(id,'complete:'+oid+':round:'+(d.reservationRound||0))));d.uploaded[oid]={receiptHash:p.hash(p.jb(receipt)),expiresAtMillis:receipt.body.expiresAtMillis};delete d.transfer;
      if(oid.startsWith('blob:'))await this.completedBlob(id,d,oid);else await this.save(id,d);this.metrics.completedObjects++;return {d,blob:oid.startsWith('blob:')};
      }catch(error){if(error.code!=='reservation_expired')throw error;d.reservationRound=p.uint(d.reservationRound||0)+1;d.renewReservationFor=oid;await this.save(id,d);const repeated=this.reservationRenewals.has(oid);this.reservationRenewals.add(oid);return repeated?{d,waiting:'reservation_expired'}:{d,blob:false};}
    }
    if(!d.refs){
      if(!this.signing)p.fail('authentication_required');
      const body={scope:this.client.scope,recipeOid:d.recipeOid,blobOids:d.recipe.blocks.map(x=>x.oid)};
      const refs={body,signature:p.sign(this.signing.privateHex,p.signedMessage('wrss.sync.v2/recipe-refs-sign',body))};
      await this.client.request('POST','/recipe-refs',refs);d.refs=true;await this.save(id,d);return {d,blob:false};
    }
    const binding={entityKey:item.entityKey,bodyRevision:item.bodyRevision,recipeOid:d.recipeOid};
    if(!d.publication){
      if(!this.contentPublisher)return {d,waiting:'index-publication-required'};
      const check=()=>{this.check();};check.timeout=()=>this.window.remaining();const full={...binding,opaqueContentId:d.recipe.opaqueContentId,contentBytes:d.recipe.totalPlainBytes};
      await item.source.check(item.bodyRevision);check();
      const result=await this.stage('indexPublish',()=>this.contentPublisher.publish(full,check,()=>item.source.check(item.bodyRevision)));
      if(result.status!=='published')p.fail('invalid_schema');require('./snapshot').account(result.account);
      if(!result.account.commitOid)p.fail('invalid_schema');d.publication=p.clone(result.account);await this.save(id,d);return {d,blob:false};
    }
    const a=await this.stage('availability',()=>this.client.availability(binding,d.recipe.blocks.map(x=>x.oid)));
    if(a.status!=='cloud-ready')return {d,waiting:a.status};
    d.availability=a.receipt;d.complete=true;await this.save(id,d);return {d,done:true};
  }
  downloadBinding(item,d){if(d?.recipe){schema.recipe(d.recipe,item);if(d.recipeOid!==item.recipeOid)p.fail('body_revision_changed');}}
  async discardPrefix(id,d,error){
    if(!['hash_mismatch','aead_invalid','invalid_encoding','fingerprint_mismatch','invalid_schema'].includes(error.code))throw error;
    // Detach only unverified derived frames; original bodies and authenticated
    // blocks/hash state remain immutable. Reopening fetches this object afresh.
    d.quarantinedTransfer={...d.transfer,code:error.code};delete d.transfer;await this.save(id,d);throw error;
  }
  async download(item,id,d,windowId){
    p.objectOid(item.recipeOid,'recipe');d=d||{authenticated:0,hash:null};this.downloadBinding(item,d);
    const recipe=d.recipe,block=recipe?.blocks[d.authenticated],oid=recipe?(block?.oid||null):item.recipeOid;
    if(oid){
      const remote=(await this.stage('have',()=>this.client.have([oid],windowId)))[0];if(remote.status!=='present')return {d,waiting:'source-pending'};
      if(!d.transfer||d.transfer.oid!==oid)d.transfer={oid,offset:0,frames:[],total:remote.totalBytes};
      const t=d.transfer;if(t.total!==remote.totalBytes)p.fail('invalid_schema');
      if(t.offset<t.total){
        const end=Math.min(t.total,t.offset+65536)-1;this.check(end-t.offset+1);
        const bytes=await this.stage('network',()=>this.client.range(oid,windowId,t.offset,end,t.total,Math.min(30000,this.window.remaining())));
        this.window.bytes+=bytes.length;this.metrics.networkBytes+=bytes.length;
        const row=await this.stage('fileIO',()=>this.store.frame(id,t.offset,bytes));t.frames.push(row);t.offset+=bytes.length;await this.save(id,d);this.metrics.durableBytes+=bytes.length;return {d,blob:false};
      }
      let bytes;try{bytes=await this.store.frames(t.frames);}catch(error){return this.discardPrefix(id,d,error);}this.check();
      if(!recipe){
        let opened;try{opened=await this.stage('recipeAuthentication',()=>schema.openRecipe(bytes,oid,this.client.scope,this.idKey,this.contentKeys,item));}catch(error){return this.discardPrefix(id,d,error);}d.recipe=opened;this.metrics.recipeAuthentications++;d.recipeOid=oid;
        const info=await this.client.request('GET','/recipe-refs/'+encodeURIComponent(oid),{windowId});const {version,...mapping}=info;
        if(version!==2)p.fail('invalid_schema');
        const raw=await this.client.rawGet(info.refsOid,windowId);
        require('./control').refs('recipe-refs',raw,mapping,oid,this.client.scope,this.keys,d.recipe.blocks.map(x=>x.oid));this.metrics.publicRefAuthentications++;
        const a=await this.client.availability({entityKey:item.entityKey,bodyRevision:item.bodyRevision,recipeOid:oid},d.recipe.blocks.map(x=>x.oid));
        if(a.status!=='cloud-ready')return {d,waiting:a.status};d.availability=a.receipt;
      }else{
        let plain;try{plain=await this.stage('authenticate',()=>schema.openBlock(bytes,block,this.client.scope,this.idKey,this.contentKeys));}catch(error){return this.discardPrefix(id,d,error);}this.metrics.authentications++;if(require('./envelope').parse(bytes.subarray(8,8+new DataView(bytes.buffer,bytes.byteOffset).getUint32(4,false)),true).encoding==='gzip')this.metrics.decompressions++;
        const h=hash.restore(d.hash);h.update(plain);d.hash=hash.snapshot(h);this.metrics.hashBytes+=plain.length;d.authenticated++;
      }
      await this.store.putObject(oid,bytes);delete d.transfer;if(recipe)await this.completedBlob(id,d,oid);else await this.save(id,d);this.metrics.completedObjects++;return {d,blob:!!recipe};
    }
    const digest=hash.restore(d.hash).digest();
    if(d.authenticated!==recipe.blocks.length||util.hexEncode(digest)!==recipe.plaintextSha256||hash.opaqueDigest(this.idKey,this.client.scope,digest)!==recipe.opaqueContentId||(d.hash?.length||0)!==recipe.totalPlainBytes)p.fail('fingerprint_mismatch');
    d.complete=true;d.status='local-ready';await this.save(id,d);return {d,done:true};
  }
  // items() is paged by the caller; it may update demand at every fine-frame yield.
  async run(items,windowId){
    const identity=this.store.port.identity||this.store.port;let roots=lanes.get(identity);if(!roots){roots=new Map();lanes.set(identity,roots);}if(this.running||roots.has(this.store.root))p.fail('library_busy');roots.set(this.store.root,this);this.running=true;this.reservationRenewals=new Set();this.demandError=null;this.window=new this.WindowClass({now:this.now,signals:this.signals,foreground:this.foreground});const before=this.metrics.durableBytes;
    try{
      this.check();p.hexBytes(windowId,16);let fairness=await this.recoverFairness();await this.refreshDemands();
      const finished=new Set();
      while(true){
        this.check();if(this.now()-this.demandReadAt>=30000)await this.refreshDemands();const all=await items();if(!Array.isArray(all)||all.length>512)p.fail('object_too_large');
        const ranked=policy.priority(all.map(x=>({...x,complete:x.complete===true||finished.has(this.id(x)),demand:this.demands.find(d=>d.entityKey===x.entityKey&&d.bodyRevision===x.bodyRevision&&d.expiresAtMillis>this.now()+this.demandClockOffset)})),this.now()+this.demandClockOffset),item=policy.choose(ranked,fairness);
        if(!item)return {status:'complete',durableBytes:this.metrics.durableBytes-before};
        const id=this.id(item),saved=(await this.store.load('body-'+id)).value;
        if(item.direction==='download')this.downloadBinding(item,saved);
        if(saved?.complete){if(item.direction==='upload'){await item.source.check(item.bodyRevision);if(item.source.size!==saved.recipe.totalPlainBytes)p.fail('body_revision_changed');}if(item.direction==='download'||saved.availability?.body.expiresAtMillis>this.now()){finished.add(id);continue;}saved.complete=false;saved.uploaded={};}
        this.activeRank=item.rank;const result=await (item.direction==='upload'?this.upload(item,id,saved,windowId):item.direction==='download'?this.download(item,id,saved,windowId):p.fail('invalid_schema'));
        if(result.blob)fairness=await this.recoverFairness();
        if(result.waiting)return {status:'waiting',reason:result.waiting,durableBytes:this.metrics.durableBytes-before};
        if(result.done)finished.add(id);
        this.metrics.yields++;await this.yieldControl();await this.hook('yield',result.d);this.check();
      }
    }catch(error){
      if(error.code==='content_paused')return {status:'paused',reason:error.reason,durableBytes:this.metrics.durableBytes-before};
      if(['cloud_account_busy','library_busy','transport_error','reservation_expired','window_expired','storage_pressure','quota_exceeded','rate_limited','feature_disabled','temporarily_unavailable','ref_conflict','offset_conflict'].includes(error.code))return {status:'waiting',reason:error.code,durableBytes:this.metrics.durableBytes-before};
      throw error;
    }finally{if(this.demandTimer!==null)clearTimeout(this.demandTimer);this.demandTimer=null;this.window=null;this.running=false;roots.delete(this.store.root);}
  }
}
module.exports={ContentWorker};
