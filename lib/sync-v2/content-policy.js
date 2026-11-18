const p=require('./primitives');
function transport(s={}) {
  const charging=s.charging===true,wifi=s.wifi===true,bluetooth=s.bluetooth===true;
  const largeEligible=charging||wifi||bluetooth;
  return {largeEligible,cloudAllowed:largeEligible&&s.internet===true&&s.cellular!==null&&s.cellular!==undefined&&!(s.cellular===true&&charging&&!wifi&&!bluetooth&&s.allowChargingCellular===false),localAllowed:largeEligible&&s.localRoute===true};
}
// The mini has no authenticated WatchRSS Bluetooth session or local v2 route.
const miniTransport=s=>transport({...s,bluetooth:false,localRoute:false});
function priority(items,now) {
  const recent=items.filter(x=>!x.deleted&&x.importedFile===true&&!x.parentEntityKey).sort(order).slice(0,2).map(x=>x.entityKey);
  const byKey=new Map(items.map(x=>[x.entityKey,x]));
  return items.filter(x=>!x.deleted&&!x.complete).map(item=>{
    const parent=byKey.get(item.parentEntityKey)||item;
    const demand=item.demand?.expiresAtMillis>now?item.demand:parent.demand?.expiresAtMillis>now?parent.demand:null;
    const memo=['note','memo'].includes(item.kind)||['note','memo'].includes(item.parentKind)||['note','memo'].includes(parent.kind);
    return {...item,addedAtMillis:parent.addedAtMillis,rank:demand?0:memo?1:recent.includes(parent.entityKey)?2:['article','rss'].includes(item.kind)?3:4,demandAtMillis:demand?.demandAtMillis||0};
  }).sort((a,b)=>a.rank-b.rank||(a.rank===0?b.demandAtMillis-a.demandAtMillis||(a.entityKey<b.entityKey?-1:a.entityKey>b.entityKey?1:0)||(a.index||0)-(b.index||0):order(a,b)));
}
function order(a,b){return b.addedAtMillis-a.addedAtMillis||(a.entityKey<b.entityKey?-1:a.entityKey>b.entityKey?1:0)||(a.index||0)-(b.index||0);}
function choose(queue,state={demanded:0,ordinary:1}) {
  const zero=queue.filter(x=>x.rank===0),ordinary=queue.filter(x=>x.rank>0);
  if(zero.length&&(state.demanded<8||!ordinary.length)) return zero[0];
  if(zero.length) for(let i=0;i<4;i++){const rank=(state.ordinary-1+i)%4+1,found=ordinary.find(x=>x.rank===rank);if(found)return found;}
  return ordinary[0]||null;
}
function completed(state,item) {
  return item.rank===0?{...state,demanded:Math.min(8,state.demanded+1)}:{demanded:0,ordinary:item.rank%4+1};
}
function demand(d,scope,now,deviceId) {
  p.exact(d,['scope','entityKey','bodyRevision','requesterDeviceId','demandId','demandAtMillis','expiresAtMillis']); p.scope(d.scope);
  for(const k of ['entityKey'])p.hexBytes(d[k],32);for(const k of ['bodyRevision','requesterDeviceId','demandId'])p.hexBytes(d[k],16);
  p.uint(d.demandAtMillis);p.uint(d.expiresAtMillis);
  if(p.canonical(d.scope)!==p.canonical(scope)||deviceId&&d.requesterDeviceId!==deviceId)p.fail('scope_mismatch');
  if(Math.abs(d.demandAtMillis-now)>30000||d.expiresAtMillis<=now||d.expiresAtMillis>now+600000)p.fail('invalid_schema');return d;
}
class Window {
  constructor({now=Date.now,signals=()=>({}),foreground=()=>false}={}){this.now=now;this.signals=signals;this.foreground=foreground;this.started=now();this.bytes=0;}
  reason(bytes=0){if(!this.foreground())return 'hidden';if(this.now()-this.started>=55000||this.bytes+bytes>8388608)return 'budget';if(!miniTransport(this.signals()).cloudAllowed)return 'conditions';return null;}
  check(bytes=0){const reason=this.reason(bytes);if(reason)throw Object.assign(Error(reason),{code:'content_paused',reason});}
  remaining(){return Math.max(1,55000-(this.now()-this.started));}
}
module.exports={transport,miniTransport,priority,choose,completed,demand,Window};
