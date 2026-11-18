var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
var stdin_exports = {};
__export(stdin_exports, {
  NoteConflictJournal: () => NoteConflictJournal,
  attachConflicts: () => attachConflicts,
  conflictSet: () => import_note_conflict_set2.conflictSet,
  conflictTexts: () => import_note_conflict_set2.conflictTexts,
  feature: () => import_note_conflict_set2.feature,
  importLegacy: () => importLegacy,
  mergeConflicts: () => import_note_conflict_set2.mergeConflicts,
  mergeNoteWithConflicts: () => mergeNoteWithConflicts,
  newConflictId: () => newConflictId,
  noteResolutionBudget: () => noteResolutionBudget,
  openConflicts: () => import_note_conflict_set2.openConflicts,
  readConflicts: () => readConflicts,
  validateSet: () => import_note_conflict_set2.validateSet
});
module.exports = __toCommonJS(stdin_exports);
var import_note_conflict_set = require("./note-conflict-set");
var import_note_conflict_set2 = require("./note-conflict-set");
const c = require("./business"), p = require("./primitives");
const s = require("./schema");
const fail = (code) => {
  throw Error(code);
};
const fields = ["conflictId", "noteId", "baseMarkdown", "localMarkdown", "remoteMarkdown", "remoteDeviceId", "createdAt", "resolvedAt"];
function newConflictId(noteId, base, local, remote, device) {
  for (const v of [noteId, base, local, remote, device]) c.canonical(v);
  return p.hash(p.utf8([noteId, base, local, remote, device].join("\0")));
}
function importLegacy(client, noteId, rows) {
  if (!Array.isArray(rows) || !["watch", "phone", "mini"].includes(client)) fail("invalid_schema");
  const records = rows.map((row) => {
    if (client === "watch") {
      s.exact(row, ["conflict_id", "note_id", "base_markdown", "local_markdown", "remote_markdown", "remote_device_id", "created_at"]);
      return { conflictId: row.conflict_id, noteId: row.note_id, baseMarkdown: row.base_markdown, localMarkdown: row.local_markdown, remoteMarkdown: row.remote_markdown, remoteDeviceId: row.remote_device_id, createdAt: row.created_at, resolvedAt: 0 };
    }
    if (client === "phone" || p.own(row, "resolvedAt")) s.exact(row, fields);
    else s.exact(row, fields.filter((x) => x !== "resolvedAt"));
    return { ...row, ...!p.own(row, "resolvedAt") ? { resolvedAt: 0 } : {} };
  });
  return (0, import_note_conflict_set.conflictSet)(noteId, records);
}
function holder(state) {
  if (!state.payload || Object.getPrototypeOf(state.payload) !== Object.prototype || p.own(state.payload, "segmentOf")) fail("invalid_schema");
  if (state.payload.segmentedNote === true) {
    if (!state.payload.metadata || Object.getPrototypeOf(state.payload.metadata) !== Object.prototype || p.own(state.payload, "noteConflicts")) fail("invalid_schema");
    return state.payload.metadata;
  }
  return state.payload;
}
function outer(state, context) {
  s.exact(state, ["version", "entityKey", "requiredFeatures", "payload", "noteSegments"]);
  s.hexBytes(context.entityKey, 32);
  (0, import_note_conflict_set.text)(context.noteId, 1024, true);
  if (state.version !== 2 || state.entityKey !== context.entityKey || !Array.isArray(state.requiredFeatures) || state.requiredFeatures.length > 32 || !Array.isArray(state.noteSegments) || state.noteSegments.length > 2048) fail("invalid_schema");
  let previous = "";
  for (const f of state.requiredFeatures) {
    if (typeof f !== "string" || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(f) || f <= previous) fail("invalid_schema");
    previous = f;
  }
  for (const oid of state.noteSegments) s.objectOid(oid, "state");
  const p2 = state.payload, segmented = p2?.segmentedNote === true, declared = state.requiredFeatures.includes("note-segments.v1");
  if (!p2 || Object.getPrototypeOf(p2) !== Object.prototype || p.own(p2, "segmentedNote") && !segmented || segmented !== declared) fail("invalid_schema");
  if (segmented) {
    s.exact(p2, ["segmentedNote", "noteRevision", "segmentCount", "plaintextSha256", "metadata"]);
    if (typeof p2.noteRevision !== "string" || !/^[a-f0-9]{32}$/.test(p2.noteRevision) || typeof p2.plaintextSha256 !== "string" || !/^[a-f0-9]{64}$/.test(p2.plaintextSha256) || !p2.metadata || Object.getPrototypeOf(p2.metadata) !== Object.prototype || s.uint(p2.segmentCount, 2048) < 1 || p2.segmentCount !== state.noteSegments.length || new Set(state.noteSegments).size !== state.noteSegments.length) fail("invalid_schema");
  } else if (state.noteSegments.length) fail("invalid_schema");
  if (c.jb(state).length > 262144) fail("object_too_large");
}
function attachConflicts(state, context, value) {
  (0, import_note_conflict_set.validateSet)(context.noteId, value);
  outer(state, context);
  const next = p.clone(state), target = holder(next);
  if (p.own(target, "noteConflicts") || next.requiredFeatures.includes(import_note_conflict_set.feature)) fail("invalid_schema");
  target.noteConflicts = p.clone(value);
  next.requiredFeatures = [...next.requiredFeatures, import_note_conflict_set.feature].sort();
  readConflicts(next, context);
  return next;
}
function readConflicts(state, context, supported = [import_note_conflict_set.feature, "note-segments.v1"]) {
  outer(state, context);
  const target = holder(state);
  if (state.requiredFeatures.some((f) => !supported.includes(f))) fail("unsupported_feature");
  if (!state.requiredFeatures.includes(import_note_conflict_set.feature)) {
    if (p.own(target, "noteConflicts")) fail("invalid_schema");
    return null;
  }
  if (!p.own(target, "noteConflicts")) fail("invalid_schema");
  (0, import_note_conflict_set.validateSet)(context.noteId, target.noteConflicts);
  return p.clone(target.noteConflicts);
}
function mergeNoteWithConflicts(noteId, base, local, remote, known) {
  for (const set of known) {
    (0, import_note_conflict_set.validateSet)(noteId, set);
    if ((0, import_note_conflict_set.openConflicts)(set).length) return { conflict: true };
  }
  return c.markdown(base, local, remote);
}
function noteResolutionBudget(before, next, {noteSegments = false} = {}) {
  const payload = {};
  for (const [key, value] of Object.entries(next.note)) if (!["noteId", "title", "folderId", "createdAt"].includes(key)) payload[key] = p.clone(value);
  const context = { entityKey: p.own(next, "entityKey") ? next.entityKey : "0".repeat(64), noteId: next.note.noteId };
  const raw = { version: 2, entityKey: context.entityKey, requiredFeatures: [import_note_conflict_set.feature], payload: {...payload,noteConflicts:p.clone(next.conflicts)}, noteSegments: [] };
  (0, import_note_conflict_set.validateSet)(context.noteId,next.conflicts);
  const encoded = noteSegments && require('./note-segments').measure(raw,undefined,2*1024*1024).shortPlainBytes > 262144 ? require('./note-segments').encode(raw,{noteRevision:next.noteRevision||"0".repeat(32),maxStreamBytes:2*1024*1024}) : null;
  const root = encoded ? encoded.state : attachConflicts({ version: 2, entityKey: context.entityKey, requiredFeatures: [], payload, noteSegments: [] }, context, next.conflicts), rootPlainBytes = c.jb(root).length;
  const add = (a, b) => {
    const sum = BigInt(a) + BigInt(b);
    if (sum > BigInt(Number.MAX_SAFE_INTEGER)) fail("object_too_large");
    return Number(sum);
  };
  const rootRefsBytesUpperBound = c.jb({ body: { scope: { repoId: "0".repeat(32), libraryEpoch: "18446744073709551615", contentGeneration: "18446744073709551615" }, stateOid: "state:sha256:" + "0".repeat(64), segmentOids: root.noteSegments }, signature: "A".repeat(86) }).length;
  let closureStoredBytes = encoded ? encoded.closureStoredBytesUpperBound : add(rootPlainBytes, 4120 + rootRefsBytesUpperBound);
  const closures = p.own(next, "resolutionClosures") ? next.resolutionClosures : [];
  if (!Array.isArray(closures)) fail("invalid_schema");
  const seen = /* @__PURE__ */ new Map();
  for (const object of closures) {
    s.exact(object, ["oid", "storedBytes"]);
    if (typeof object.oid !== "string" || !/^(meta|state|blob|recipe|tree|state-refs|recipe-refs):sha256:[a-f0-9]{64}$/.test(object.oid)) fail("invalid_schema");
    s.uint(object.storedBytes);
    if (seen.has(object.oid)) {
      if (seen.get(object.oid) !== object.storedBytes) fail("closure_incomplete");
      continue;
    }
    seen.set(object.oid, object.storedBytes);
    closureStoredBytes = add(closureStoredBytes, object.storedBytes);
  }
  if (p.own(next, "resolutionBodyClosuresReady") && typeof next.resolutionBodyClosuresReady !== "boolean") fail("invalid_schema");
  if (next.resolutionBodyClosuresReady === false) fail("closure_incomplete");
  const journalWorstBytes = add(add(c.jb(before).length, c.jb(next).length), 8752), requiredBytes = add(closureStoredBytes, journalWorstBytes);
  if (p.own(next, "resolutionAvailableBytes")) {
    s.uint(next.resolutionAvailableBytes);
    if (requiredBytes > next.resolutionAvailableBytes) fail("storage_pressure");
  }
  return { root, rootPlainBytes, rootStoredBytesUpperBound: rootPlainBytes + 4120, rootRefsBytesUpperBound, closureStoredBytes, journalWorstBytes, requiredBytes };
}
function freeze(value) {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}
function immutableData(value) {
  if (!value || typeof value !== "object" || !Object.isFrozen(value) || Object.values(Object.getOwnPropertyDescriptors(value)).some((d) => !p.own(d, "value"))) fail("choice_stale");
  for (const v of Object.values(value)) if (v && typeof v === "object") immutableData(v);
}
class NoteConflictJournal {
  constructor(saved, {noteSegments = false} = {}) {
    this.noteSegments = noteSegments === true;
    __publicField(this, "state");
    this.state = p.clone(saved);
  }
  guardSync(token) {
    const st = this.state;
    try {
      s.exact(st.account, ["oid", "revision", "generation"]);
      s.objectOid(st.account.oid, "commit");
      if (s.d64(st.account.revision) < 1n) throw Error();
      s.d64(st.account.generation);
      s.d64(st.rollbackGeneration);
      s.d64(st.stateVersion);
      s.d64(st.localChangeRevision);
      if (st.account.generation !== st.rollbackGeneration || st.editBase.generation !== st.account.generation) throw Error();
      s.objectOid(st.editBase.accountOid, "commit");
      for (const [key, value] of [["lastSeenAccountOid", st.account.oid], ["lastSeenAccountRevision", st.account.revision], ["lastSeen", st.account.generation]]) if (p.own(st, key) && st[key] !== value) throw Error();
      if (token) {
        s.capture(token);
        immutableData(token);
        if (token.stateVersion !== st.stateVersion || token.accountOid !== st.account.oid || token.accountRevision !== st.account.revision || token.generation !== st.account.generation || token.localChangeRevision !== st.localChangeRevision) throw Error();
      }
    } catch {
      fail("choice_stale");
    }
    if (st.pendingChoice !== null) fail("choice_pending");
  }
  capture() {
    this.guardSync();
    const st = this.state;
    (0, import_note_conflict_set.validateSet)(st.note.noteId, st.conflicts);
    s.uint(st.note.updatedAt);
    const open = (0, import_note_conflict_set.openConflicts)(st.conflicts);
    if (st.note.deleted || !open.length) fail("notes_stale");
    return freeze({ sync: { stateVersion: st.stateVersion, accountOid: st.account.oid, accountRevision: st.account.revision, generation: st.account.generation, localChangeRevision: st.localChangeRevision }, noteId: st.note.noteId, expectedUpdatedAt: st.note.updatedAt, selectedConflictId: open[0].conflictId, openConflictIds: open.map((r) => r.conflictId).sort() });
  }
  guard(capture) {
    try {
      s.exact(capture, ["sync", "noteId", "expectedUpdatedAt", "selectedConflictId", "openConflictIds"]);
      s.exact(capture.sync, ["stateVersion", "accountOid", "accountRevision", "generation", "localChangeRevision"]);
      immutableData(capture);
    } catch {
      fail("choice_stale");
    }
    this.guardSync(capture.sync);
    const st = this.state;
    (0, import_note_conflict_set.validateSet)(st.note.noteId, st.conflicts);
    const open = (0, import_note_conflict_set.openConflicts)(st.conflicts);
    if (st.note.deleted || st.note.noteId !== capture.noteId || st.note.updatedAt !== capture.expectedUpdatedAt || open[0]?.conflictId !== capture.selectedConflictId || c.canonical(open.map((r) => r.conflictId).sort()) !== c.canonical(capture.openConflictIds)) fail("notes_stale");
  }
  /** Guard before preparation AND before atomic replacement. Hook models a race/crash. */
  resolve(capture, choice, manual, now, device, hook) {
    this.guard(capture);
    s.uint(now);
    (0, import_note_conflict_set.text)(device, 1024);
    if (!["local", "remote", "manual"].includes(choice) || choice !== "manual" && manual !== null) fail("invalid_schema");
    const next = p.clone(this.state), note = next.note, selected = next.conflicts.records.find((r) => r.conflictId === capture.selectedConflictId);
    if (note.updatedAt === Number.MAX_SAFE_INTEGER) fail("counter_exhausted");
    const markdown = choice === "local" ? note.markdown : choice === "remote" ? selected.remoteMarkdown : manual;
    if(this.noteSegments){let bytes=0;for(const block of require('./note-segments').blocks(markdown)){bytes+=p.utf8(block).length;if(bytes>2*1024*1024)fail('storage_pressure');}}else (0, import_note_conflict_set.text)(markdown, 245760);
    const body = choice === "local" ? markdown : markdown.replace(/\r\n?/g, "\n");
    Object.assign(note, { markdown: body, baseMarkdown: body, contentHash: p.hash(p.utf8(body)), baseContentHash: p.hash(p.utf8(body)), updatedAt: Math.max(now, note.updatedAt + 1), modifiedBy: device });
    for (const r of next.conflicts.records) if (capture.openConflictIds.includes(r.conflictId)) r.resolvedAt = Math.max(1, now);
    next.stateVersion = s.nextD64(next.stateVersion);
    next.localChangeRevision = s.nextD64(next.localChangeRevision);
    next.outbox.push({ kind: "note-resolution", noteId: note.noteId, resolvedConflictIds: [...capture.openConflictIds] });
    let budget = noteResolutionBudget(this.state, next, {noteSegments:this.noteSegments});
    if(this.noteSegments&&budget.root.payload.segmentedNote&&!next.noteRevision){
      next.noteRevision=require('../util').hexEncode(require('../crypto').randomBytes(16));
      budget=noteResolutionBudget(this.state,next,{noteSegments:true});
    }
    if (hook) hook(budget);
    this.guard(capture);
    this.state = next;
    return { choice, markdown: body, baseMarkdown: body, updatedAt: note.updatedAt, resolvedConflictIds: [...capture.openConflictIds] };
  }
}
