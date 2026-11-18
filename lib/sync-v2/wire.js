// Independent wire field definitions frozen by sync-v2 sections 3/14. Unknown
// fields stop this entity's projection; business storage is never normalized.
const p = require('./primitives'),
  business = p;
const metaFields = new Set('articleId url title siteName excerpt imageUrl rssSourceUrl rssSourceTitle contentHash importedAt guid sourceUrl sourceId description siteUrl createdAt fingerprint chapterCount kind instanceId bookId articleIdHash chapterIndex noteId folderId name assetId mime originalFilename'.split(' '));
const common = 'sourceDeviceId updatedAt deleted deletedAt';
const reading = 'isRead readingProgress readingPositionBytes readingPositionContentHash readingPositionChangedAt';
const groups = ['favorite', 'watchLater', 'independent'].flatMap(x => ['Saved', 'ChangedAt', 'SortOrder', 'SourceDeviceId'].map(y => x + y)).join(' ');
const bookGroups=['favorite','watchLater'].flatMap(x=>['Saved','ChangedAt','SortOrder','SourceDeviceId'].map(y=>x+y)).join(' ');
const FIELDS = {
  article: 'articleId url title siteName excerpt imageUrl rssSourceUrl rssSourceTitle contentHash importedAt guid ' + common + ' ' + reading + ' ' + groups + ' registerSources useOriginalContent continuePlaybackInBackground bookIndexRetired',
  source: 'url title sourceUrl sourceId description siteUrl imageUrl createdAt kind name ' + common + ' sortOrder isPinned pinned useOriginalContent continuePlaybackInBackground',
  book: 'bookId fingerprint title chapterCount sourceUrl kind instanceId lifecycle deletedChapters deletionClock ' + common,
  'book-reading': 'bookId chapterIndex sourceDeviceId ' + reading + ' ' + bookGroups,
  'rss-state': 'sourceId articleIdHash sourceDeviceId deleted deletedAt ' + reading + ' favoriteSaved favoriteChangedAt favoriteSortOrder watchLaterSaved watchLaterChangedAt watchLaterSortOrder',
  note:'noteId folderId title markdown plainText contentHash baseContentHash baseMarkdown pinned createdAt updatedAt modifiedBy deleted deletedAt noteConflicts',
  folder:'folderId name sortOrder updatedAt modifiedBy deleted deletedAt',
  asset: 'assetId mime originalFilename ' + common
};
const bools = new Set(('isRead deleted isPinned pinned useOriginalContent continuePlaybackInBackground bookIndexRetired ' + ['favorite', 'watchLater', 'independent'].map(x => x + 'Saved').join(' ')).split(' '));
function validate(kind, value) {
  if (!FIELDS[kind] || !value || Object.getPrototypeOf(value) !== Object.prototype) p.fail('unsupported_feature');
  const allowed = new Set(FIELDS[kind].split(' '));
  for (const [key, v] of Object.entries(value)) {
    if (!allowed.has(key)) p.fail('unsupported_feature');
    if(key==='noteConflicts'){require('./note-conflict-set').validateSet(value.noteId,v);continue;}
    if (key === 'readingProgress') {
      business.progressMicros(v);
      continue;
    }
    if (bools.has(key)) {
      if (typeof v !== 'boolean') p.fail('invalid_schema');
      continue;
    }
    if (key === 'lifecycle') {
      p.exact(v, ['generation', 'operationId', 'startedAt']);
      if (p.uint(v.generation) < 1) p.fail('invalid_schema');
      p.hexBytes(v.operationId, 16);
      p.uint(v.startedAt);
      continue;
    }
    if (key === 'instanceId') {
      p.hexBytes(v, 16);
      continue;
    }
    if (key === 'chapterCount' || key === 'chapterIndex') {
      if (p.uint(v, 100000) < 1) p.fail('invalid_schema');
      continue;
    }
    if (key === 'deletedChapters') {
      if (!Array.isArray(v)) p.fail('invalid_schema');
      let last = 0;
      for (const n of v) {
        if (p.uint(n, 100000) <= last || n > value.chapterCount) p.fail('invalid_schema');
        last = n;
      }
      continue;
    }
    if (key === 'registerSources') {
      p.exact(v, ['metadata', 'reading', 'independent', 'favorite', 'watchLater', 'deletion']);
      for (const s of Object.values(v)) p.text(s, 1024);
      continue;
    }
    if (/(?:SortOrder|sortOrder)$/.test(key)) {
      if (!Number.isSafeInteger(v) || Object.is(v, -0)) p.fail('invalid_schema');
      continue;
    }
    if (/(?:At|Clock|Bytes)$/.test(key)) {
      p.uint(v);
      continue;
    }

    if ((key==='folderId'||['imageUrl','siteUrl','rssSourceUrl','rssSourceTitle'].includes(key)) && v === null) continue;
    if(kind==='note'&&['markdown','plainText','baseMarkdown'].includes(key)){for(const block of require('./note-segments').blocks(v))p.text(block,Number.MAX_SAFE_INTEGER);}
    else p.text(v, /url|Url|guid/i.test(key) ? 8192 : /Id$|Hash$|sourceDeviceId|modifiedBy/.test(key) ? 1024 : 245760);
  }
  if(kind==='note')for(const field of ['noteId','folderId','title','markdown','plainText','contentHash','baseContentHash','baseMarkdown','pinned','createdAt','updatedAt','modifiedBy','deleted','deletedAt'])if(!p.own(value,field))p.fail('invalid_schema');
  if(kind==='folder')for(const field of ['folderId','name','sortOrder','updatedAt','modifiedBy','deleted','deletedAt'])if(!p.own(value,field))p.fail('invalid_schema');
  if (kind === 'book') require('../books').state(value);
  if(kind==='book-reading'){
    // The frozen reader requires complete reading fields and grouped saves.
    // Its old nonnegative sort check predates v2's I53 rule. Validate only a
    // shadow with nonnegative orders; keep every original signed value intact.
    const shadow={...value};for(const prefix of ['favorite','watchLater'])if(shadow[prefix+'SortOrder']<0)shadow[prefix+'SortOrder']=0;
    require('../books').reading(shadow);
  }
  if(['article','source','rss-state'].includes(kind)){
    const shadow={...value};for(const field of Object.keys(shadow))if(/SortOrder$/.test(field)&&shadow[field]<0)shadow[field]=0;
    // Invoke the existing complete business boundary for validation only. Its
    // normalized return value must never add defaults or rewrite wire bytes.
    require('../cloud-records').canonical(kind,shadow);
  }
  if (kind === 'asset') {
    p.exact(value, ['assetId', 'mime', 'originalFilename', 'updatedAt', 'sourceDeviceId', 'deleted', 'deletedAt']);
    p.text(value.mime, 255);
    p.text(value.originalFilename, 1024);
  }
  logicalId(kind,value);
  return value;
}
function logicalId(kind,value){
  const result=kind==='article'?value.articleId:kind==='source'?value.url:kind==='book'?value.bookId:kind==='book-reading'?value.bookId+':'+value.chapterIndex:kind==='rss-state'?value.sourceId+':'+value.articleIdHash:kind==='note'?value.noteId:kind==='folder'?value.folderId:kind==='asset'?value.assetId:null;
  p.text(result,1024);if(!result)p.fail('invalid_schema');return result;
}
function split(kind, logicalId, record, entityKey, options={}) {
  if(kind==='note'&&record&&Object.getPrototypeOf(record)===Object.prototype){const metadata=Object.fromEntries(['contentHash','baseContentHash','pinned','updatedAt','modifiedBy','deleted','deletedAt','noteConflicts'].filter(k=>p.own(record,k)).map(k=>[k,record[k]]));require('./note-segments').canonicalSize(metadata);}
  if(kind==='note'&&options.deferNoteSegments){
    let bytes=0;for(const field of ['markdown','plainText','baseMarkdown'])if(p.own(record,field))for(const block of require('./note-segments').blocks(record[field])){bytes+=p.utf8(block).length;if(bytes>(options.maxNoteBytes||2*1024*1024))p.fail('storage_pressure');}
  }
  validate(kind, record);
  p.text(logicalId, 1024);
  if(module.exports.logicalId(kind,record)!==logicalId)p.fail('invalid_schema');
  p.hexBytes(entityKey, 32);
  const meta = {},
    state = {};
  for (const [key, v] of Object.entries(record)) {
    if (key === 'readingProgress') state.readingProgressMicros = business.progressMicros(v);else (metaFields.has(key)&&!(kind==='note'&&key==='contentHash') ? meta : state)[key] = p.clone(v);
  }
  const added = record.importedAt === undefined ? record.createdAt : record.importedAt;
  const addedAtMillis = added === undefined ? 0 : p.uint(added),
    addedAtSource = added === undefined || added===0 ? 'unknown' : 'original';
  const result = {
    meta: {
      version: 2,
      entityKey,
      kind,
      logicalId,
      addedAtSource,
      requiredFeatures: [],
      payload: meta
    },
    state: {
      version: 2,
      entityKey,
      requiredFeatures: [],
      payload: state,
      noteSegments: []
    },
    addedAtMillis
  };
  if(kind==='note'&&p.own(record,'noteConflicts'))result.state.requiredFeatures=['note-conflicts.v1'];
  if (p.jb(result.meta).length > 262144 || (!options.deferNoteSegments || kind!=='note') && p.jb(result.state).length > 262144) p.fail('object_too_large');
  return result;
}
function join(meta, state, options={}) {
  p.exact(meta, ['version', 'entityKey', 'kind', 'logicalId', 'addedAtSource', 'requiredFeatures', 'payload']);
  p.exact(state, ['version', 'entityKey', 'requiredFeatures', 'payload', 'noteSegments']);
  if(!Array.isArray(meta.requiredFeatures)||!Array.isArray(state.requiredFeatures)||!Array.isArray(state.noteSegments))p.fail('invalid_schema');p.hexBytes(meta.entityKey,32);p.text(meta.logicalId,1024);for(const k of Object.keys(meta.payload))if(!metaFields.has(k))p.fail('invalid_schema');for(const k of Object.keys(state.payload))if(metaFields.has(k)&&!(meta.kind==='note'&&k==='contentHash'))p.fail('invalid_schema');
  if(meta.kind==='note'){
    if(options.reassembled){const shadow={...state,payload:Object.fromEntries(Object.entries(state.payload).filter(([k])=>!['markdown','plainText','baseMarkdown'].includes(k)))};require('./notes-conflict').readConflicts(shadow,{entityKey:meta.entityKey,noteId:meta.logicalId},['note-conflicts.v1']);}
    else require('./notes-conflict').readConflicts(state,{entityKey:meta.entityKey,noteId:meta.logicalId},['note-conflicts.v1']);
  }
  if (meta.version !== 2 || state.version !== 2 || meta.entityKey !== state.entityKey || !['original', 'unknown'].includes(meta.addedAtSource) || meta.requiredFeatures.length || state.requiredFeatures.some(f=>meta.kind!=='note'||f!=='note-conflicts.v1') || state.noteSegments.length) p.fail('unsupported_feature');
  const result = p.clone(meta.payload);
  for (const [key, value] of Object.entries(state.payload)) {
    if (p.own(result, key) || key === 'readingProgress') p.fail('invalid_schema');
    if (key === 'readingProgressMicros') {
      if (p.own(result, 'readingProgress')) p.fail('invalid_schema');
      result.readingProgress = p.uint(value, 1000000) / 1000000;
    } else result[key] = p.clone(value);
  }
  validate(meta.kind,result);if(logicalId(meta.kind,result)!==meta.logicalId)p.fail('invalid_schema');return result;
}
module.exports = {
  FIELDS,
  validate,
  logicalId,
  split,
  join
};
