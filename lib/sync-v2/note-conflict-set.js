var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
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
var stdin_exports = {};
__export(stdin_exports, {
  conflictSet: () => conflictSet,
  conflictTexts: () => conflictTexts,
  feature: () => feature,
  mergeConflicts: () => mergeConflicts,
  openConflicts: () => openConflicts,
  text: () => text,
  validateSet: () => validateSet
});
module.exports = __toCommonJS(stdin_exports);
const s = require("./schema");
const feature = "note-conflicts.v1";
const fields = ["conflictId", "noteId", "baseMarkdown", "localMarkdown", "remoteMarkdown", "remoteDeviceId", "createdAt", "resolvedAt"];
const immutable = ["noteId", "baseMarkdown", "localMarkdown", "remoteMarkdown", "remoteDeviceId"];
const fail = (code) => {
  throw Error(code);
};
function text(value, max, nonempty = false) {
  if (typeof value !== "string") fail("invalid_schema");
  for (const scalar of value) {
    const cp = scalar.codePointAt(0);
    if (cp >= 55296 && cp <= 57343) fail("invalid_encoding");
  }
  if (s.utf8(value).length > max || nonempty && !value.length) fail("invalid_schema");
}
function record(noteId, r) {
  s.exact(r, fields);
  text(noteId, 1024, true);
  text(r.conflictId, 1024, true);
  text(r.noteId, 1024, true);
  if (r.noteId !== noteId) fail("invalid_schema");
  for (const key of ["baseMarkdown", "localMarkdown", "remoteMarkdown"]) text(r[key], 245760);
  text(r.remoteDeviceId, 1024);
  s.uint(r.createdAt);
  s.uint(r.resolvedAt);
}
function conflictSet(noteId, records) {
  if (!Array.isArray(records) || records.length > 1024) fail("invalid_schema");
  for (const r of records) record(noteId, r);
  const value = { version: 1, records: s.clone(records).sort((a, b) => a.conflictId < b.conflictId ? -1 : a.conflictId > b.conflictId ? 1 : 0) };
  validateSet(noteId, value);
  return value;
}
function validateSet(noteId, value) {
  text(noteId, 1024, true);
  s.exact(value, ["version", "records"]);
  if (value.version !== 1 || !Array.isArray(value.records) || value.records.length > 1024) fail("invalid_schema");
  let previous;
  for (const r of value.records) {
    record(noteId, r);
    if (previous !== void 0 && previous >= r.conflictId) fail("invalid_schema");
    previous = r.conflictId;
  }
}
function mergeConflicts(noteId, a, b) {
  validateSet(noteId, a);
  validateSet(noteId, b);
  const records = /* @__PURE__ */ new Map();
  for (const r of [...a.records, ...b.records]) {
    const prior = records.get(r.conflictId);
    if (prior) {
      if (immutable.some((key) => prior[key] !== r[key])) fail("conflict_identity_mismatch");
      records.set(r.conflictId, { ...prior, createdAt: Math.min(prior.createdAt, r.createdAt), resolvedAt: Math.max(prior.resolvedAt, r.resolvedAt) });
    } else records.set(r.conflictId, s.clone(r));
  }
  return conflictSet(noteId, [...records.values()]);
}
function openConflicts(value) {
  return value.records.filter((r) => r.resolvedAt === 0).sort((a, b) => b.createdAt - a.createdAt || (a.conflictId < b.conflictId ? -1 : a.conflictId > b.conflictId ? 1 : 0));
}
function conflictTexts(value) {
  return value.records.flatMap((r) => [r.baseMarkdown, r.localMarkdown, r.remoteMarkdown]);
}
