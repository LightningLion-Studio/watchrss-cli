// Authenticated current-control snapshot only. Never invokes body workers,
// business apply or applied ACK. Network/crypto stays outside the store writer.
const p=require('./primitives'),e=require('./envelope'),control=require('./control'),util=require('../util');
function features(xs,supported=['note-segments.v1']){if(!Array.isArray(xs)||xs.length>32)p.fail('invalid_schema');let last='';for(const f of xs){if(typeof f!=='string'||!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(f)||f<=last)p.fail('invalid_schema');last=f;}if(xs.some(f=>!supported.includes(f)))p.fail('unsupported_feature');}
function row(r,supported){
 p.exact(r,['entityKey','metaOid','stateOid','addedAtMillis','rowSequence','deleted','bodyRevision','promiseId','recipeOid','opaqueContentId','contentBytes','requiredFeatures']);p.hexBytes(r.entityKey,32);p.objectOid(r.metaOid,'meta');p.objectOid(r.stateOid,'state');p.uint(r.addedAtMillis);if(p.d64(r.rowSequence)<1n||typeof r.deleted!=='boolean')p.fail('invalid_schema');features(r.requiredFeatures,supported);
 for(const k of ['bodyRevision','promiseId'])if(r[k]!==null)p.hexBytes(r[k],16);p.objectOid(r.recipeOid,'recipe',true);if(r.opaqueContentId!==null)p.hexBytes(r.opaqueContentId,32);if(r.contentBytes!==null)p.uint(r.contentBytes);
 if((r.contentBytes===null)!==(r.opaqueContentId===null)||r.promiseId!==null&&r.recipeOid!==null||r.bodyRevision===null&&(r.promiseId!==null||r.recipeOid!==null)||r.bodyRevision!==null&&r.promiseId===null&&r.recipeOid===null)p.fail('invalid_schema');
}
function account(a){p.exact(a,['commitOid','revision','rollbackGeneration']);p.objectOid(a.commitOid,'commit',true);p.d64(a.revision);p.d64(a.rollbackGeneration);if((a.commitOid===null)!==(a.revision==='0'))p.fail('invalid_schema');}
class SnapshotReader{
 constructor({client,store,idKey,contentKeys,keys,noteSegmentsSupported=true}){this.noteSegmentsSupported=noteSegmentsSupported;this.client=client;this.store=store;this.idKey=idKey;this.contentKeys=contentKeys;this.keys=keys;this.injectedKeys=keys!==undefined;this.metrics={treeNodes:0,rows:0,controlObjects:0,bodyRequests:0};}
 async ancestry(head,stop,guard=()=>{}){
  const values=[],visited=new Set();let next=head;
  while(next!==stop){guard();const page=await this.client.request('GET','/account/ancestry',{head:next,stop,limit:64});p.exact(page,['version','scope','head','stop','headers','nextOid','complete']);
   if(page.head!==next||page.stop!==stop||!Array.isArray(page.headers)||!page.headers.length||page.headers.length>64||p.jb(page).length>262144)p.fail('ref_continuity_unavailable');
   for(const h of page.headers){p.exact(h,['commitOid','headerOid','body','signature']);if(h.commitOid!==next||visited.has(next)||p.oid('commit-header',p.jb({body:h.body,signature:h.signature}))!==h.headerOid)p.fail('invalid_schema');const signed=control.signedCommit(p.jb({body:h.body,signature:h.signature}),h.commitOid,this.client.scope,this.keys);values.push(signed);visited.add(next);next=signed.body.accountParent;}
   if(page.nextOid!==next||page.complete!==(next===stop))p.fail('ref_continuity_unavailable');if(!page.complete&&next===null)p.fail('ref_continuity_unavailable');
  }return values;
 }
 async authorProofs(head,path,initial,window,guard=()=>{}){
  const cached=initial?.manifest.state.longTermHeaders||{},pins=initial?.manifest.state.control?.headPins||{},available=new Map(path.map(h=>[h.oid,h])),used=new Map(),expanded=new Set();available.set(head.oid,head);
  if(pins.accountHead)available.set(pins.accountHead.oid,pins.accountHead);
  const pending=[...available.keys()].map(oid=>({oid,expand:true,own:false}));
  while(pending.length){
   guard();if(window.expiresAtMillis<=this.client.now())p.fail('window_expired');
   const item=pending.pop();let h=used.get(item.oid)||available.get(item.oid);
   if(!h&&p.own(cached,item.oid))h=control.signedCommit(p.jb(cached[item.oid]),item.oid,this.client.scope,this.keys);
   if(!h){
    let page;try{page=await this.client.request('GET','/account/ancestry',{head:item.oid,stop:null,limit:1});}catch(error){if(item.own&&['object_missing','ref_continuity_unavailable'].includes(error.code))p.fail('object_missing');throw error;}
    p.exact(page,['version','scope','head','stop','headers','nextOid','complete']);
    if(page.head!==item.oid||page.stop!==null||!Array.isArray(page.headers)||page.headers.length!==1||p.jb(page).length>262144)p.fail('ref_continuity_unavailable');
    const raw=page.headers[0];p.exact(raw,['commitOid','headerOid','body','signature']);
    if(raw.commitOid!==item.oid||p.oid('commit-header',p.jb({body:raw.body,signature:raw.signature}))!==raw.headerOid)p.fail('hash_mismatch');
    h=control.signedCommit(p.jb({body:raw.body,signature:raw.signature}),item.oid,this.client.scope,this.keys);
    if(page.nextOid!==h.body.accountParent||page.complete!==(h.body.accountParent===null))p.fail('ref_continuity_unavailable');
   }
   // Recheck cached headers under the same currently approved immutable keys.
   h=control.signedCommit(p.jb({body:h.body,signature:h.signature}),item.oid,this.client.scope,this.keys);used.set(item.oid,h);
   if(!item.expand||expanded.has(item.oid)||item.oid===pins.accountOid)continue;expanded.add(item.oid);
   const own=h.body.previousOwnCommit,parent=h.body.accountParent,target=h.body.operation.rollbackTarget;
   if(own)pending.push({oid:own,own:true,expand:own!==pins.authors?.[h.body.authorDeviceId]?.oid});
   if(parent)pending.push({oid:parent,own:false,expand:parent!==pins.accountOid});
   if(target)pending.push({oid:target,own:false,expand:false});
  }
  return [...used.values()];
 }
 async read(window,{guard=()=>{}}={}){
  guard();account(window.account);p.hexBytes(window.windowId,16);p.d64(window.serverRevision);p.d64(window.historyFloorRevision);p.uint(window.expiresAtMillis);if(window.expiresAtMillis<=this.client.now())p.fail('window_expired');
  const initial=await this.store.load(),priorPins=initial?.manifest.state.control?.headPins,pinnedAccountOid=priorPins?.accountOid||null,legacyPins=priorPins&&priorPins.validationVersion!==1,stop=legacyPins?null:pinnedAccountOid;
  // A known ancestor is a replay, not an unknown continuity gap. Reject it
  // before trying to walk its parents forward to the newer persistent pin.
  if(window.account.commitOid!==pinnedAccountOid&&priorPins?.seenOids?.includes(window.account.commitOid))p.fail('replay_detected');
  const knownAccount=initial?.manifest.state.control?.account;if(knownAccount&&(p.d64(window.account.rollbackGeneration)<p.d64(knownAccount.generation)||p.d64(window.account.revision)<p.d64(knownAccount.revision)))p.fail('replay_detected');
  if(window.account.commitOid===null){if(pinnedAccountOid)p.fail('replay_detected');return {status:'empty-confirmed',businessApplied:false};}
  if(!this.injectedKeys){const approved=await this.client.signingKeys(window.windowId,this.idKey,initial?.manifest.state.authorBindings||{});if(initial?.manifest.state.authorRevocationRevision!==undefined&&p.d64(approved.revocationRevision)<p.d64(initial.manifest.state.authorRevocationRevision))p.fail('replay_detected');this.keys=approved.keys;this.revocationRevision=approved.revocationRevision;this.approvalFingerprint=approved.approvalFingerprint;}
  const authBinding=p.hash(p.jb({validationVersion:2,noteSegmentsSupported:this.noteSegmentsSupported,scope:this.client.scope,keys:this.keys,id:p.hash(this.idKey),content:Object.fromEntries(Object.entries(this.contentKeys).map(([version,key])=>[version,p.hash(key)]))}));
  const cached=initial?.manifest.state.currentRemote,current=initial?.manifest.state.control?.account;
  if(!legacyPins&&cached?.commitOid===window.account.commitOid&&cached.authBinding===authBinding&&current?.revision===window.account.revision&&current.generation===window.account.rollbackGeneration)return {status:cached.status,businessApplied:false,bodyRequests:0,checkpointHit:true};
  const headers=await this.ancestry(window.account.commitOid,stop,guard);
  const head=headers[0]||control.signedCommit(await this.client.rawGet(window.account.commitOid,window.windowId),window.account.commitOid,this.client.scope,this.keys);
  if(head.body.rollbackGeneration!==window.account.rollbackGeneration)p.fail('invalid_schema');features(head.body.requiredFeatures,this.noteSegmentsSupported===false?[]:undefined);
  // Older caches were accepted without these control/business checks. Recheck
  // the complete path once without discarding their existing rollback pins.
  if(legacyPins&&head.oid!==priorPins.accountOid&&!headers.some(h=>h.oid===priorPins.accountOid))p.fail('ref_continuity_unavailable');
  const proofInitial=legacyPins?{manifest:{state:{longTermHeaders:initial.manifest.state.longTermHeaders}}}:initial;
  const proofs=await this.authorProofs(head,headers,proofInitial,window,guard),pubs={};for(const [id,key]of Object.entries(this.keys))pubs[id]=key.publicHex;
  if(legacyPins){const full=new(require('./choices').HeadPins)({scope:this.client.scope,accountOid:null,seenOids:[],authors:{}},proofs).observe(head,headers.slice(1),pubs);if(full.error)p.fail(full.error);}
  const initialPins=initial?.manifest.state.control?.headPins||{scope:this.client.scope,accountOid:null,seenOids:[],authors:{}};
  const preflight=new(require('./choices').HeadPins)(initialPins,proofs).observe(head,headers.slice(1),pubs);if(preflight.error)p.fail(preflight.error);
  const names=[],staged=new Map(),oldRows=new Map(),oldTrees=new Map(),noteRevisions={};let stagedBytes=0;
  if(this.store.maxBytes!==undefined&&cached?.authBinding===authBinding)for(const name of initial.manifest.state.currentRemoteFiles||[]){const value=await this.store.get(initial,name);if(value?.row)oldRows.set(value.row.entityKey,{name,value});else if(value?.form)oldTrees.set(p.oid('tree',p.jb(value)),value);}
  const stage=async(name,value)=>{names.push(name);if(this.store.maxBytes===undefined){const latest=await this.store.load();await this.store.commit(latest?.record.version||'0',tx=>tx.put(name,value));return;}stagedBytes+=p.jb(value).length;if(stagedBytes>this.store.maxBytes/4)p.fail('storage_pressure');staged.set(name,value);};
  const visit=async(oid,prefix)=>{
   guard();const bytes=oldTrees.has(oid)?p.jb(oldTrees.get(oid)):(await this.client.objects([oid],window.windowId)).get(oid);if(bytes.length>262144||p.oid('tree',bytes)!==oid)p.fail('hash_mismatch');const tree=e.parse(bytes,true);
   if(tree.version!==2||tree.prefix!==prefix||p.canonical(tree.scope)!==p.canonical(this.client.scope))p.fail('invalid_schema');this.metrics.treeNodes++;let count=0,rowBytes=0;
   if(tree.form==='leaf'){
    p.exact(tree,['version','scope','form','prefix','rows']);if(!Array.isArray(tree.rows)||tree.rows.length>256)p.fail('invalid_schema');let previous='';
    for(const r of tree.rows){guard();row(r,this.noteSegmentsSupported===false?[]:undefined);if(!r.entityKey.startsWith(prefix)||r.entityKey<=previous)p.fail('invalid_schema');previous=r.entityKey;count++;rowBytes+=p.jb(r).length;this.metrics.rows++;
     const prior=oldRows.get(r.entityKey);
     if(prior&&p.canonical(prior.value.row)===p.canonical(r)){if(prior.value.state.payload?.segmentedNote)noteRevisions[r.entityKey]=prior.value.state.payload.noteRevision;await stage(prior.name,prior.value);continue;}
     const old=prior?.value,need=[...new Set([...(old?.row.metaOid===r.metaOid?[]:[r.metaOid]),...(old?.row.stateOid===r.stateOid?[]:[r.stateOid])])],objects=need.length?await this.client.objects(need,window.windowId):new Map();
     const meta=old?.row.metaOid===r.metaOid?old.meta:e.open(objects.get(r.metaOid),r.metaOid,this.client.scope,this.idKey,this.contentKeys).value,state=old?.row.stateOid===r.stateOid?old.state:e.open(objects.get(r.stateOid),r.stateOid,this.client.scope,this.idKey,this.contentKeys).value;
     if(meta.entityKey!==r.entityKey||state.entityKey!==r.entityKey||p.entity(this.idKey,this.client.scope.repoId,meta.kind,meta.logicalId)!==r.entityKey)p.fail('invalid_schema');
     const closed=old?.row.stateOid===r.stateOid?{state:old.reassembledState||state,segments:old.segments||[],refs:p.base64url(old.stateRefs)}:await require('./note-closure').read(this,state,r.stateOid,objects.get(r.stateOid),window.windowId,guard);
     const refs=closed.refs;if(state.payload?.segmentedNote)noteRevisions[r.entityKey]=state.payload.noteRevision;
     // Existing business schemas may omit deleted. Its effective value is false;
     // preserve the original payload instead of adding a business field.
     const wire=require('./wire'),business=wire.join(meta,closed.state,{reassembled:!!state.payload.segmentedNote});if(wire.logicalId(meta.kind,business)!==meta.logicalId||(business.deleted===true)!==r.deleted)p.fail('invalid_schema');
     await stage('remote-'+p.hash(p.jb(r)),{row:r,meta,state,status:placeholder(r),sealedMeta:old?.row.metaOid===r.metaOid?old.sealedMeta:util.base64UrlEncode(objects.get(r.metaOid)),sealedState:old?.row.stateOid===r.stateOid?old.sealedState:util.base64UrlEncode(objects.get(r.stateOid)),stateRefs:util.base64UrlEncode(refs),...(state.payload.segmentedNote?{reassembledState:closed.state,segments:closed.segments.map(s=>({...s,table:{...s.table,bytes:typeof s.table.bytes==='string'?s.table.bytes:util.base64UrlEncode(s.table.bytes)}}))}:{})});this.metrics.controlObjects+=need.length+(old?.row.stateOid===r.stateOid?0:1);
    }
   }else if(tree.form==='node'){
    p.exact(tree,['version','scope','form','prefix','children']);if(prefix.length>=64||!Array.isArray(tree.children)||!tree.children.length||tree.children.length>16)p.fail('invalid_schema');let prev='';
    for(const child of tree.children){p.exact(child,['digit','oid','count']);if(!/^[a-f0-9]$/.test(child.digit)||child.digit<=prev||p.uint(child.count,1000000)<1)p.fail('invalid_schema');prev=child.digit;p.objectOid(child.oid,'tree');const result=await visit(child.oid,prefix+child.digit);if(result.count!==child.count)p.fail('invalid_schema');count+=result.count;rowBytes+=result.rowBytes;}
    const empty=p.jb({version:2,scope:this.client.scope,form:'leaf',prefix,rows:[]}).length;if(count<=256&&empty+rowBytes+Math.max(0,count-1)<=262144)p.fail('invalid_schema');
   }else p.fail('invalid_schema');if(count>1000000)p.fail('object_too_large');await stage('remote-tree-'+oid.slice(-64),tree);return {count,rowBytes};
  };
  await visit(head.body.treeRoot,'');guard();
  if(!this.injectedKeys){this.client.check();if(p.hash(p.jb(await this.client.approvedDevices()))!==this.approvalFingerprint)p.fail('authentication_required');this.client.check();}
  const latest=await this.store.load();await this.store.commit(latest?.record.version||'0',tx=>{
   const state=tx.state.control||{localChangeRevision:'0',edits:[]},pins=new(require('./choices').HeadPins)(state.headPins||{scope:this.client.scope,accountOid:null,seenOids:[],authors:{}},proofs);
   const observed=pins.observe(head,headers.slice(1),pubs);if(observed.error)p.fail(observed.error);
   if(state.account&&(p.d64(window.account.revision)<p.d64(state.account.revision)||p.d64(window.account.rollbackGeneration)<p.d64(state.account.generation)))p.fail('replay_detected');
   state.headPins=p.clone(pins.state);state.account={oid:head.oid,revision:window.account.revision,generation:window.account.rollbackGeneration};state.rollbackKnown=true;state.rollbackGeneration=window.account.rollbackGeneration;state.lastSeen=window.account.rollbackGeneration;state.lastSeenAccountOid=head.oid;state.lastSeenAccountRevision=window.account.revision;
   if(state.edits?.length&&state.editBase&&p.d64(state.editBase.generation)<p.d64(state.rollbackGeneration))state.editChoice=p.clone(state.account);
   for(const [name,value]of staged)tx.put(name,value);
   for(const name of tx.state.currentRemoteFiles||[])if(!names.includes(name))tx.drop(name);
   tx.state.accountObservation={account:p.clone(state.account),window:p.clone(window)};tx.state.control=state;tx.state.currentRemoteFiles=names;tx.state.currentRemoteNoteRevisions=noteRevisions;tx.state.currentRemote={commitOid:head.oid,treeRoot:head.body.treeRoot,authBinding,windowId:window.windowId,serverRevision:window.serverRevision,status:state.pendingChoice||state.editChoice?'awaiting-user':'metadata-ready'};
   tx.state.longTermHeaders=tx.state.longTermHeaders||{};for(const h of proofs)tx.state.longTermHeaders[h.oid]={body:h.body,signature:h.signature};
   if(!this.injectedKeys){tx.state.authorBindings=p.clone(this.keys);tx.state.authorRevocationRevision=this.revocationRevision;}
  });return {status:(await this.store.load()).manifest.state.currentRemote.status,businessApplied:false,bodyRequests:0};
 }
}
// A recipe OID is not a SignedAvailability receipt. P2 cannot claim cloud-ready
// or queue a body download until the body closure/availability path is enabled.
function placeholder(row){if(row.bodyRevision===null)return 'metadata-ready';return row.promiseId!==null?'source-pending':'availability-pending';}
module.exports={SnapshotReader,row,account,placeholder,features};
