// Local v2-rc6 adapter, ported against the frozen shared contracts.
const p = require("./primitives");
const strict = require("./schema");
const {
  canonical,
  jb,
  oid,
  sign,
  signedMessage,
  checkSignature,
  utf8,
  lp
} = p;
function markdown(base, local, remote) {
  if (local === remote) return {
    markdown: local
  };
  if (local === base) return {
    markdown: remote
  };
  if (remote === base) return {
    markdown: local
  };
  const lines = s => s.split(/\r\n|\n|\r/),
    source = lines(base);
  const hunk = c => {
    let start = 0,
      suffix = 0;
    while (start < source.length && start < c.length && source[start] === c[start]) start++;
    while (suffix < source.length - start && suffix < c.length - start && source[source.length - 1 - suffix] === c[c.length - 1 - suffix]) suffix++;
    return {
      start,
      end: source.length - suffix,
      replacement: c.slice(start, c.length - suffix)
    };
  };
  const a = hunk(lines(local)),
    b = hunk(lines(remote));
  if (a.end > b.start && b.end > a.start) return {
    conflict: true
  };
  for (const h of [a, b].sort((x, y) => y.start - x.start)) source.splice(h.start, h.end - h.start, ...h.replacement);
  return {
    markdown: source.join("\n")
  };
}
const mergeBook=(a,b)=>require('../books').merge(a,b);
function detectRollback(seen, current, dirty, persisted = {}) {
  if (BigInt(current) < BigInt(seen)) return "replay_detected";
  if (persisted.awaitingUser || persisted.pendingChoice) return "awaiting-user";
  if (persisted.baseGeneration !== void 0 && dirty && BigInt(persisted.baseGeneration) < BigInt(current)) return "awaiting-user";
  if (BigInt(current) < BigInt(seen)) return "replay_detected";
  if (BigInt(current) > BigInt(seen)) return dirty ? "awaiting-user" : "follow-cloud";
  return "normal";
}
function progressMicros(value) {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw Error("invalid_schema");
  return Math.floor(value * 1e6 + 0.5);
}
function commit(body, key) {
  const id = oid("commit", jb(body));
  return {
    oid: id,
    canonicalBody: canonical(body),
    signature: sign(key, lp([utf8("wrss.sync.v2/commit-sign"), utf8(id)]))
  };
}
module.exports = {
  canonical,jb,
  markdown,
  mergeBook,
  detectRollback,
  progressMicros,
  validateSignedCommit:require("./trust").validateSignedCommit,
  commit
};
