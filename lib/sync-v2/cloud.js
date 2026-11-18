// P2 isolated HTTP transport. No application startup wiring or production gate.
const p=require('./primitives'),util=require('../util'),wire=require('./envelope');
const PREFIX='/functions/v1/sync/v2';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function accountId(userId){if(typeof userId!=='string'||!UUID.test(userId))p.fail('authentication_required');return userId.toLowerCase().replace(/-/g,'');}
function legacyIdentity(session){
 if(!session||session.approved!==true||session.revoked===true||typeof session.legacyDeviceId!=='string'||!session.legacyDeviceId||session.legacyDeviceId.length>128||!UUID.test(session.libraryEpoch)||!UUID.test(session.contentGeneration))p.fail('authentication_required');
 return {accountId:accountId(session.userId),legacyDeviceId:session.legacyDeviceId,libraryEpoch:session.libraryEpoch,contentGeneration:session.contentGeneration};
}
function rawHeaders(scope,reservationId,requestId,bytes){p.scope(scope);p.hexBytes(reservationId,16);p.hexBytes(requestId,16);return {
 'x-watchrss-sync-repo-id':scope.repoId,
 'x-watchrss-sync-library-epoch':scope.libraryEpoch,
 'x-watchrss-sync-content-generation':scope.contentGeneration,
 'x-watchrss-sync-reservation-id':reservationId,
 'x-watchrss-sync-request-id':requestId,
 'x-watchrss-sync-part-sha256':p.hash(bytes)
};}
function failure(code,retryable=false,retryAfterMillis=null,details={}){return Object.assign(Error(code),{code,retryable,retryAfterMillis,details});}
function responseError(value){
 p.exact(value,['error']);const e=value.error;p.exact(e,['code','retryable','retryAfterMillis','details']);
 if(typeof e.code!=='string'||!/^[a-z][a-z0-9_]{0,63}$/.test(e.code)||typeof e.retryable!=='boolean'||!e.details||Object.getPrototypeOf(e.details)!==Object.prototype)p.fail('invalid_schema');
 if(['rate_limited','feature_disabled','temporarily_unavailable','cloud_account_busy','library_busy'].includes(e.code)){if(p.uint(e.retryAfterMillis,60000)<1)p.fail('invalid_schema');}else if(e.retryAfterMillis!==null)p.fail('invalid_schema');
 const fields={ref_conflict:['currentOid','currentRevision'],offset_conflict:['durableOffset'],closure_incomplete:['missing'],upgrade_required:['requiredFeatures'],unsupported_feature:['requiredFeatures'],rollback_conflict:['currentGeneration','currentAccountOid','currentRevision'],history_expired:['checkpoint'],merge_unavailable:['reason']}[e.code]||[];p.exact(e.details,fields);
 return failure(e.code,e.retryable,e.retryAfterMillis,p.clone(e.details));
}
function query(value){return Object.entries(value).filter(([,v])=>v!==null&&v!==undefined).map(([k,v])=>encodeURIComponent(k)+'='+encodeURIComponent(v)).join('&');}
class CloudClient{
 constructor(options){
  p.scope(options.scope);this.scope=p.clone(options.scope);p.hexBytes(options.deviceId,16);this.deviceId=options.deviceId;
  // Test endpoint is an explicit separate value, never the legacy backend setting.
  if(options.isolatedBackend!==true||typeof options.isolatedOrigin!=='string'||!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/.test(options.isolatedOrigin))p.fail('feature_disabled');
  this.uploadStore=options.uploadStore;this.origin=options.isolatedOrigin;this.transport=options.transport;this.session=options.session;this.binding=legacyIdentity(this.session());this.flags={indexWrite:options.indexWrite===true,historyRestore:options.historyRestore===true,noteSegments:options.noteSegments===true};this.now=options.now||Date.now;this.metrics={requests:0,networkMillis:0};
  this.pins=new(require('./service-pins').ServicePins)(options.servicePinPort);this.serviceKey=null;this.blocked=false;
  this.approvedDevices=options.approvedDevices||(()=>require('../sync').authenticatedDevices(this.session().userId,this.bootstrap));
  this.ready=this.bindBootstrap(options.bootstrap);
  this.ready.catch(()=>{}); // The first operation reports bootstrap/persistence failure.
 }
 check(){if(this.blocked)throw require('./service-pins').changed();const current=legacyIdentity(this.session());if(p.canonical(current)!==p.canonical(this.binding))p.fail('scope_mismatch');}
 async bindBootstrap(bootstrap){try{this.check();const key=await this.pins.accept(this.binding.accountId,this.origin,bootstrap,()=>this.check());this.check();this.serviceKey=key;this.bootstrap=p.clone(bootstrap);return key;}catch(e){if(e.code==='service_key_changed')this.blocked=true;throw e;}}
 async request(method,path,body=null,{raw=false,headers={},timeout=30000,signal=null}={}){
  require('../cli-policy').assertRequest({method,path:PREFIX+path});
  await this.ready;this.check();
  if(path!=='/capabilities'&&!this.capabilityChecked){if(!this.capabilityReady)this.capabilityReady=this.capabilities();await this.capabilityReady;this.check();}
  this.authorizeMutation(method,path,body);
  this.check();const identity=this.binding;
  const q=method==='GET'?{...this.scope,...(body||{})}:null;
  const url=this.origin+PREFIX+path+(q?'?'+query(q):'');
  let data=method==='GET'?null:raw?body:p.canonical(body);
  if(!raw&&data!==null&&p.utf8(data).length>1048576)p.fail('object_too_large');
  const start=this.now();let result;this.metrics.requests++;
  try{result=await this.transport({method,url,data,headers:{'content-type':raw?'application/octet-stream':'application/json','x-watchrss-cloud-device-id':identity.legacyDeviceId,'x-watchrss-library-epoch':identity.libraryEpoch,'x-watchrss-content-generation':identity.contentGeneration,...headers},timeout,signal});}
  catch(e){this.check();if(['cloud_account_busy','library_busy'].includes(e.code))throw failure(e.code,true);throw failure('transport_error',true);}
  finally{this.metrics.networkMillis+=Math.max(0,this.now()-start);}
  this.check();if(result.status===404&&path==='/capabilities')throw failure('upgrade_required');
  if(result.status<200||result.status>=300){const error=responseError(wire.parse(result.data));throw error;}
  if(raw&&method==='GET')return result;
  const value=wire.parse(result.data);if(value.version!==2||p.canonical(value.scope)!==p.canonical(this.scope))p.fail('scope_mismatch');return value;
 }
 authorizeMutation(method,path,body){
  const reads=['/negotiate','/trees/diff','/objects/have-want','/objects/batch-get'];
  if(method!=='GET'&&!reads.includes(path)){
   this.write();
   const historyActions=['/history/prepare','/choices/cloud','/acks/applied','/staging/lease'];
   if(historyActions.includes(path)){if(!this.flags.historyRestore||this.serverCapabilities?.flags?.historyRestore!==true)p.fail('feature_disabled');}
   else if(!['/devices/signing-key','/repo/init','/objects/reserve','/state-refs','/refs/cas','/account/publish'].includes(path)&&!/^\/objects\/[^/]+\/(complete|parts\/[0-9]+)$/.test(path))p.fail('feature_disabled');
   if(path==='/objects/reserve'&&(body?.channel!=='control'||body.objects?.some(o=>!/^(meta|state|tree|commit):sha256:[a-f0-9]{64}$/.test(o.oid))))p.fail('feature_disabled');
   if(path.startsWith('/objects/')&&path!=='/objects/reserve'&&!/^(meta|state|tree|commit):sha256:[a-f0-9]{64}$/.test(decodeURIComponent(path.split('/')[2])))p.fail('feature_disabled');
   if(path==='/state-refs'){const ids=body?.body?.segmentOids;if(!Array.isArray(ids))p.fail('feature_disabled');if(ids.length&&!this.noteSegmentsWrite())p.fail('feature_disabled');if(ids.length>2048||new Set(ids).size!==ids.length)p.fail('invalid_schema');for(const oid of ids)p.objectOid(oid,'state');}
  }
 }
 async capabilities(){const v=await this.request('GET','/capabilities');p.exact(v,['version','scope','minVersion','maxVersion','features','maxPartBytes','historyDays','flags','receiptKeyId','receiptSigningPublicKey']);if(v.minVersion!==2||v.maxVersion!==2||v.maxPartBytes!==65536||v.historyDays!==7)p.fail('upgrade_required');if(v.receiptKeyId!==this.serviceKey.value.receiptKeyId||v.receiptSigningPublicKey!==this.serviceKey.value.receiptSigningPublicKey){this.blocked=true;throw require('./service-pins').changed();}this.serverCapabilities=p.clone(v);this.capabilityChecked=true;return v;}
 async negotiate(knownRefs=[],features=[],options={}){const v=await this.request('POST','/negotiate',{scope:this.scope,knownRefs,features},options);p.exact(v,['version','scope','windowId','expiresAtMillis','serverRevision','refs','account','historyFloorRevision','checkpointOid','pageToken']);p.hexBytes(v.windowId,16);p.uint(v.expiresAtMillis);p.d64(v.serverRevision);p.d64(v.historyFloorRevision);require('./snapshot').account(v.account);p.objectOid(v.checkpointOid,'commit',true);if(v.pageToken!==null)p.text(v.pageToken,2048);if(!Array.isArray(v.refs)||v.refs.length>64)p.fail('invalid_schema');let previous='';for(const r of v.refs){p.exact(r,['deviceId','commitOid','refRevision']);p.hexBytes(r.deviceId,16);p.objectOid(r.commitOid,'commit',true);p.d64(r.refRevision);if(r.deviceId<=previous)p.fail('invalid_schema');previous=r.deviceId;}return v;}
 events(after,waitMillis=25000){p.d64(after);p.uint(waitMillis,25000);return this.request('GET','/events',{after,waitMillis},{timeout:Math.max(30000,waitMillis+5000)});}
 async signingKeys(windowId,idKey,previous={}){
  p.hexBytes(windowId,16);if(idKey?.length!==32)p.fail('authentication_required');await this.ready;this.check();
  const approved=await this.approvedDevices();this.check();
  if(!approved||!Array.isArray(approved.accepted))p.fail('authentication_required');
  const members={};for(const member of approved.accepted){p.text(member.deviceId,128);if(!member.deviceId||member.revokedAt)p.fail('authentication_required');Object.defineProperty(members,member.deviceId,{value:{approved:true,revoked:false},enumerable:true});}
  const value=await this.request('GET','/devices/signing-keys',{windowId});p.exact(value,['version','scope','bindings','revocationRevision']);p.d64(value.revocationRevision);
  if(!Array.isArray(value.bindings)||value.bindings.length>64)p.fail('invalid_schema');
  const current=await this.approvedDevices();this.check();if(p.canonical(approved)!==p.canonical(current))p.fail('authentication_required');
  const keys={};let last='';for(const binding of value.bindings){const key=require('./control').signingBinding(binding,idKey,this.scope,members,value.revocationRevision,this.serviceKey.publicHex,previous[binding.body?.deviceId]);const order=key.deviceId+'/'+key.keyId;if(order<=last||p.own(keys,key.deviceId))p.fail('invalid_schema');last=order;Object.defineProperty(keys,key.deviceId,{value:key,enumerable:true});}
  return {keys,revocationRevision:value.revocationRevision,approvalFingerprint:p.hash(p.jb(approved))};
 }
 async rawGet(oid,windowId){
  p.objectOid(oid,oid.split(':')[0]);p.hexBytes(windowId,16);const r=await this.request('GET','/objects/'+encodeURIComponent(oid),{windowId},{raw:true});
  const bytes=typeof r.data==='string'?p.utf8(r.data):new Uint8Array(r.data);const h={};for(const [k,v]of Object.entries(r.headers||{}))h[k.toLowerCase()]=v;
  if(r.status!==200||h.etag!==oid||Number(h['content-length'])!==bytes.length)p.fail('invalid_encoding');return bytes;
 }
 async objects(oids,windowId){
  if(!Array.isArray(oids)||oids.length>512||new Set(oids).size!==oids.length)p.fail('invalid_schema');
  const result=await this.request('POST','/objects/batch-get',{scope:this.scope,windowId,oids}),out=new Map();p.exact(result,['version','scope','objects','nextOids']);
  if(!Array.isArray(result.objects)||!Array.isArray(result.nextOids))p.fail('invalid_schema');
  for(const row of result.objects){p.exact(row,['oid','bytes']);if(!oids.includes(row.oid)||out.has(row.oid))p.fail('invalid_schema');out.set(row.oid,p.base64url(row.bytes));}
  for(const oid of result.nextOids){if(!oids.includes(oid)||out.has(oid))p.fail('invalid_schema');out.set(oid,await this.rawGet(oid,windowId));}
  if(out.size!==oids.length)p.fail('closure_incomplete');return out;
 }
 noteSegmentsWrite(){return this.flags.noteSegments===true&&Array.isArray(this.serverCapabilities?.features)&&this.serverCapabilities.features.includes('note-segments.v1');}
 write(){if(!this.flags.indexWrite)p.fail('feature_disabled');this.check();}
 register(binding){this.write();if(binding.body.deviceId!==this.deviceId||p.canonical(binding.body.scope)!==p.canonical(this.scope))p.fail('scope_mismatch');return this.request('POST','/devices/signing-key',binding);}
 repoInit(){require('../cli-policy').rejectKeyWrite();}

 async upload(oid,bytes,requestId,options={}){return require('./control-upload').upload(this,oid,bytes,requestId,options);}
 stage(device){this.write();require('./control').refUpdate(device,this.scope,'refs/devices/'+this.deviceId+'/index');return this.request('POST','/refs/cas',{...device,relayGrant:null});}
 publish(request,options={}){this.write();p.exact(request,['account','device','relayGrant']);if(request.relayGrant!==null)p.fail('feature_disabled');require('./control').refUpdate(request.account,this.scope,'refs/account/current');require('./control').refUpdate(request.device,this.scope,'refs/devices/'+this.deviceId+'/index');if(request.account.body.requestId!==request.device.body.requestId||request.account.body.newCommitOid!==request.device.body.newCommitOid)p.fail('invalid_schema');return this.request('POST','/account/publish',request,options);}
 async history(pageToken=null){if(pageToken!==null)p.text(pageToken,2048);const v=await this.request('GET','/history',{pageToken});p.exact(v,['version','scope','items','pageToken']);if(!Array.isArray(v.items)||v.items.length>100)p.fail('invalid_schema');if(v.pageToken!==null)p.text(v.pageToken,2048);let last=null;for(const row of v.items){p.exact(row,['commitOid','retiredAtMillis','expiresAtMillis','authorDeviceId']);p.objectOid(row.commitOid,'commit');p.uint(row.retiredAtMillis);p.uint(row.expiresAtMillis);p.hexBytes(row.authorDeviceId,16);if(row.expiresAtMillis!==row.retiredAtMillis+604800000||last&&(row.retiredAtMillis>last.retiredAtMillis||row.retiredAtMillis===last.retiredAtMillis&&row.commitOid<=last.commitOid))p.fail('invalid_schema');last=row;}return v;}
 async prepareHistory(targetCommitOid,expectedAccountRevision,expectedRollbackGeneration,requestId){p.objectOid(targetCommitOid,'commit');p.d64(expectedAccountRevision);p.d64(expectedRollbackGeneration);p.hexBytes(requestId,16);const v=await this.request('POST','/history/prepare',{scope:this.scope,requestId,targetCommitOid,expectedAccountRevision,expectedRollbackGeneration});p.exact(v,['version','scope','targetCommitOid','treeRoot','leaseId','expiresAtMillis']);if(v.targetCommitOid!==targetCommitOid)p.fail('invalid_schema');p.objectOid(v.treeRoot,'tree');p.hexBytes(v.leaseId,16);p.uint(v.expiresAtMillis);return v;}
 chooseCloud(choiceId,capture,requestId){require('./schema').capture(capture);p.hexBytes(choiceId,16);p.hexBytes(requestId,16);return this.request('POST','/choices/cloud',{scope:this.scope,requestId,choiceId,expectedAccountRevision:capture.accountRevision,expectedRollbackGeneration:capture.generation,selectedLocalChangeRevision:capture.localChangeRevision});}
 appliedAck(value){p.exact(value,['requestId','commitOid','deviceId','refRevision','rollbackGeneration']);p.hexBytes(value.requestId,16);p.objectOid(value.commitOid,'commit');p.d64(value.refRevision);p.d64(value.rollbackGeneration);if(value.deviceId!==this.deviceId)p.fail('scope_mismatch');return this.request('POST','/acks/applied',{scope:this.scope,...value});}
 requestResult(requestId,options={}){p.hexBytes(requestId,16);return this.request('GET','/requests/'+requestId,null,options);}
}
function open(options={}){if(options.enabled!==true||options.cloudEnabled!==true)return {enabled:false};return {enabled:true,client:new CloudClient(options)};}
module.exports={open,CloudClient,accountId,legacyIdentity,rawHeaders,failure,responseError};
