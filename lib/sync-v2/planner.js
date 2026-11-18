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
  canMerge: () => canMerge
});
module.exports = __toCommonJS(stdin_exports);
const p = require("./primitives"), strict = require("./schema"), noteConflicts = require("./note-conflict-set");
const { canonical } = p;
const { markdown, mergeBook } = require("./business");
function canMerge(input) {
  if (input.unsupported) return { canMerge: false, reason: "unsupported_feature" };
  if (input.spaceAvailable === false) return { canMerge: false, reason: "storage_pressure" };
  const cloud = p.clone(input.cloud), base = input.base, local = input.local;
  const no = (reason) => ({ canMerge: false, reason });
  const incidents = /* @__PURE__ */ new Map();
  const allIds = /* @__PURE__ */ new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(cloud)]);
  for (const id of allIds) {
    const rows = [base[id], local[id], cloud[id]], present = rows.filter((row) => row && p.own(row, "noteConflicts"));
    if (!present.length) continue;
    const noteId = present[0].identity;
    if (rows.some((row) => row && row.identity !== noteId)) return no("identity_conflict");
    try {
      for (const row of present) {
        if (row.identity !== noteId) throw Error();
        noteConflicts.validateSet(noteId, row.noteConflicts);
      }
    } catch {
      return no("unsupported_feature");
    }
    if (present.some((row) => noteConflicts.openConflicts(row.noteConflicts).length)) return no("note_conflict");
    if (present.some((row) => row.noteConflicts.records.length)) {
      try {
        strict.exact(input.noteConflictGenerations, ["base", "local", "cloud"]);
        for (const generation of Object.values(input.noteConflictGenerations)) strict.d64(generation);
      } catch {
        return no("missing_base");
      }
      const g = input.noteConflictGenerations;
      if (g.base !== g.local || g.local !== g.cloud) return no("note_conflict");
    }
    try {
      let union = noteConflicts.conflictSet(noteId, []);
      for (const row of present) union = noteConflicts.mergeConflicts(noteId, union, row.noteConflicts);
      incidents.set(id, union);
    } catch {
      return no("identity_conflict");
    }
  }
  const withoutIncidents = (row) => {
    const copy = { ...row };
    delete copy.noteConflicts;
    return copy;
  };
  for (const op of input.ops) {
    const id = op.id, b = base[id], l = local[id], c = cloud[id];
    if (!["create", "update", "delete", "explicit-restore"].includes(op.kind)) return no("unsupported_feature");
    if (!op.complete) return no("missing_content");
    if (op.kind === "create") {
      if (!l) return no("missing_content");
      if (c && canonical(withoutIncidents(c)) !== canonical(withoutIncidents(l))) return no("identity_conflict");
      cloud[id] = p.clone(l);
      continue;
    }
    if (!b) return no("missing_base");
    if (op.kind === "explicit-restore") {
      if (!l || !l.lifecycle || !c || !c.bookId) return no("delete_edit_conflict");
      if (l.lifecycle.generation <= (b.lifecycle?.generation ?? 0)) return no("delete_edit_conflict");
      try {
        cloud[id] = mergeBook(c, l);
      } catch {
        return no("identity_conflict");
      }
      continue;
    }
    if (!c || c.deleted) {
      if (op.kind === "delete") continue;
      return no("delete_edit_conflict");
    }
    if (op.kind === "delete") {
      if (canonical(c) !== canonical(b)) return no("delete_edit_conflict");
      cloud[id] = { ...c, deleted: true };
      continue;
    }
    if (!l) return no("missing_content");
    if (c.identity !== b.identity || l.identity !== b.identity) return no("identity_conflict");
    for (const field of op.fields) {
      if (field === "noteConflicts") continue;
      if (!(field in b) || !(field in l)) return no("missing_base");
      if (field === "markdown") {
        const result = markdown(b[field], l[field], c[field]);
        if ("conflict" in result) return no("note_conflict");
        cloud[id][field] = result.markdown;
      } else if (canonical(c[field]) === canonical(b[field]) || canonical(c[field]) === canonical(l[field])) cloud[id][field] = l[field];
      else return no("identity_conflict");
    }
  }
  for (const [id, records] of incidents) {
    if (!cloud[id]) {
      if (records.records.length) return no("missing_content");
      continue;
    }
    cloud[id].noteConflicts = records;
  }
  return { canMerge: true, tree: cloud };
}

function resolveChoice(input){
 if(!['cloud','local','merge'].includes(input.choice))return {error:'invalid_schema'};
 if(input.selectedLocalChangeRevision!==undefined&&input.selectedLocalChangeRevision!==input.localChangeRevision)return {error:'choice_stale',localEditsRetained:true};
 if(input.expectedRevision!==input.currentRevision||input.expectedGeneration!==input.currentGeneration)return {error:'choice_stale',localEditsRetained:true};
 if(input.choice==='cloud')return {commit:null,tree:input.cloud,discardEditsAfterApply:true};
 if(input.choice==='local')return {operation:'resolve-local',tree:input.local,accountParent:input.currentOid,rollbackGeneration:input.currentGeneration,resolvesGeneration:input.currentGeneration,discardEditsAfterPublish:true};
 const merged=canMerge(input.merge);if(!merged.canMerge)return {error:'merge_unavailable',reason:merged.reason,localEditsRetained:true};
 return {operation:'resolve-merge',tree:merged.tree,accountParent:input.currentOid,rollbackGeneration:input.currentGeneration,resolvesGeneration:input.currentGeneration,discardEditsAfterPublish:true};
}

module.exports.resolveChoice=resolveChoice;
