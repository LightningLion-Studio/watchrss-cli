// Local v2-rc6 adapter, ported against the frozen shared contracts.
const p = require("./primitives");
const {
  fail,
  exact,
  d64,
  uint,
  hexBytes,
  base64url,
  scope,
  objectOid,
  nextD64
} = p;
function sorted(xs, max, check) {
  if (!Array.isArray(xs) || xs.length > max) fail("invalid_schema");
  let previous;
  for (const x of xs) {
    check(x);
    if (previous !== void 0 && previous >= x) fail("invalid_schema");
    previous = x;
  }
}
function commitBody(b) {
  exact(b, ["version", "scope", "authorDeviceId", "deviceSequence", "previousOwnCommit", "mergedParents", "treeRoot", "requiredFeatures", "createdAtMillis", "observedRefs", "indexComplete", "accountParent", "rollbackGeneration", "operation"]);
  if (b.version !== 2 || b.indexComplete !== true) fail("invalid_schema");
  scope(b.scope);
  hexBytes(b.authorDeviceId, 16);
  if (d64(b.deviceSequence) < 1n) fail("invalid_schema");
  d64(b.rollbackGeneration);
  uint(b.createdAtMillis);
  objectOid(b.treeRoot, "tree");
  objectOid(b.previousOwnCommit, "commit", true);
  objectOid(b.accountParent, "commit", true);
  sorted(b.mergedParents, 64, x => {
    objectOid(x, "commit");
    if (x === b.previousOwnCommit) fail("invalid_schema");
  });
  sorted(b.requiredFeatures, 32, x => {
    if (typeof x !== "string" || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(x)) fail("invalid_schema");
  });
  if (!Array.isArray(b.observedRefs) || b.observedRefs.length > 64) fail("invalid_schema");
  let prev = "";
  for (const r of b.observedRefs) {
    exact(r, ["deviceId", "commitOid", "refRevision"]);
    hexBytes(r.deviceId, 16);
    objectOid(r.commitOid, "commit");
    if (d64(r.refRevision) < 1n || r.deviceId <= prev) fail("invalid_schema");
    prev = r.deviceId;
  }
  exact(b.operation, ["kind", "rollbackTarget", "resolvesGeneration"]);
  const op = b.operation;
  if (op.kind === "normal") {
    if (op.rollbackTarget !== null || op.resolvesGeneration !== null) fail("invalid_schema");
  } else if (op.kind === "rollback") {
    objectOid(op.rollbackTarget, "commit");
    if (op.resolvesGeneration !== null || d64(b.rollbackGeneration) < 1n) fail("invalid_schema");
  } else if (["resolve-local", "resolve-merge"].includes(op.kind)) {
    if (op.rollbackTarget !== null || d64(op.resolvesGeneration) < 1n || op.resolvesGeneration !== b.rollbackGeneration) fail("invalid_schema");
  } else fail("invalid_schema");
}
function deviceRefs(refs){
  if(!Array.isArray(refs)||refs.length>64)fail('invalid_schema');let previous='';
  for(const r of refs){exact(r,['deviceId','commitOid','refRevision']);hexBytes(r.deviceId,16);objectOid(r.commitOid,'commit');if(d64(r.refRevision)<1n||r.deviceId<=previous)fail('invalid_schema');previous=r.deviceId;}
}
module.exports = {
  own:p.own,
  clone:p.clone,
  utf8:p.utf8,
  fail,
  exact,
  d64,
  uint,
  hexBytes,
  base64url,
  scope,
  objectOid,
  nextD64,
  commitBody,
  deviceRefs
};

// Local authorization records: inspect descriptors before reading any value.
function capture(value){
  try{
    const keys=['stateVersion','accountOid','accountRevision','generation','localChangeRevision'];
    if(!value||Object.getPrototypeOf(value)!==Object.prototype||!Object.isFrozen(value))throw Error();
    const own=Reflect.ownKeys(value);
    if(own.length!==5||own.some(k=>typeof k!=='string'||!keys.includes(k)))throw Error();
    for(const k of keys){const d=Object.getOwnPropertyDescriptor(value,k);if(!d||!p.own(d,'value')||d.enumerable!==true)throw Error();}
    d64(value.stateVersion);objectOid(value.accountOid,'commit');d64(value.accountRevision);d64(value.generation);d64(value.localChangeRevision);
  }catch{fail('choice_stale');}
  return value;
}
module.exports.capture=capture;
