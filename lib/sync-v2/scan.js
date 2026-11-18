// Bounded, restartable projection scanner. A source adapter owns an immutable R0
// snapshot and ordered tail through fixed R1. Only projections are ever written.
const p = require('./primitives'),
  wire = require('./wire');
let Scanner = /*#__PURE__*/function () {
  function Scanner(store, {
    idKeyHex,
    contentKeyHex,
    keyVersion = 1,
    bindings,
    pageSize = 64,
    noteSegments = false
  }) {
    this.store = store;
    this.idKey = p.hexBytes(idKeyHex, 32);
    this.contentKey = p.hexBytes(contentKeyHex, 32);
    this.keyVersion = p.uint(keyVersion, 4294967295);
    p.exact(bindings, ['schema', 'scope', 'auth', 'businessRevision', 'bodyRevision']);
    p.scope(bindings.scope);
    if (p.canonical(bindings.scope) !== p.canonical(store.context.scope)) p.fail('scope_mismatch');
    this.bindings = p.clone(bindings);
    this.noteSegments = noteSegments === true;
    this.pageSize = p.uint(pageSize, 128);
    if (!pageSize) p.fail('invalid_schema');
    this.metrics = {
      pages: 0,
      records: 0,
      maxResidentRecords: 0,
      metadataBytes: 0,
      stateBytes: 0,
      mappingInsertions: 0
    };
  }
  var _proto = Scanner.prototype;
  _proto.initialize = async function initialize(R0) {
    p.d64(R0);
    const current = await this.store.load(),
      prior = current?.manifest.state.scan;
    if (prior && p.canonical(prior.bindings) === p.canonical(this.bindings)) return {
      hit: true,
      scan: p.clone(prior)
    };
    const reason = !prior ? 'missing' : Object.keys(this.bindings).filter(k => p.canonical(this.bindings[k]) !== p.canonical(prior.bindings[k])).join(',');
    await this.store.commit(current?.record.version || '0', tx => {
      tx.state.scan = {
        R0,
        R1: null,
        cursor: null,
        pages: 0,
        done: false,
        bindings: this.bindings,
        invalidatedBy: reason
      };
      if(!tx.state.control)tx.state.control=new(require('./state').ProjectionAdapter)({localChangeRevision:R0}).state;
      tx.state.identityMapVersion = 2;
    });
    return {
      hit: false,
      reason
    };
  };
  _proto.page = async function page(rows, nextCursor, {
    tail = false,
    endRevision = null,
    done = false
  } = {}) {
    if (!Array.isArray(rows) || rows.length > this.pageSize) p.fail('invalid_schema');
    this.metrics.maxResidentRecords = Math.max(this.metrics.maxResidentRecords, rows.length);
    const current = await this.store.load();
    if (!current?.manifest.state.scan) p.fail('projection_rebuild_required');
    const prior = current.manifest.state.scan;
    if (p.canonical(prior.bindings) !== p.canonical(this.bindings)) p.fail('choice_stale');
    if (tail) {
      p.d64(endRevision);
      if(prior.R1===null||p.d64(endRevision)>p.d64(prior.R1)||p.d64(endRevision)<p.d64(prior.appliedRevision||prior.R0))p.fail('invalid_schema');
    }
    await this.store.commit(current.record.version, async tx => {
      const scan = tx.state.scan,
        byShard = new Map(),
        batch = [],
        batchName = 'batch-' + p.nextD64(current.record.version);
      for (const row of rows) {
        const entityKey = p.entity(this.idKey, this.bindings.scope.repoId, row.kind, row.logicalId),
          shard = entityKey.slice(0, 2);
        if (!byShard.has(shard)) byShard.set(shard, (await tx.get('map-' + shard)) || {});
        const mappings = byShard.get(shard),
          mappingKey = p.canonical([this.store.context.localLibraryId, this.bindings.scope.repoId, row.kind, row.logicalId]),
          mapping = mappings[mappingKey];
        if (mapping && mapping.entityKey !== entityKey) p.fail('identity_conflict');
        const candidate = wire.split(row.kind, row.logicalId, row.value, entityKey,{deferNoteSegments:this.noteSegments}),
          rawHash = p.hash(p.jb(candidate)),ownedBinding=this.noteSegments&&row.kind==='note'?tx.state.noteSegmentBindings?.[entityKey]:null;
        let hash=ownedBinding?p.hash(p.jb([rawHash,ownedBinding])):rawHash;
        if (!mapping) this.metrics.mappingInsertions++;
        if (!mapping || mapping.hash !== hash) {
          const segmentObjects=[];
          let noteRevision=ownedBinding?((ownedBinding.invalidated||ownedBinding.deleted)&&row.value.deleted!==true?null:ownedBinding.noteRevision):mapping?.noteBinding?.scope===p.canonical(this.bindings.scope)&&(!mapping.noteBinding.deleted||row.value.deleted===true)?mapping.noteBinding.noteRevision:null;
          if(row.kind==='note'&&this.noteSegments){
            const limits=require('./note-segments'),cache=new Map();
            const measured=limits.measure(candidate.state,undefined,Math.floor((this.store.maxBytes||8*1024*1024)/4));
            const previous=mapping?.batch?((await tx.get(mapping.batch))||[]).find(r=>r.entityKey===entityKey):null;
            for(const obj of noteRevision&&noteRevision===mapping?.noteBinding?.noteRevision?previous?.segmentObjects||[]:[]){const value=require('./envelope').open(p.base64url(obj.sealedBase64),obj.oid,this.bindings.scope,this.idKey,{[this.keyVersion]:this.contentKey});cache.set(p.hash(value.plain),{obj,plain:value.plain});}
            if(!noteRevision&&measured.shortPlainBytes>limits.LIMIT)noteRevision=require('../util').hexEncode(require('../crypto').randomBytes(16));
            const encoded=limits.encode(candidate.state,{noteRevision,scope:this.bindings.scope,maxStreamBytes:Math.floor((this.store.maxBytes||8*1024*1024)/4),seal:value=>{
              const plain=p.jb(value),hit=cache.get(p.hash(plain));
              const obj=hit&&require('../util').bytesEqual(hit.plain,plain)?hit.obj:p.sealCandidate({idKey:this.idKey,contentKey:this.contentKey,scope:this.bindings.scope,keyVersion:this.keyVersion,type:'state',plain});
              segmentObjects.push(obj);return obj.oid;
            }});candidate.state=encoded.state;
            if(ownedBinding){
              if(row.value.deleted===true)tx.state.noteSegmentBindings[entityKey]={...ownedBinding,...(noteRevision?{noteRevision}:{}),deleted:true,invalidated:true};
              else if(encoded.form==='segmented')tx.state.noteSegmentBindings[entityKey]={noteRevision,deleted:false};
              hash=p.hash(p.jb([rawHash,tx.state.noteSegmentBindings[entityKey]]));
            }
          }
          const revision = tail ? row.revision : scan.R0;
          p.d64(revision);if(tail&&(p.d64(revision)<=p.d64(scan.R0)||p.d64(revision)>p.d64(endRevision)))p.fail('invalid_schema');
          const rowSequence = p.nextD64(mapping?.rowSequence || '0');
          const metaObject = p.sealCandidate({
              idKey: this.idKey,
              contentKey: this.contentKey,
              scope: this.bindings.scope,
              keyVersion: this.keyVersion,
              type: 'meta',
              plain: p.jb(candidate.meta)
            }),
            stateObject = p.sealCandidate({
              idKey: this.idKey,
              contentKey: this.contentKey,
              scope: this.bindings.scope,
              keyVersion: this.keyVersion,
              type: 'state',
              plain: p.jb(candidate.state)
            });
          const indexRow = {
            entityKey,
            metaOid: metaObject.oid,
            stateOid: stateObject.oid,
            addedAtMillis: candidate.addedAtMillis,
            rowSequence,
            deleted: row.value.deleted === true,
            bodyRevision: row.kind!=='note'&&(row.value.contentHash || row.value.fingerprint) ? p.hash(p.jb([row.kind, row.logicalId, row.value.contentHash || row.value.fingerprint])).slice(0, 32) : null,
            promiseId: row.kind!=='note'&&(row.value.contentHash || row.value.fingerprint) ? p.hash(p.jb(['promise', entityKey, row.value.contentHash || row.value.fingerprint])).slice(0, 32) : null,
            recipeOid: null,
            opaqueContentId: null,
            contentBytes: null,
            requiredFeatures: []
          };
          scan.metadataBytes = (scan.metadataBytes || 0) + p.jb(candidate.meta).length;
          scan.stateBytes = (scan.stateBytes || 0) + p.jb(candidate.state).length;
          batch.push({
            entityKey,
            metaObject,
            stateObject,
            ...(segmentObjects.length?{segmentObjects}:{}),
            indexRow,
            change: {
              key: p.canonical([this.bindings.scope, revision, entityKey]),
              revision,
              entityKey,
              rowSequence
            }
          });
          mappings[mappingKey] = {
            entityKey,
            mappingVersion: 2,
            hash,
            rowSequence,
            indexRow,
            batch: batchName,
            ...(noteRevision?{noteBinding:{noteRevision,scope:p.canonical(this.bindings.scope),deleted:row.value.deleted===true}}:{})
          };
        }
        this.metrics.metadataBytes += p.jb(candidate.meta).length;
        this.metrics.stateBytes += p.jb(candidate.state).length;
      }
      for (const [shard, value] of byShard) if (p.canonical(value) !== p.canonical((await tx.get('map-' + shard)) || {})) tx.put('map-' + shard, value);
      if(batch.length){tx.put(batchName,batch);if(prior.done&&tx.state.treeRoot){const tree=new(require('./tree').IndexTree)(this.store);const result=await tree.apply(tx,tx.state.treeRoot,batch.map(r=>r.indexRow));tx.state.treeRoot=result.oid;tx.state.treeBuild={done:true,root:result.oid,count:result.count};}}
      scan.cursor = p.clone(nextCursor);
      scan.pages++;
      scan.done = done;
      if(!prior.done)tx.state.treeBuild=null;
      if (tail) scan.appliedRevision = endRevision;
    });
    this.metrics.pages++;
    this.metrics.records += rows.length;
  };
  _proto.fixR1 = async function fixR1(R1) {
    p.d64(R1);
    const current = await this.store.load();
    await this.store.commit(current.record.version, tx => {
      if (p.d64(R1) < p.d64(tx.state.scan.R0)) p.fail('invalid_schema');
      if (tx.state.scan.R1 !== null && tx.state.scan.R1 !== R1) p.fail('choice_stale');
      tx.state.scan.R1=R1;if(p.d64(tx.state.control.localChangeRevision)<p.d64(R1))tx.state.control.localChangeRevision=R1;if(R1===tx.state.scan.R0)tx.state.scan.appliedRevision=R1;
    });
  };
  _proto.runWindow = async function runWindow(source, {
    maxPages = 8,
    deadline = Date.now() + 55000,
    now = Date.now
  } = {}) {
    const start = await source.capture();
    await this.initialize(start.revision);
    const saved=await this.store.load(),signature=p.canonical(start);
    if(saved.manifest.state.scan.sourceSignature&&saved.manifest.state.scan.sourceSignature!==signature)p.fail('source_changed');
    if(!saved.manifest.state.scan.sourceSignature)await this.store.commit(saved.record.version,tx=>{tx.state.scan.sourceSignature=signature;});
    let pages = 0;
    while (pages < maxPages && now() < deadline) {
      const current = await this.store.load(),
        scan = current.manifest.state.scan;
      if (scan.done) return {
        done: true,
        pages
      };
      const page = await source.readPage(scan.cursor, this.pageSize, scan.R0);
      if(p.canonical(await source.capture())!==signature)p.fail('source_changed');
      await this.page(page.rows, page.nextCursor, {
        done: page.done
      });
      pages++;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    return {
      done: false,
      paused: true,
      pages
    };
  };
  return Scanner;
}();
module.exports = {
  Scanner
};
