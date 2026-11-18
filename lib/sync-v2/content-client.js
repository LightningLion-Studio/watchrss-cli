// A separate HTTP client/connection lane. Never acquires a projection/account lock.
const p=require('./primitives'),base=require('./cloud'),schema=require('./content-schema'),policy=require('./content-policy');
class ContentClient extends base.CloudClient {
  constructor(options){super(options);this.contentWrite=options.contentWrite===true;this.guard=options.guard||(()=>p.fail('feature_disabled'));this.signal=options.signal;}
  authorizeMutation(method,path,body){
    if(method==='GET'||['/negotiate','/objects/have-want','/availability/check'].includes(path))return;
    if(path==='/demand'){policy.demand(body,this.scope,this.now(),this.deviceId);return;}
    this.check();if(!this.contentWrite||this.serverCapabilities?.flags?.contentWrite!==true)p.fail('feature_disabled');
    if(path==='/objects/reserve'){
      if(body?.channel!=='content'||!Array.isArray(body.objects)||body.objects.some(x=>! /^(blob|recipe):sha256:[a-f0-9]{64}$/.test(x.oid)))p.fail('feature_disabled');return;
    }
    if(/^\/objects\/(blob|recipe)%3Asha256%3A[a-f0-9]{64}\/(parts\/[0-9]+|complete)$/.test(path))return;
    if(path==='/recipe-refs')return;
    p.fail('feature_disabled');
  }
  async request(method,path,body=null,options={}){
    const fast=['/demand','/negotiate','/capabilities'].includes(path);
    if(!fast)this.guard();
    const result=await super.request(method,path,body,{...options,timeout:fast?(options.timeout||30000):Math.min(options.timeout||30000,this.timeout?.()||30000),signal:this.signal});
    if(!fast)this.guard();return result;
  }
  async have(oids,windowId){
    if(!Array.isArray(oids)||oids.length>512||new Set(oids).size!==oids.length||oids.some((x,i)=>i&&x<=oids[i-1]))p.fail('invalid_schema');
    oids.forEach(x=>p.objectOid(x,'(?:blob|recipe)'));p.hexBytes(windowId,16);
    const v=await this.request('POST','/objects/have-want',{scope:this.scope,windowId,oids});
    p.exact(v,['version','scope','windowId','objects']);if(v.windowId!==windowId||!Array.isArray(v.objects)||v.objects.length!==oids.length)p.fail('invalid_schema');
    v.objects.forEach((x,i)=>{
      p.exact(x,['oid','status','totalBytes','durableOffset','receipt']);if(x.oid!==oids[i])p.fail('invalid_schema');
      if(x.status==='missing'){if(x.totalBytes!==null||x.durableOffset!==0||x.receipt!==null)p.fail('invalid_schema');}
      else {
        p.uint(x.totalBytes,266264);p.uint(x.durableOffset,x.totalBytes);
        if(!x.totalBytes||!['present','partial'].includes(x.status)||x.status==='present'&&x.durableOffset!==x.totalBytes||x.status==='partial'&&x.durableOffset>=x.totalBytes)p.fail('invalid_schema');
        schema.receipt(x.receipt,this.scope,this.serviceKey.publicHex,this.now(),x.oid,x.totalBytes,x.durableOffset);
      }
    });return v.objects;
  }
  async reserve(oid,totalBytes,requestId){
    p.objectOid(oid,'(?:blob|recipe)');p.uint(totalBytes,266264);p.hexBytes(requestId,16);
    const v=await this.request('POST','/objects/reserve',{scope:this.scope,requestId,channel:'content',objects:[{oid,totalBytes}],leaseMillis:600000});
    p.exact(v,['version','scope','reservationId','expiresAtMillis','objects','reservedBytes']);p.hexBytes(v.reservationId,16);p.uint(v.expiresAtMillis);p.uint(v.reservedBytes);
    if(!Array.isArray(v.objects)||v.objects.length!==1)p.fail('invalid_schema');
    const row=v.objects[0];p.exact(row,['oid','totalBytes','durableOffset']);p.uint(row.durableOffset,totalBytes);
    if(row.oid!==oid||row.totalBytes!==totalBytes||row.durableOffset!==totalBytes&&row.durableOffset%65536)p.fail('invalid_schema');if(v.expiresAtMillis<=this.now())throw base.failure('reservation_expired',true);return v;
  }
  async part(oid,reservationId,offset,bytes,total,requestId,timeout){
    if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>65536||offset%65536||offset+bytes.length>total||bytes.length!==65536&&offset+bytes.length!==total)p.fail('invalid_schema');
    const v=await this.request('PUT','/objects/'+encodeURIComponent(oid)+'/parts/'+offset,bytes,{raw:true,headers:base.rawHeaders(this.scope,reservationId,requestId,bytes),timeout});
    p.exact(v,['version','scope','oid','durableOffset','receipt']);
    if(v.oid!==oid||p.uint(v.durableOffset,total)<offset+bytes.length||v.durableOffset!==total&&v.durableOffset%65536)p.fail('invalid_schema');
    schema.receipt(v.receipt,this.scope,this.serviceKey.publicHex,this.now(),oid,total,v.durableOffset);return v;
  }
  async complete(oid,reservationId,totalBytes,requestId){
    const v=await this.request('POST','/objects/'+encodeURIComponent(oid)+'/complete',{scope:this.scope,reservationId,totalBytes,requestId});
    p.exact(v,['version','scope','oid','receipt']);if(v.oid!==oid)p.fail('invalid_schema');schema.receipt(v.receipt,this.scope,this.serviceKey.publicHex,this.now(),oid,totalBytes,totalBytes);return v.receipt;
  }
  async range(oid,windowId,start,end,total,timeout){
    p.objectOid(oid,'(?:blob|recipe)');p.hexBytes(windowId,16);p.uint(start);p.uint(end);p.uint(total,266264);
    if(start>end||end>=total||end-start+1>65536)p.fail('invalid_range');
    const v=await this.request('GET','/objects/'+encodeURIComponent(oid),{windowId},{raw:true,headers:{Range:'bytes='+start+'-'+end},timeout});
    const headers={};for(const [k,x]of Object.entries(v.headers||{}))headers[k.toLowerCase()]=String(x);
    const bytes=new Uint8Array(v.data);
    if(v.status!==206||headers.etag!==oid||headers['content-range']!=='bytes '+start+'-'+end+'/'+total||headers['content-length']!==String(bytes.length)||bytes.length!==end-start+1)p.fail('invalid_range');return bytes;
  }
  async availability(binding,blobOids){
    const v=await this.request('POST','/availability/check',{scope:this.scope,...binding});p.exact(v,['version','scope','availability','leaseId','expiresAtMillis']);
    const a=v.availability;p.exact(a,['scope','entityKey','bodyRevision','recipeOid','status','receipt']);
    if(p.canonical(a.scope)!==p.canonical(this.scope))p.fail('scope_mismatch');
    const b=schema.availability(a.receipt,this.scope,this.serviceKey.publicHex,this.now(),binding,blobOids);
    for(const k of ['entityKey','bodyRevision','recipeOid','status'])if(a[k]!==b[k])p.fail('invalid_schema');return a;
  }
  async demands(approved){
    if(!Array.isArray(approved)||approved.length>64)p.fail('authentication_required');approved.forEach(x=>p.hexBytes(x,16));
    const v=await this.request('GET','/demand');p.exact(v,['version','scope','serverNowMillis','demands']);p.uint(v.serverNowMillis);
    if(!Array.isArray(v.demands)||v.demands.length>32)p.fail('invalid_schema');let prior=null;const seen=new Set();
    for(const d of v.demands){
      p.exact(d,['demandId','entityKey','bodyRevision','requesterDeviceId','demandAtMillis','expiresAtMillis']);p.hexBytes(d.entityKey,32);
      for(const k of ['demandId','bodyRevision','requesterDeviceId'])p.hexBytes(d[k],16);p.uint(d.demandAtMillis);p.uint(d.expiresAtMillis);
      const key=d.entityKey+'/'+d.bodyRevision;
      if(d.expiresAtMillis<=v.serverNowMillis||seen.has(key)||prior&&(d.demandAtMillis>prior.demandAtMillis||d.demandAtMillis===prior.demandAtMillis&&(d.entityKey<prior.entityKey||d.entityKey===prior.entityKey&&d.bodyRevision<=prior.bodyRevision)))p.fail('invalid_schema');seen.add(key);prior=d;
    }
    return {serverNowMillis:v.serverNowMillis,demands:v.demands.filter(d=>approved.includes(d.requesterDeviceId))};
  }
  async demand(value){policy.demand(value,this.scope,this.now(),this.deviceId);const v=await this.request('POST','/demand',value);p.exact(v,['version','scope','accepted','demandId','expiresAtMillis']);if(v.accepted!==true||v.demandId!==value.demandId||v.expiresAtMillis!==value.expiresAtMillis)p.fail('invalid_schema');if(this.afterDemand)await this.afterDemand();return v;}
}
function open(options={}){if(options.enabled!==true||options.cloudEnabled!==true||options.contentEnabled!==true)return {enabled:false};return {enabled:true,client:new ContentClient(options)};}
module.exports={ContentClient,open};
