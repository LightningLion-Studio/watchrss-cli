// All methods below mutate a derived P1 snapshot only; applied is NOT an external ACK.
// Local v2-rc6 adapter, ported against the frozen shared contracts.
const legacyMergePlans=new WeakMap();
const freezeData=value=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freezeData(child);Object.freeze(value);}return value;};
const digest=value=>require('./primitives').hash(require('./primitives').jb(value));
const p = require("./primitives"),
  s = require("./schema"),
  c = p;
const {
  appendRecovery,
  recoveryDelta,
  purgeRecoveryState
} = require("./choices");
function affectedSet(before, target, complete = true) {
  if (!complete) return null;
  for (const graph of [before, target]) for (const row of Object.values(graph)) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    if (p.own(row, "dependencies")) {
      if (!Array.isArray(row.dependencies)) return null;
      for (const dep of row.dependencies) if (typeof dep !== "string" || !dep.length) return null;
    }
  }
  const result = /* @__PURE__ */new Set(),
    pending = [];
  for (const id of /* @__PURE__ */new Set([...Object.keys(before), ...Object.keys(target)])) if (p.own(before, id) !== p.own(target, id) || c.canonical(before[id] ?? null) !== c.canonical(target[id] ?? null)) pending.push(id);
  while (pending.length) {
    const id = pending.pop();
    if (result.has(id)) continue;
    if (!p.own(before, id) && !p.own(target, id)) return null;
    result.add(id);
    for (const graph of [before, target]) {
      if (!p.own(graph, id)) continue;
      const row = graph[id];
      if (!row || typeof row !== "object" || Array.isArray(row) || row.authenticated === false || row.dependenciesComplete === false) return null;
      const deps = p.own(row, "dependencies") ? row.dependencies : [];
      if (!Array.isArray(deps) || deps.some(x => typeof x !== "string" || !x.length)) return null;
      for (const dep of deps) if (!result.has(dep)) pending.push(dep);
    }
  }
  return [...result].sort();
}
function currentAccount(state) {
  try {
    const account = state.account;
    s.exact(account, ["oid", "revision", "generation"]);
    s.objectOid(account.oid, "commit");
    if (s.d64(account.revision) < 1n) throw Error();
    s.d64(account.generation);
    s.d64(state.rollbackGeneration);
    s.d64(state.localChangeRevision);
    if (account.generation !== state.rollbackGeneration) throw Error();
    for (const [name, value] of [["lastSeenAccountOid", account.oid], ["lastSeenAccountRevision", account.revision], ["lastSeen", account.generation]]) if (p.own(state, name) && state[name] !== value) throw Error();
    return account;
  } catch {
    throw Error("choice_stale");
  }
}
const legacyStream = (peer, version) => p.canonical([peer, version]);
const legacyKey = (peer, version, cursor) => p.canonical([peer, version, cursor]);
function refreshPending(next) {
  const keys = Object.keys(next.legacyInbox).filter(key => next.legacyInbox[key].route === "pendingChoice" && !next.legacyInbox[key].applied),
    prior = next.pendingChoice;
  next.pendingChoice = keys.length ? p.mergeData({
    generation: next.rollbackGeneration,
    inboxKeys: keys
  }, prior && p.own(prior, "capture") ? {
    capture: prior.capture
  } : {}) : null;
}
function advanceApplied(next, peer) {
  const queue = next.legacyQueues[peer] ?? [];
  let at = next.legacyAckIndex[peer] ?? 0;
  while (at < queue.length && next.legacyInbox[queue[at]].applied) {
    next.applied[peer] = next.legacyInbox[queue[at]].cursor;
    at++;
  }
  next.legacyAckIndex[peer] = at;
}
let ProjectionAdapter = /*#__PURE__*/function () {
  function ProjectionAdapter(saved = {}) {
    legacyMergePlans.set(this,new WeakMap());
    var _a, _b;
    this.state = p.mergeData({
      stateVersion: "0",
      revision: "0",
      localChangeRevision: "0",
      rollbackGeneration: "0",
      edits: [],
      identityMap: {},
      log: [],
      scan: {
        R0: "0",
        R1: null,
        page: 0
      },
      legacyInbox: {},
      legacyQueues: {},
      legacyAckIndex: {},
      received: {},
      applied: {},
      pendingChoice: null,
      rows: {}
    }, p.clone(saved));
    for (const [key, entry] of Object.entries(this.state.legacyInbox)) {
      const queue = (_a = this.state.legacyQueues)[_b = entry.peer] ?? (_a[_b] = []);
      if (!queue.includes(key)) queue.push(key);
    }
    refreshPending(this.state);
  }
  var _proto = ProjectionAdapter.prototype;
  _proto.txn = function txn(fn, hook) {
    const next = p.clone(this.state),
      version = next.stateVersion,
      following = s.nextD64(version);
    const result = fn(next);
    if (hook) hook();
    if (this.state.stateVersion !== version) throw Error("choice_stale");
    next.stateVersion = following;
    this.state = next;
    return result;
  };
  _proto.finishScan = function finishScan(R1, hook) {
    return this.txn(next => {
      s.d64(R1);
      if (s.d64(R1) < s.d64(next.scan.R0)) throw Error("invalid_schema");
      next.scan.R1 = R1;
    }, hook);
  };
  _proto.receiveLegacy = function receiveLegacy(input, affected, cloudEnabled = true, hook) {
    if (![13, 14].includes(input.version) || typeof input.peer !== 'string' || !input.peer || typeof input.cursor !== 'string' || !input.cursor || !input.body || Object.getPrototypeOf(input.body) !== Object.prototype) throw Error('invalid_schema');
    const removed = input.removedEntityKeys ?? [],
      bodyRefsByEntity = input.bodyRefsByEntity ?? {},
      captured = [... /* @__PURE__ */new Set([...Object.keys(input.body), ...removed])].sort();
    if (!Array.isArray(removed) || !Array.isArray(input.entityKeys) || c.canonical([...new Set(input.entityKeys)].sort()) !== c.canonical(captured) || removed.some(id => p.own(input.body, id))) throw Error("invalid_schema");
    const intent = {
        body: input.body,
        entityKeys: captured,
        removedEntityKeys: removed,
        bodyRefsByEntity
      },
      hash = p.hash(c.jb(intent)),
      key = legacyKey(input.peer, input.version, input.cursor);
    return this.txn(next => {
      var _a, _b;
      const prior = next.legacyInbox[key];
      if (prior) {
        if (prior.hash !== hash) throw Error("idempotency_conflict");
        return {
          route: prior.route,
          applied: prior.applied
        };
      }
      next.localChangeRevision=s.nextD64(next.localChangeRevision);next.log.push({revision:next.localChangeRevision,inboxKey:key,entityKeys:captured});
      const route = cloudEnabled && next.rollbackKnown && (affected === null || captured.some(k => affected.includes(k))) ? "pendingChoice" : "normal";
      next.legacyInbox[key] = p.mergeData({
        hash
      }, p.clone(intent), {
        peer: legacyStream(input.peer, input.version),
        cursor: input.cursor,
        route,
        applied: false
      });
      const queue = (_a = next.legacyQueues)[_b = legacyStream(input.peer, input.version)] ?? (_a[_b] = []);
      queue.push(key);
      next.received[legacyStream(input.peer, input.version)] = input.cursor;
      if (route === "pendingChoice") {
        refreshPending(next);
        return {
          route,
          applied: false
        };
      }
      next.rows = p.mergeData({}, next.rows, p.clone(input.body));
      for (const id of removed) delete next.rows[id];
      next.legacyInbox[key].applied = true;
      advanceApplied(next, legacyStream(input.peer, input.version));
      return {
        route: cloudEnabled ? "normal" : "legacy-only",
        applied: true
      };
    }, hook);
  };
  // rc6c instance-owned planning proof.
_proto.legacyMergeInput = function legacyMergeInput(key) {
    const state = this.state, account = currentAccount(state), entry = state.legacyInbox[key];
    if (!entry || entry.applied || entry.route !== "pendingChoice" || !state.pendingChoice?.inboxKeys.includes(key)) throw Error("merge_not_safe");
    if (!entry.body || Object.getPrototypeOf(entry.body) !== Object.prototype || digest({ body: entry.body, entityKeys: entry.entityKeys, removedEntityKeys: entry.removedEntityKeys ?? [], bodyRefsByEntity: entry.bodyRefsByEntity ?? {} }) !== entry.hash) throw Error("merge_not_safe");
    let supported = true;
    try {
      s.exact(state.editBase, ["accountOid", "generation"]);
      s.objectOid(state.editBase.accountOid, "commit");
      s.d64(state.editBase.generation);
    } catch {
      throw Error("merge_not_safe");
    }
    if (state.editBase.generation !== account.generation || (entry.removedEntityKeys ?? []).length) supported = false;
    const plain = (row) => {
      if (!row || Object.getPrototypeOf(row) !== Object.prototype) throw Error("merge_not_safe");
      const copy = { ...row };
      delete copy.noteConflicts;
      return copy;
    };
    const local = p.clone(state.rows), cloud = p.clone(state.rows);
    for (const [id, incoming] of Object.entries(entry.body ?? {})) {
      if (!incoming || Object.getPrototypeOf(incoming) !== Object.prototype) {
        supported = false;
        cloud[id] = p.clone(incoming);
        continue;
      }
      if (!p.own(local, id) || c.canonical(plain(local[id])) !== c.canonical(plain(incoming))) supported = false;
      if (p.own(incoming, "noteConflicts")) {
        if (!p.own(local[id] ?? {}, "noteConflicts") || !incoming.noteConflicts || !Array.isArray(incoming.noteConflicts.records) || incoming.noteConflicts.records.length) supported = false;
      }
      cloud[id] = p.clone(incoming);
    }
    return { base: p.clone(local), local, cloud, ops: [], noteConflictGenerations: { base: account.generation, local: account.generation, cloud: account.generation }, unsupported: !supported };
  }
  /** A plan is an opaque, instance-owned immutable handle, never a persisted flag. */;
_proto.planLegacyMerge = function planLegacyMerge(key) {
    const account = currentAccount(this.state), capture = this.captureLegacyChoice(account);
    this.checkCloudChoice(capture, key);
    const input = this.legacyMergeInput(key), plan = require("./planner").canMerge(input);
    if (!plan.canMerge || c.canonical(plan.tree) !== c.canonical(input.local)) throw Error("merge_not_safe");
    const sourceHash = digest(this.state), snapshotsHash = digest(input), candidateHash = digest(plan.tree);
    const proof = Object.freeze({ kind: "legacy-merge.v1", inboxKey: key, capture, sourceHash, snapshotsHash, candidateHash });
    legacyMergePlans.get(this).set(proof, freezeData({ key, capture, sourceHash, input: p.clone(input), candidate: p.clone(plan.tree), snapshotsHash, candidateHash }));
    return proof;
  };
_proto.checkLegacyMergePlan = function checkLegacyMergePlan(key, proof) {
    const record = proof && typeof proof === "object" ? legacyMergePlans.get(this).get(proof) : void 0;
    if (!record || record.key !== key) throw Error("choice_stale");
    this.checkCloudChoice(record.capture, key);
    if (digest(this.state) !== record.sourceHash || digest(this.legacyMergeInput(key)) !== record.snapshotsHash) throw Error("choice_stale");
    const checked = require("./planner").canMerge(record.input);
    if (!checked.canMerge || digest(checked.tree) !== record.candidateHash || digest(record.candidate) !== record.candidateHash) throw Error("merge_not_safe");
    return record;
  };
_proto.resolveLegacyMerge = function resolveLegacyMerge(key, proof, hook) {
    const plan = this.checkLegacyMergePlan(key, proof);
    const result = this.txn((next) => {
      next.rows = p.clone(plan.candidate);
      const entry = next.legacyInbox[key];
      entry.applied = true;
      entry.route = "resolve-merge";
      advanceApplied(next, entry.peer);
      refreshPending(next);
      return { operation: entry.route, applied: true };
    }, () => {
      if (hook) hook();
      this.checkLegacyMergePlan(key, proof);
    });
    legacyMergePlans.get(this).delete(proof);
    return result;
  };
_proto.resolveLegacy = function resolveLegacy(key, choice, hook) {
    if (choice === "merge") return this.resolveLegacyMerge(key, this.planLegacyMerge(key), hook);
    return this.txn((next) => {
      const entry = next.legacyInbox[key];
      if (!entry || entry.applied || !next.pendingChoice?.inboxKeys.includes(key) || entry.route !== "pendingChoice") throw Error("invalid_schema");
      if (choice === "cloud") throw Error("choice_requires_recovery");
      if (choice !== "local") throw Error("invalid_schema");
      next.rows = { ...next.rows, ...p.clone(entry.body) };
      for (const id of entry.removedEntityKeys ?? []) delete next.rows[id];
      entry.applied = true;
      entry.route = "resolve-" + choice;
      advanceApplied(next, entry.peer);
      refreshPending(next);
      return { operation: entry.route, applied: true };
    }, hook);
  };
  /** UI callers must pass this full immutable capture back; it never writes or refreshes state. */;
  _proto.captureLegacyChoice = function captureLegacyChoice(window) {
    currentAccount(this.state);
    const capture = Object.freeze({
      stateVersion: this.state.stateVersion,
      accountOid: window?.oid,
      accountRevision: window?.revision,
      generation: window?.generation,
      localChangeRevision: this.state.localChangeRevision
    });
    this.checkCloudChoice(capture);
    return capture;
  };
  _proto.checkCloudChoice = function checkCloudChoice(capture, key) {
    const state = this.state,
      account = currentAccount(state),
      p2 = state.pendingChoice;
    try {
      s.capture(capture);
    } catch {
      throw Error("choice_stale");
    }
    if (!p2 || capture.stateVersion !== state.stateVersion || capture.localChangeRevision !== state.localChangeRevision || capture.generation !== account.generation || capture.generation !== p2.generation || capture.accountOid !== account.oid || capture.accountRevision !== account.revision || key !== void 0 && (!p2.inboxKeys.includes(key) || state.legacyInbox[key]?.route !== "pendingChoice")) throw Error("choice_stale");
  };
  _proto.resolveLegacyCloud = function resolveLegacyCloud(key, cloud, selected, now, keyHex, enabled = true, hook) {
    this.checkCloudChoice(selected, key);
    const capture = Object.freeze(p.clone(selected));
    return this.txn(next => {
      const entry = next.legacyInbox[key];
      if (!entry || entry.applied || !next.editBase) throw Error("invalid_schema");
      const local = p.mergeData({}, next.rows, p.clone(entry.body));
      for (const id of entry.removedEntityKeys ?? []) delete local[id];
      const delta = recoveryDelta({
        local,
        editBase: next.editBase,
        bodyRefsByEntity: entry.bodyRefsByEntity
      }, cloud, entry.entityKeys);
      if (enabled) {
        if (next.recoveryBodyClosuresReady === false) throw Error("closure_incomplete");
        if (next.recoveryQuotaAvailable === false) throw Error("quota_exceeded");
        for (const oid of delta.bodyRefs) if (!/^(recipe|blob):sha256:[a-f0-9]{64}$/.test(oid)) throw Error("closure_incomplete");
        for (const change of delta.changes) if (change.kind === "set" && change.value?.recipeOid && !delta.bodyRefs.includes(change.value.recipeOid)) throw Error("closure_incomplete");
        appendRecovery(next, delta, {
          createdAtMillis: now,
          expiresAtMillis: now + 6048e5,
          localChangeRevision: capture.localChangeRevision,
          accountOid: capture.accountOid
        }, keyHex);
      }
      entry.body = null;
      entry.route = "discarded-for-cloud";
      refreshPending(next);
      return {
        operation: null,
        applied: false
      };
    }, () => {
      if (hook) hook();
      this.checkCloudChoice(capture, key);
    });
  };
  _proto.purgeRecovery = function purgeRecovery(now, hook) {
    return this.txn(next => purgeRecoveryState(next, now), hook);
  };
  return ProjectionAdapter;
}();
module.exports = {
  ProjectionAdapter,
  affectedSet,
  legacyKey,
  legacyStream
};
