// Independent P1 shadow journal. No business apply or external ACK.
const p=require('./primitives'),s=require('./schema'),c=p;
const {appendRecovery,recoveryDelta,purgeRecoveryState}=require('./choices');
let ChoiceJournal = /*#__PURE__*/function () {
  function ChoiceJournal(saved) {
    this.state = p.mergeData({
      stateVersion: "0"
    }, p.clone(saved));
  }
  /** One atomic store replacement represents an SQL txn / recovered journal pointer. */
  var _proto2 = ChoiceJournal.prototype;
  _proto2.commit = function commit(next, crash, expectedLocalRevision) {
    const expected = next.stateVersion,
      version = s.nextD64(expected);
    if (crash) crash();
    if (this.state.stateVersion !== expected || expectedLocalRevision !== void 0 && this.state.localChangeRevision !== expectedLocalRevision) throw Error("choice_stale");
    next.stateVersion = version;
    this.state = p.clone(next);
  };
  _proto2.checkCloudChoice=function(capture){require('./state').ProjectionAdapter.prototype.checkCloudChoice.call(this,capture);const pending=this.state.pendingChoice;if(pending.accountOid!==capture.accountOid||pending.revision!==capture.accountRevision)throw Error('choice_stale');};
  _proto2.captureChoice=function(window){return require('./state').ProjectionAdapter.prototype.captureLegacyChoice.call(this,window);};
  _proto2.observe = function observe(window) {
    const next = p.clone(this.state),
      dirty = next.edits.length > 0;
    if (BigInt(window.generation) < BigInt(next.lastSeen)) return {
      error: "replay_detected"
    };
    if (next.pendingChoice || dirty && BigInt(next.editBase.generation) < BigInt(window.generation)) {
      next.pendingChoice = {
        accountOid: window.oid,
        revision: window.revision,
        generation: window.generation,
        selectedLocalChangeRevision: next.localChangeRevision
      };
    }
    next.account=p.clone(window);next.rollbackGeneration=window.generation;next.lastSeenAccountRevision=window.revision;
    next.lastSeen = window.generation;
    next.lastSeenAccountOid = window.oid;
    this.commit(next);
    return next.pendingChoice ? "awaiting-user" : "normal";
  };
  _proto2.edit = function edit(value) {
    const next = p.clone(this.state);
    if (s.d64(next.localChangeRevision) === 18446744073709551615n) throw Error("counter_exhausted");
    next.localChangeRevision = (s.d64(next.localChangeRevision) + 1n).toString();
    next.edits.push({
      revision: next.localChangeRevision,
      value
    });
    this.commit(next);
  };
  _proto2.applyCloud = function applyCloud(confirmedWindow, selectedLocalChangeRevision, cloud, now, keyHex, backupEnabled = true, crash) {
    try{this.checkCloudChoice(confirmedWindow);}catch(_){return {error:'choice_stale',localEditsRetained:true};}
    const selected=confirmedWindow,p2=this.state.pendingChoice;
    if(selected.localChangeRevision!==selectedLocalChangeRevision)return {error:'choice_stale',localEditsRetained:true};
    const next = p.clone(this.state);
    if (backupEnabled && next.recoveryBodyClosuresReady === false) return {
      error: "closure_incomplete",
      localEditsRetained: true
    };
    if (backupEnabled && next.recoveryQuotaAvailable === false) return {
      error: "quota_exceeded",
      localEditsRetained: true
    };
    if (backupEnabled) appendRecovery(next, recoveryDelta(next, cloud), {
      createdAtMillis: now,
      expiresAtMillis: now + 6048e5,
      localChangeRevision: selectedLocalChangeRevision,
      accountOid: p2.accountOid
    }, keyHex);
    next.local = p.clone(cloud);
    next.edits = [];
    next.editBase = {
      generation: p2.generation,
      accountOid: p2.accountOid
    };
    next.applied = {
      oid: p2.accountOid,
      revision: p2.revision,
      generation: p2.generation
    };
    next.activeGeneration = p2.accountOid;
    next.pendingChoice = null;
    try {
      this.commit(next,()=>{if(crash)crash();this.checkCloudChoice(selected);},selectedLocalChangeRevision);
    } catch (e) {
      if (e.message === "choice_stale") return {
        error: "choice_stale",
        localEditsRetained: true
      };
      throw e;
    }
    return {
      applied: true,
      recoveryCopies: next.recovery?.length ?? 0
    };
  };
  _proto2.purgeRecovery = function purgeRecovery(now, hook) {
    const next = p.clone(this.state);
    purgeRecoveryState(next, now);
    this.commit(next, hook);
  };
  return ChoiceJournal;
}();


module.exports={ChoiceJournal};
