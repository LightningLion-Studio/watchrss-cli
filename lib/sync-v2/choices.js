// Local v2-rc6 adapter, ported against the frozen shared contracts.
const p = require("./primitives"),
  s = require("./schema"),
  c = require("./trust");
const crypto = require("../crypto"),
  util = require("../util");
// Auxiliary headers authenticate control edges only. They never become accepted
// account heads or author watermarks unless they occur on the account path.
class HeadPins {
  constructor(saved={accountOid:null,seenOids:[],authors:{}},headers=[]){this.state=p.clone(saved);this.headers=p.clone(headers);}
  observe(candidate,chain,keys){
    const reject=error=>({error}),byOid=new Map(),trusted=new Set(this.state.seenOids||[]);
    if(this.state.accountOid)trusted.add(this.state.accountOid);
    for(const v of [candidate,...chain,...this.headers,...(this.state.accountHead?[this.state.accountHead]:[])]){
      try{s.commitBody(v.body);}catch{return reject('invalid_schema');}
      if(this.state.scope&&p.canonical(v.body.scope)!==p.canonical(this.state.scope))return reject('scope_mismatch');
      if(p.canonical(v.body.scope)!==p.canonical(candidate.body.scope))return reject('scope_mismatch');
      if(!c.validateSignedCommit(v,keys[v.body.authorDeviceId]))return reject('signature_invalid');
      byOid.set(v.oid,v);
    }
    if(candidate.oid!==this.state.accountOid&&trusted.has(candidate.oid))return reject('replay_detected');
    const path=[],visited=new Set();let at=candidate;
    while(at.oid!==this.state.accountOid){
      if(visited.has(at.oid))return reject('invalid_schema');visited.add(at.oid);path.push(at);
      if(at.body.accountParent===this.state.accountOid)break;
      at=byOid.get(at.body.accountParent);if(!at)return reject('ref_continuity_unavailable');
    }
    const onAccountLine=(target,parent)=>{
      const seen=new Set();let oid=parent;
      while(oid!==null){if(oid===target)return true;if(trusted.has(oid))return trusted.has(target);if(seen.has(oid))return false;seen.add(oid);const h=byOid.get(oid);if(!h)return false;oid=h.body.accountParent;}return false;
    };
    const checked=new Set();
    const transition=head=>{
      const pending=[],seen=new Set();let h=head;
      while(h&&!trusted.has(h.oid)&&!checked.has(h.oid)){
        if(seen.has(h.oid))return 'invalid_schema';seen.add(h.oid);pending.push(h);
        if(h.body.accountParent===null)break;
        h=byOid.get(h.body.accountParent);if(!h)return 'ref_continuity_unavailable';
      }
      for(const v of pending.reverse()){
        const b=v.body,op=b.operation;
        if(b.accountParent===null){if(b.rollbackGeneration!=='0'||op.kind!=='normal')return 'replay_detected';}
        else{
          const parent=byOid.get(b.accountParent);if(!parent)return 'ref_continuity_unavailable';
          const previous=p.d64(parent.body.rollbackGeneration),current=p.d64(b.rollbackGeneration);
          if(op.kind==='rollback'){
            if(previous===18446744073709551615n||current!==previous+1n)return 'replay_detected';
            const target=byOid.get(op.rollbackTarget);if(!target)return 'object_missing';
            if(!onAccountLine(target.oid,b.accountParent)||target.body.treeRoot!==b.treeRoot||(target.oid!==b.previousOwnCommit&&!b.mergedParents.includes(target.oid)))return 'replay_detected';
          }else if(current!==previous||(op.kind!=='normal'&&op.resolvesGeneration!==parent.body.rollbackGeneration))return 'replay_detected';
        }
        checked.add(v.oid);
      }
      return null;
    };
    const next=p.clone(this.state);
    for(const v of path.slice().reverse()){
      const known=next.authors[v.body.authorDeviceId];
      if(known&&p.d64(v.body.deviceSequence)<=p.d64(known.sequence))return reject('replay_detected');
      let h=v,reached=!known;const ownSeen=new Set();
      for(;;){
        if(ownSeen.has(h.oid))return reject('invalid_schema');ownSeen.add(h.oid);
        const error=transition(h);if(error)return reject(error);
        const previous=h.body.previousOwnCommit;
        if(previous===null)break;
        if(known&&previous===known.oid){if(p.d64(known.sequence)>=p.d64(h.body.deviceSequence))return reject('replay_detected');reached=true;break;}
        const predecessor=byOid.get(previous);if(!predecessor)return reject('object_missing');
        if(predecessor.body.authorDeviceId!==v.body.authorDeviceId||p.d64(predecessor.body.deviceSequence)>=p.d64(h.body.deviceSequence))return reject('replay_detected');
        h=predecessor;
      }
      if(!reached)return reject('replay_detected');
      next.authors[v.body.authorDeviceId]={sequence:v.body.deviceSequence,oid:v.oid};
    }
    next.scope=p.clone(candidate.body.scope);next.accountOid=candidate.oid;
    next.accountHead={oid:candidate.oid,body:p.clone(candidate.body),signature:candidate.signature};
    next.validationVersion=1;
    next.seenOids=[...new Set([...(next.seenOids||[]),...path.map(v=>v.oid)])];
    this.state=next;return {accepted:true};
  }
}
function encryptRecovery(edits, header, keyHex, nonceHex, copyId = util.hexEncode(crypto.randomBytes(16))) {
  s.exact(header, ["createdAtMillis", "expiresAtMillis", "localChangeRevision", "accountOid"]);
  s.uint(header.createdAtMillis);
  s.uint(header.expiresAtMillis);
  s.d64(header.localChangeRevision);
  s.objectOid(header.accountOid, "commit");
  if (header.expiresAtMillis !== header.createdAtMillis + 6048e5) p.fail("invalid_schema");
  s.hexBytes(copyId, 16);
  const h = p.mergeData({}, header, {
    domain: "wrss.sync.v2/local-recovery",
    version: 2,
    copyId
  });
  return p.mergeData({
    copyId
  }, p.encrypt(edits, h, s.hexBytes(keyHex, 32), nonceHex ? s.hexBytes(nonceHex, 12) : crypto.randomBytes(12)));
}
function decryptRecovery(copy, keyHex, now) {
  s.exact(copy, ["copyId", "header", "nonce", "ciphertext"]);
  s.hexBytes(copy.copyId, 16);
  s.exact(copy.header, ["domain", "version", "createdAtMillis", "expiresAtMillis", "localChangeRevision", "accountOid", "copyId"]);
  if (copy.copyId !== copy.header.copyId || copy.header.domain !== "wrss.sync.v2/local-recovery" || copy.header.version !== 2 || copy.header.expiresAtMillis !== copy.header.createdAtMillis + 6048e5) p.fail("invalid_schema");
  s.uint(now);
  if (now >= copy.header.expiresAtMillis) p.fail("recovery_expired");
  return p.decrypt(copy, s.hexBytes(keyHex, 32));
}
function appendRecovery(state, delta, header, keyHex) {
  state.recovery ?? (state.recovery = []);
  state.recoveryPins ?? (state.recoveryPins = []);
  let copy;
  do {
    copy = encryptRecovery(delta, header, keyHex);
  } while (state.recovery.some(r => r.copyId === copy.copyId) || state.recoveryPins.some(p2 => p2.copyId === copy.copyId));
  state.recovery.push(copy);
  state.recoveryPins.push({
    copyId: copy.copyId,
    bodyRefs: p.clone(delta.bodyRefs),
    expiresAtMillis: header.expiresAtMillis
  });
  return copy.copyId;
}
function purgeRecoveryState(state, now) {
  s.uint(now);
  const copies = /* @__PURE__ */new Map();
  for (const copy of state.recovery ?? []) {
    s.hexBytes(copy.copyId, 16);
    s.uint(copy.header.expiresAtMillis);
    if (copies.has(copy.copyId) || copy.header.copyId !== copy.copyId) throw Error("invalid_schema");
    copies.set(copy.copyId, copy);
  }
  const pinned=new Set();
  for (const pin of state.recoveryPins ?? []) {
    s.exact(pin,['copyId','bodyRefs','expiresAtMillis']);
    s.hexBytes(pin.copyId, 16);
    s.uint(pin.expiresAtMillis);
    const copy = copies.get(pin.copyId);
    if (!copy || pinned.has(pin.copyId) || pin.expiresAtMillis !== copy.header.expiresAtMillis) throw Error("invalid_schema");
    pinned.add(pin.copyId);if(!Array.isArray(pin.bodyRefs)||pin.bodyRefs.some((oid,i)=>! /^(recipe|blob):sha256:[a-f0-9]{64}$/.test(oid)||i>0&&pin.bodyRefs[i-1]>=oid))throw Error('invalid_schema');
  }
  if(pinned.size!==copies.size)throw Error('invalid_schema');
  state.recovery = (state.recovery ?? []).filter(copy => now < copy.header.expiresAtMillis);
  const live = new Set(state.recovery.map(copy => copy.copyId));
  state.recoveryPins = (state.recoveryPins ?? []).filter(pin => live.has(pin.copyId));
}
function recoveryDelta(state, cloud, capturedEntityKeys) {
  const changes = [];
  for (const id of [...new Set(capturedEntityKeys ?? [...Object.keys(state.local), ...Object.keys(cloud)])].sort()) {
    const local=p.own(state.local,id)?state.local[id]:null,remote=p.own(cloud,id)?cloud[id]:null;
    if (p.canonical(local ?? null) === p.canonical(remote ?? null) && p.own(state.local, id) === p.own(cloud, id)) continue;
    changes.push(p.own(state.local, id) ? {
      id,
      kind: "set",
      value: p.clone(local)
    } : {
      id,
      kind: "remove"
    });
  }
  return {
    version: 2,
    changes,
    editBase: p.clone(state.editBase),
    bodyRefs: [...new Set(changes.filter(x => x.kind === "set").flatMap(x => p.own(state.bodyRefsByEntity||{},x.id)?state.bodyRefsByEntity[x.id]:[]))].sort()
  };
}
module.exports = {
  HeadPins,
  encryptRecovery,
  decryptRecovery,
  appendRecovery,
  purgeRecoveryState,
  recoveryDelta
};
