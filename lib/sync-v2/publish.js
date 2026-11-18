// A strong encrypted vault is required. P1's rollbackable projection slots MUST
// NOT allocate signing sequences. There is deliberately no implicit wx fallback.
const p=require('./primitives'),crypto=require('../crypto'),util=require('../util');
// The caller owns the durable atomic CAS primitive. Only ciphertext crosses it.
// No wx port is fabricated: wx success alone does not establish that primitive.
class EncryptedSigningPort{
 constructor(port,key,context){if(key?.length!==32||!port?.read||!port?.compareAndSwap)p.fail('feature_disabled');this.port=port;this.key=new Uint8Array(key);this.context=p.clone(context);}
 async read(){const saved=await this.port.read();if(!saved)return null;p.exact(saved,['version','envelope']);const expected={domain:'wrss.sync.v2/signing-vault',version:2,context:this.context,stateVersion:saved.version};if(p.canonical(saved.envelope.header)!==p.canonical(expected))p.fail('scope_mismatch');const value=p.decrypt(saved.envelope,this.key);if(value.version!==saved.version)p.fail('invalid_schema');return value;}
 compareAndSwap(version,next){const envelope=p.encrypt(next,{domain:'wrss.sync.v2/signing-vault',version:2,context:this.context,stateVersion:next.version},this.key);return this.port.compareAndSwap(version,{version:next.version,envelope});}
}
class SigningVault{
 constructor(port,context){if(!port||typeof port.read!=='function'||typeof port.compareAndSwap!=='function')p.fail('feature_disabled');this.port=port;this.context=p.clone(context);p.scope(context.scope);p.hexBytes(context.deviceId,16);}
 async load(){const v=await this.port.read();if(!v)p.fail('authentication_required');p.exact(v,['version','context','keyId','privateHex','sequence']);p.d64(v.version);p.d64(v.sequence);p.hexBytes(v.keyId,16);p.publicBytes(v.privateHex);if(p.canonical(v.context)!==p.canonical(this.context))p.fail('scope_mismatch');return v;}
 async initialize(){
  let v=await this.port.read();if(v){await this.load();return;}
  let key;for(;;){key=util.hexEncode(crypto.randomBytes(32));try{p.publicBytes(key);break;}catch{}}
  const next={version:'1',context:this.context,keyId:util.hexEncode(crypto.randomBytes(16)),privateHex:key,sequence:'0'};
  if(!await this.port.compareAndSwap(null,next))await this.load();
 }
 async reserve(){for(let attempt=0;attempt<8;attempt++){const old=await this.load(),next={...old,version:p.nextD64(old.version),sequence:p.nextD64(old.sequence)};if(await this.port.compareAndSwap(old.version,next))return next;}p.fail('library_busy');}
 async binding(idKey,authorizedAtMillis,revision){const v=await this.load(),body={version:2,scope:this.context.scope,deviceId:this.context.deviceId,keyId:v.keyId,publicKey:util.base64UrlEncode(p.publicBytes(v.privateHex)),authorizedAtMillis,revocationRevision:revision};p.uint(authorizedAtMillis);p.d64(revision);const bindingProof=util.base64UrlEncode(crypto.hmacSha256(idKey,p.signedMessage('wrss.sync.v2/signing-key-bind',body)));return {body,bindingProof,possessionSignature:p.sign(v.privateHex,p.lp([p.utf8('wrss.sync.v2/signing-key-possession'),p.jb(body),p.utf8(bindingProof)]))};}
 async commit(body){const key=await this.reserve(),b={...p.clone(body),deviceSequence:key.sequence,authorDeviceId:this.context.deviceId};require('./schema').commitBody(b);if(p.canonical(b.scope)!==p.canonical(this.context.scope))p.fail('scope_mismatch');const signed=require('./business').commit(b,key.privateHex);return {oid:signed.oid,body:b,signature:signed.signature};}
 async updates(commit,account,device,requestId,now){
  const key=await this.load();p.hexBytes(requestId,16);p.uint(now);require('./schema').commitBody(commit.body);if(commit.body.authorDeviceId!==this.context.deviceId||p.canonical(commit.body.scope)!==p.canonical(this.context.scope)||!require('./trust').validateSignedCommit(commit,util.hexEncode(p.publicBytes(key.privateHex))))p.fail('signature_invalid');
  for(const ref of [account,device]){p.objectOid(ref.commitOid,'commit',true);p.d64(ref.revision);}
  const op=commit.body.operation,expectedGeneration=op.kind==='rollback'?p.nextD64(account.rollbackGeneration):account.rollbackGeneration;
  if(commit.body.accountParent!==account.commitOid||(commit.body.previousOwnCommit!==device.commitOid&&device.commitOid!==commit.oid)||commit.body.rollbackGeneration!==expectedGeneration||op.kind.startsWith('resolve-')&&op.resolvesGeneration!==account.rollbackGeneration)p.fail('choice_stale');
  const make=(ref,expected)=>{const body={version:2,scope:this.context.scope,ref,expectedOid:expected.commitOid,expectedRevision:expected.revision,newCommitOid:commit.oid,requestId,issuedAtMillis:now,expiresAtMillis:p.uint(now+300000)};return {body,signature:p.sign(key.privateHex,p.signedMessage('wrss.sync.v2/ref-update-sign',body))};};
  return {account:make('refs/account/current',account),device:make('refs/devices/'+this.context.deviceId+'/index',device),relayGrant:null};
 }
}
class Publisher{
 constructor(client,store){this.client=client;this.store=store;}
 async queue(request){this.client.write();const a=request.account.body,d=request.device.body;if(a.requestId!==d.requestId||a.newCommitOid!==d.newCommitOid||a.ref!=='refs/account/current'||d.ref!=='refs/devices/'+this.client.deviceId+'/index'||p.canonical(a.scope)!==p.canonical(this.client.scope)||p.canonical(d.scope)!==p.canonical(a.scope))p.fail('invalid_schema');
  const current=await this.store.load();await this.store.commit(current?.record.version||'0',tx=>{if(tx.state.control?.pendingChoice||tx.state.control?.editChoice)p.fail('choice_pending');const old=tx.state.pendingPublish;if(old&&p.canonical(old.request)!==p.canonical(request))p.fail('idempotency_conflict');tx.state.pendingPublish={request:p.clone(request),phase:'queued'};});
 }
 async flush({guard=()=>{},timeout=()=>30000}={}){
  await guard();
  const current=await this.store.load(),pending=current?.manifest.state.pendingPublish;if(!pending)return {status:'idle'};
  const request=pending.request,id=request.account.body.requestId;this.client.write();
  // Always query on reopening; the publish response may have been lost after CAS.
  const known=await this.client.requestResult(id,{timeout:timeout()});await guard();let response;
  if(known.status==='succeeded')response=known.response;
  else if(known.status==='unknown'&&known.response===null)response=await this.client.publish(request,{timeout:timeout()});
  else p.fail('invalid_schema');
  await guard();if(response.account?.commitOid!==request.account.body.newCommitOid||response.device?.commitOid!==request.device.body.newCommitOid)p.fail('invalid_schema');p.d64(response.account.revision);p.d64(response.account.rollbackGeneration);p.d64(response.device.revision);p.d64(response.serverRevision);
  const latest=await this.store.load();await this.store.commit(latest.record.version,tx=>{if(!tx.state.pendingPublish||p.canonical(tx.state.pendingPublish)!==p.canonical(pending))p.fail('choice_stale');tx.state.lastPublished={account:p.clone(response.account),device:p.clone(response.device),serverRevision:response.serverRevision};delete tx.state.pendingPublish;});
  // Publishing is neither business apply nor edit-prefix confirmation.
  return {status:'published',response};
 }
}
module.exports={SigningVault,Publisher,EncryptedSigningPort};
