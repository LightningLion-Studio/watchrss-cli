// C10: publish a recipe binding through the independent P2 control lane.
// Rebase one row on an authenticated current tree; never export body bytes here.
const p=require('./primitives'),{Publisher}=require('./publish'),{IndexTree}=require('./tree'),crypto=require('../crypto'),util=require('../util');
const same=(a,b)=>p.canonical(a)===p.canonical(b);
function binding(b){
  p.exact(b,['entityKey','bodyRevision','recipeOid','opaqueContentId','contentBytes']);
  p.hexBytes(b.entityKey,32);p.hexBytes(b.bodyRevision,16);p.hexBytes(b.opaqueContentId,32);p.objectOid(b.recipeOid,'recipe');p.uint(b.contentBytes);
}
class ContentPublisher{
  constructor({client,reader,store,vault}){
    if(!client||reader?.client!==client||reader?.store!==store||!vault||client===reader.contentClient)p.fail('feature_disabled');
    if(!same(client.scope,store.context.scope)||!same(vault.context,{scope:client.scope,deviceId:client.deviceId}))p.fail('scope_mismatch');
    client.uploadStore=client.uploadStore||require('./control-upload').fromProjection(store,client);Object.assign(this,{client,reader,store,vault});this.publisher=new Publisher(client,store);
  }
  async prepare(b,check){
    check();const window=await this.client.negotiate([],[],{timeout:check.timeout?.()||30000});check();await this.reader.read(window,{guard:check});check();
    const current=await this.store.load(),state=current?.manifest.state;
    if(!state?.currentRemote||state.currentRemote.commitOid!==window.account.commitOid||state.control?.pendingChoice||state.control?.editChoice)p.fail('choice_pending');
    const header=state.longTermHeaders?.[window.account.commitOid]||state.control?.headPins?.accountHead;
    if(!header||header.body.treeRoot!==state.currentRemote.treeRoot)p.fail('ref_continuity_unavailable');
    const originals=new Map(),created=new Map(),token=window.account.commitOid.slice(-64);let oid=header.body.treeRoot,row=null;
    for(let depth=0;depth<=64;depth++){
      check();const name='remote-tree-'+oid.slice(-64),body=await this.store.get(current,name)||await this.store.get(current,'remote-tree-'+p.hash(p.jb([token,oid])));
      if(!body||p.oid('tree',p.jb(body))!==oid||!same(body.scope,this.client.scope))p.fail('hash_mismatch');
      originals.set('tree-'+oid.slice(-64),body);
      if(body.form==='leaf'){row=body.rows.find(r=>r.entityKey===b.entityKey);break;}
      const next=body.children.find(c=>c.digit===b.entityKey[body.prefix.length]);if(!next)break;oid=next.oid;
    }
    if(!row||row.deleted||row.bodyRevision!==b.bodyRevision)p.fail('body_revision_changed');
    require('./snapshot').row(row);
    if(row.recipeOid===b.recipeOid&&row.opaqueContentId===b.opaqueContentId&&row.contentBytes===b.contentBytes)return {complete:true,account:window.account};
    const updated={...row,promiseId:null,recipeOid:b.recipeOid,opaqueContentId:b.opaqueContentId,contentBytes:b.contentBytes,rowSequence:p.nextD64(row.rowSequence)};
    require('./snapshot').row(updated);
    const tx={get:async name=>created.get(name)||originals.get(name),put:(name,value)=>created.set(name,value)};
    const root=await new IndexTree(this.store).apply(tx,header.body.treeRoot,[updated]);check();
    const device=window.refs.find(r=>r.deviceId===this.client.deviceId)||{commitOid:null,refRevision:'0'};
    const commit=await this.vault.commit({version:2,scope:this.client.scope,authorDeviceId:this.client.deviceId,deviceSequence:'1',previousOwnCommit:device.commitOid,mergedParents:[],treeRoot:root.oid,requiredFeatures:header.body.requiredFeatures,createdAtMillis:this.client.now(),observedRefs:window.refs,indexComplete:true,accountParent:window.account.commitOid,rollbackGeneration:window.account.rollbackGeneration,operation:{kind:'normal',rollbackTarget:null,resolvesGeneration:null}});
    check();const requestId=util.hexEncode(crypto.randomBytes(16)),request=await this.vault.updates(commit,window.account,{commitOid:device.commitOid,revision:device.refRevision},requestId,this.client.now());
    const objects=[...created.values()].map(body=>({oid:p.oid('tree',p.jb(body)),value:body}));objects.push({oid:commit.oid,value:{body:commit.body,signature:commit.signature}});
    const intent={binding:p.clone(b),request,objects:objects.map(o=>o.oid)};
    const latest=await this.store.load();check();
    await this.store.commit(latest.record.version,local=>{
      if(local.state.contentPublish||local.state.pendingPublish)p.fail('library_busy');
      if(!same(local.state.control?.account,state.control.account)||local.state.control?.localChangeRevision!==state.control.localChangeRevision)p.fail('choice_stale');
      if(local.state.control.pendingChoice||local.state.control.editChoice)p.fail('choice_pending');
      for(const o of objects)local.put('content-'+o.oid.split(':')[0]+'-'+o.oid.slice(-64),o.value);
      local.state.contentPublish=intent;
    });return {intent};
  }
  async discardConflict(intent){
    const current=await this.store.load();await this.store.commit(current.record.version,tx=>{
      if(!same(tx.state.contentPublish,intent))p.fail('choice_stale');
      if(tx.state.pendingPublish&&!same(tx.state.pendingPublish.request,intent.request))p.fail('library_busy');
      delete tx.state.pendingPublish;delete tx.state.contentPublish;
    });
  }
  async publish(b,check=()=>{},verifySource=async()=>{}){
    binding(b);this.client.write();
    for(let attempt=0;attempt<3;attempt++){
      await verifySource();check();let current=await this.store.load(),intent=current?.manifest.state.contentPublish;
      if(intent&&!same(intent.binding,b))p.fail('library_busy');
      if(!intent){if(current?.manifest.state.pendingPublish)p.fail('library_busy');const prepared=await this.prepare(b,check);if(prepared.complete)return {status:'published',account:prepared.account};intent=prepared.intent;}
      try{
        // Stable transfer intent; the helper reconciles its durable journal with
        // exact have before every frame. The signed CAS request stays immutable.
        for(const oid of intent.objects){check();current=await this.store.load();const value=await this.store.get(current,'content-'+oid.split(':')[0]+'-'+oid.slice(-64));if(!value)p.fail('object_missing');await this.client.upload(oid,p.jb(value),p.hash(p.jb([intent.request.account.body.requestId,oid])).slice(0,32),{guard:check,timeout:()=>check.timeout?.()||30000});}
        await verifySource();check();await this.publisher.queue(intent.request);check();const result=await this.publisher.flush({timeout:()=>check.timeout?.()||30000,guard:async()=>{check();await verifySource();const latest=await this.store.load();if(latest?.manifest.state.control?.pendingChoice||latest?.manifest.state.control?.editChoice)p.fail('choice_pending');check();}});check();
        current=await this.store.load();await this.store.commit(current.record.version,tx=>{if(!same(tx.state.contentPublish,intent))p.fail('choice_stale');delete tx.state.contentPublish;});
        return {status:'published',account:result.response.account};
      }catch(error){if(error.code!=='ref_conflict')throw error;await this.discardConflict(intent);if(attempt===2)throw error;}
    }
  }
}
module.exports={ContentPublisher,binding};
