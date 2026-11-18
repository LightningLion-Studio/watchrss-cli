// RC7 text codec. Replayable block sources allow bounded scans without loading
// a large note. Sources are local ports, never an alternative network schema.
const p = require('./primitives'), util = require('../util');
const {sha256} = require('../../vendor/noble-crypto');
const LIMIT = 262144, TEXT = 245760, MAX = 2048;
const names = ['baseMarkdown', 'markdown', 'plainText'];
const metadataKeys = ['contentHash', 'baseContentHash', 'pinned', 'updatedAt', 'modifiedBy', 'deleted', 'deletedAt', 'noteConflicts'];
const feature = 'note-segments.v1';
const root = (entityKey, payload, requiredFeatures = [], noteSegments = []) => ({version:2, entityKey, requiredFeatures, payload, noteSegments});
const segment = (entityKey, revision, index, text) => root(entityKey, {segmentOf:revision, index, text});
function add(a, b) { const n = a + b; if (!Number.isSafeInteger(n)) p.fail('object_too_large'); return n; }
function* stringBlocks(text) {
  if (typeof text !== 'string') p.fail('invalid_schema');
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + 8192, text.length);
    if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
    const block = text.slice(i, end); p.text(block, Number.MAX_SAFE_INTEGER); yield block; i = end;
  }
}
function* blocks(source) {
  if (typeof source === 'string') { yield* stringBlocks(source); return; }
  if (typeof source !== 'function') p.fail('invalid_schema');
  for (const block of source()) yield* stringBlocks(block);
}
function fieldsOf(state, sources) {
  const fields = sources || Object.fromEntries(names.filter(k => p.own(state.payload,k)).map(k => [k,state.payload[k]]));
  if (!fields || Object.getPrototypeOf(fields) !== Object.prototype || Object.keys(fields).some(k => !names.includes(k))) p.fail('invalid_schema');
  return fields;
}
function* tokens(fields) {
  yield '{'; let first = true;
  for (const k of Object.keys(fields).sort()) {
    if (!first) yield ','; first = false; yield JSON.stringify(k) + ':"';
    for (const block of blocks(fields[k])) yield JSON.stringify(block).slice(1,-1);
    yield '"';
  }
  yield '}';
}
// Count canonical JSON without joining large conflict containers. Stop as
// soon as non-text metadata alone cannot fit the ordinary or segmented root.
function canonicalSize(value, limit = LIMIT) {
  let bytes=0;const charge=n=>{bytes=add(bytes,n);if(bytes>limit)p.fail('object_too_large');};
  const visit=v=>{
    if(typeof v==='string'){charge(2);for(const b of blocks(v))charge(p.utf8(JSON.stringify(b)).length-2);return;}
    if(v===null||typeof v==='boolean'||typeof v==='number'){charge(p.utf8(p.canonical(v)).length);return;}
    if(Array.isArray(v)){charge(2);for(let i=0;i<v.length;i++){if(!p.own(v,i))p.fail('invalid_encoding');if(i)charge(1);visit(v[i]);}return;}
    if(!v||Object.getPrototypeOf(v)!==Object.prototype)p.fail('invalid_encoding');
    const keys=Reflect.ownKeys(v);if(keys.some(k=>typeof k!=='string'))p.fail('invalid_encoding');charge(2);
    for(const [i,k]of keys.sort().entries()){const d=Object.getOwnPropertyDescriptor(v,k);if(!p.own(d,'value'))p.fail('invalid_encoding');if(i)charge(1);visit(k);charge(1);visit(d.value);}
  };visit(value);return bytes;
}
function measure(state, sources, maxStreamBytes = Number.MAX_SAFE_INTEGER) {
  p.hexBytes(state.entityKey,32);
  const fields = fieldsOf(state,sources), metadata = {}, empty = {}; let extra = 0;
  for (const [k,v] of Object.entries(state.payload)) if (!names.includes(k)) {
    if (!metadataKeys.includes(k)) p.fail('invalid_schema'); metadata[k] = v;
  }
  for (const [k,v] of Object.entries(fields)) {
    empty[k] = '';
    for (const block of blocks(v)) { extra = add(extra,p.utf8(JSON.stringify(block)).length - 2); if(extra>maxStreamBytes)p.fail('storage_pressure'); }
  }
  const ordinaryFeatures = state.requiredFeatures.filter(f => f !== feature);
  const shortPlainBytes = add(canonicalSize(root(state.entityKey,{...metadata,...empty},ordinaryFeatures)),extra);
  const streamBytes = add(p.jb(empty).length,extra);
  return {fields, metadata, ordinaryFeatures, shortPlainBytes, streamBytes};
}
// Each yielded state is at most LIMIT. The iterator retains one segment only.
function* chunks(fields, entityKey, revision) {
  p.hexBytes(revision,16); let parts = [], raw = 0, quoted = 0, index = 0;
  const flush = () => {
    if (index >= MAX) p.fail('object_too_large');
    const value = segment(entityKey,revision,index++,parts.join(''));
    parts = []; raw = 0; quoted = 0; return value;
  };
  for (let token of tokens(fields)) while (token.length) {
    const overhead = p.jb(segment(entityKey,revision,index,'')).length;
    const size = text => ({raw:p.utf8(text).length, quoted:p.utf8(JSON.stringify(text)).length - 2});
    const n = size(token);
    if (raw+n.raw <= TEXT && overhead+quoted+n.quoted <= LIMIT) { parts.push(token); raw+=n.raw; quoted+=n.quoted; break; }
    let low=0, high=token.length;
    const scalarEnd = n => n && n < token.length && token.charCodeAt(n-1) >= 0xd800 && token.charCodeAt(n-1) <= 0xdbff ? n-1 : n;
    while (low<high) {
      const mid=Math.ceil((low+high)/2), prefix=token.slice(0,scalarEnd(mid)), n=size(prefix);
      if (raw+n.raw<=TEXT && overhead+quoted+n.quoted<=LIMIT) low=mid; else high=mid-1;
    }
    const cut=scalarEnd(low);
    if (cut) { const prefix=token.slice(0,cut), n=size(prefix); parts.push(prefix); raw+=n.raw; quoted+=n.quoted; token=token.slice(cut); }
    if (!parts.length) p.fail('object_too_large'); yield flush();
  }
  if (parts.length) yield flush();
}
function refsBytes(scope, oid, ids) { return p.jb({body:{scope,stateOid:oid,segmentOids:ids},signature:'A'.repeat(86)}).length; }
function encode(state, options = {}) {
  const m=measure(state,options.fields,options.maxStreamBytes), {fields,metadata,ordinaryFeatures,shortPlainBytes,streamBytes}=m;
  if (streamBytes > (options.maxStreamBytes ?? Number.MAX_SAFE_INTEGER)) p.fail('storage_pressure');
  if (shortPlainBytes<=LIMIT) {
    const text=Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,[...blocks(v)].join('')]));
    return {state:root(state.entityKey,{...metadata,...text},ordinaryFeatures),form:'short',shortPlainBytes,streamBytes,segmentCount:0};
  }
  const revision=options.noteRevision;
  p.hexBytes(revision,16);
  const ids=[],digest=sha256.create(); let closureBytes=0;
  for (const value of chunks(fields,state.entityKey,revision)) {
    const bytes=p.utf8(value.payload.text); digest.update(bytes);
    const oid=options.seal ? options.seal(value,value.payload.index) : 'state:sha256:'+p.hash(p.jb(value));
    p.objectOid(oid,'state'); ids.push(oid);
    closureBytes=add(closureBytes,p.jb(value).length+4120+refsBytes(options.scope||budgetScope,oid,[]));
    if (options.onSegment) options.onSegment(value,oid);
  }
  const next=root(state.entityKey,{segmentedNote:true,noteRevision:revision,segmentCount:ids.length,plaintextSha256:util.hexEncode(digest.digest()),metadata},[...new Set([...ordinaryFeatures,feature])].sort(),ids);
  const rootPlainBytes=p.jb(next).length, tableBytes=refsBytes(options.scope||budgetScope,'state:sha256:'+'0'.repeat(64),ids);
  if (rootPlainBytes>LIMIT || tableBytes>LIMIT) p.fail('object_too_large');
  return {state:next,form:'segmented',shortPlainBytes,streamBytes,segmentCount:ids.length,noteRevision:revision,closureStoredBytesUpperBound:add(closureBytes,rootPlainBytes+4120+tableBytes)};
}
const budgetScope={repoId:'0'.repeat(32),libraryEpoch:'18446744073709551615',contentGeneration:'18446744073709551615'};
function structure(state, supported = [feature,'note-conflicts.v1']) {
  // Encoding has precedence over structural, feature and size checks.
  p.canonical(state);
  p.exact(state,['version','entityKey','requiredFeatures','payload','noteSegments']);
  if (state.version!==2 || !Array.isArray(state.requiredFeatures) || state.requiredFeatures.length>32 || !Array.isArray(state.noteSegments)) p.fail('invalid_schema');
  if (!/^[a-f0-9]{64}$/.test(state.entityKey)) p.fail('invalid_schema');
  let last=''; for (const f of state.requiredFeatures) { if (typeof f!=='string'||!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(f)||f<=last) p.fail('invalid_schema'); last=f; }
  const q=state.payload, segmented=q?.segmentedNote===true;
  if (!q || Object.getPrototypeOf(q)!==Object.prototype || p.own(q,'segmentedNote')&&!segmented || segmented!==state.requiredFeatures.includes(feature)) p.fail('invalid_schema');
  if (segmented) {
    p.exact(q,['segmentedNote','noteRevision','segmentCount','plaintextSha256','metadata']);
    if (!/^[a-f0-9]{32}$/.test(q.noteRevision)||!/^[a-f0-9]{64}$/.test(q.plaintextSha256)||!q.metadata||Object.getPrototypeOf(q.metadata)!==Object.prototype||Object.keys(q.metadata).some(k=>!metadataKeys.includes(k))) p.fail('invalid_schema');
    if (!Number.isInteger(q.segmentCount)||q.segmentCount<1||q.segmentCount>MAX||q.segmentCount!==state.noteSegments.length||new Set(state.noteSegments).size!==q.segmentCount) p.fail('invalid_schema');
  } else if (state.noteSegments.length) p.fail('invalid_schema');
  for (const oid of state.noteSegments) p.objectOid(oid,'state');
  if (state.requiredFeatures.some(f=>!supported.includes(f))) p.fail('unsupported_feature');
  if (p.jb(state).length>LIMIT) p.fail('object_too_large');
  return segmented;
}
function reassemble(state, values, maxBytes = 2*1024*1024) {
  structure(state); const q=state.payload;
  if (values.length!==q.segmentCount) p.fail('closure_incomplete');
  let total=0; const digest=sha256.create(),texts=[];
  for (let i=0;i<values.length;i++) {
    const v=values[i]; p.exact(v,['version','entityKey','requiredFeatures','payload','noteSegments']); p.exact(v.payload,['segmentOf','index','text']);
    const s=v.payload;
    if (v.version!==2||v.entityKey!==state.entityKey||s.segmentOf!==q.noteRevision||s.index!==i||typeof s.text!=='string'||!s.text||!Array.isArray(v.noteSegments)||v.noteSegments.length||!Array.isArray(v.requiredFeatures)||v.requiredFeatures.length) p.fail('invalid_schema');
    p.text(s.text,TEXT); if(p.jb(v).length>LIMIT)p.fail('object_too_large');
    const b=p.utf8(s.text); total=add(total,b.length); if(total>maxBytes)p.fail('storage_pressure');digest.update(b);texts.push(s.text);
  }
  if (util.hexEncode(digest.digest())!==q.plaintextSha256) p.fail('hash_mismatch');
  const text=texts.join(''),fields=require('./envelope').parse(text,true);
  if (!fields||Object.getPrototypeOf(fields)!==Object.prototype||Object.entries(fields).some(([k,v])=>!names.includes(k)||typeof v!=='string'||p.own(q.metadata,k))) p.fail('invalid_schema');
  if (p.utf8(p.canonical(fields)).length!==total) p.fail('invalid_encoding');
  let index=0; for(const v of chunks(fields,state.entityKey,q.noteRevision)) {
    if (values[index++]?.payload.text!==v.payload.text) p.fail('invalid_schema');
  }
  if(index!==values.length)p.fail('invalid_schema');
  const ordinary=root(state.entityKey,{...q.metadata,...fields},state.requiredFeatures.filter(f=>f!==feature));
  if(measure(ordinary).shortPlainBytes<=LIMIT)p.fail('invalid_schema');
  return ordinary;
}
module.exports={LIMIT,TEXT,MAX,feature,names,root,segment,blocks,tokens,canonicalSize,measure,chunks,encode,structure,reassemble,refsBytes,budgetScope};
