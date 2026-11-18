// Independent foreground control rounds. No account lock spans a network wait.
const p=require('./primitives'),{failure}=require('./cloud'),{account}=require('./snapshot');
function checkpoint(signed,scope,publicHex,now){
 p.exact(signed,['body','signature']);const b=signed.body;p.exact(b,['scope','checkpointId','serverRevision','refs','account','historyFloorRevision','historyFloorMillis','windowId','issuedAtMillis','expiresAtMillis']);
 p.scope(b.scope);p.hexBytes(b.checkpointId,16);p.hexBytes(b.windowId,16);p.d64(b.serverRevision);p.d64(b.historyFloorRevision);p.uint(b.historyFloorMillis);p.uint(b.issuedAtMillis);p.uint(b.expiresAtMillis);account(b.account);
 require('./schema').deviceRefs(b.refs);if(b.expiresAtMillis<=b.issuedAtMillis)p.fail('invalid_schema');
 if(p.canonical(b.scope)!==p.canonical(scope)||b.expiresAtMillis<=now||b.expiresAtMillis-b.issuedAtMillis>300000||b.issuedAtMillis>now+30000||!p.checkSignature(publicHex,p.signedMessage('wrss.sync.v2/checkpoint-sign',b),signed.signature))p.fail('signature_invalid');return b;
}
class Coordinator{
 constructor({client,reader,store,openSession=async()=>{},servicePublicHex,foreground=()=>true,now=Date.now}){Object.assign(this,{client,reader,store,openSession,servicePublicHex,foreground,now});this.rounds=[];}
 async run(){const start=this.now(),counts={open:0,negotiate:0,read:0,publish:0,body:0},round={counts,status:'running',networkMillis:0,localMillis:0};this.rounds.push(round);const networkBefore=this.client.metrics.networkMillis;
  try{
   counts.open++;await this.openSession();this.client.check();if(!this.foreground()||this.now()-start>=290000)throw failure('budget_paused',true);
   counts.negotiate++;const window=await this.client.negotiate();if(!this.foreground()||this.now()-start>=290000)throw failure('budget_paused',true);
   counts.read++;const result=await this.reader.read(window);round.status=result.status;return result;
  }catch(error){round.status=error.code||error.message;if(['cloud_account_busy','library_busy'].includes(round.status))return {status:'busy',code:round.status,retryable:true,...(error.retryAfterMillis==null?{}:{retryAfterMillis:error.retryAfterMillis})};if(round.status==='budget_paused')return {status:'paused',code:round.status,retryable:true};throw error;
  }finally{round.networkMillis=Math.max(0,this.client.metrics.networkMillis-networkBefore);round.localMillis=Math.max(0,this.now()-start-round.networkMillis);}
 }
 async poll(after){
  try{const response=await this.client.events(after);account(response.account);p.d64(response.cursor);p.d64(response.serverRevision);p.d64(response.historyFloorRevision);if(p.d64(response.cursor)<p.d64(after))p.fail('replay_detected');return response;}
  catch(error){if(error.code!=='history_expired')throw error;checkpoint(error.details.checkpoint,this.client.scope,this.servicePublicHex,this.now());return {status:'rebuild-required',preserveLocal:true,checkpoint:error.details.checkpoint};}
 }
}
module.exports={Coordinator,checkpoint};
