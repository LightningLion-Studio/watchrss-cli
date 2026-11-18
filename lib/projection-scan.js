'use strict';

const {LIMITS} = require('./projection-store');
const fail = code => { throw Object.assign(Error(code), {code}); };
// The caller supplies stable, already prepared pages from the future pinned
// business/protocol reader. No content reads run inside the file writer lock.
async function runWindow(store, {mode, id, binding, readPage, maxPages = 8, budgetMillis = 300000, reserveMillis = 10000, now = () => performance.now()}) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || !Number.isFinite(budgetMillis) || !Number.isFinite(reserveMillis) || reserveMillis < 0 || budgetMillis <= reserveMillis) fail('invalid_schema');
  const started = now(); let pages = 0, rows = 0;
  const result = (status, checkpoint, reasons = []) => ({status, pages, durableRowsThisWindow: rows, checkpoint, reasons});
  if (!store.enabled) return result('disabled', null);
  const initial = store.checkpoint(mode, id, binding);
  if (!initial.hit && !initial.reasons.includes('missing')) return result('checkpoint_invalidated', initial.checkpoint, initial.reasons);
  let point = initial.checkpoint;
  if (point?.position.complete) return result('complete', point);
  while (pages < maxPages && now() - started < budgetMillis - reserveMillis) {
    const before = store.read(), prior = before.modes[mode].checkpoints[id], from = prior?.position ?? null;
    // A reader may await local paging; it must bound its own page time and must
    // never prefetch ordinary cloud bodies for this P1 metadata-only driver.
    const page = await readPage({cursor: from?.cursor ?? null, limit: LIMITS.pageRows});
    if (typeof page?.done !== 'boolean' || !Number.isSafeInteger(page.rows) || page.rows < 0 || page.rows > LIMITS.pageRows) fail('invalid_schema');
    if (!page.done && (page.rows === 0 || JSON.stringify(page.nextCursor) === JSON.stringify(from?.cursor ?? null))) fail('projection_no_progress');
    // Reserve the tail for the bounded commit. Do not count an uncommitted page
    // when the reader used the remainder of this execution window.
    if (now() - started >= budgetMillis - reserveMillis) return result('paused', point);
    const to = {cursor: page.nextCursor, complete: page.done};
    store.commitPage(mode, before.stateVersion, {id, binding, from, to, parts: page.parts, rows: page.rows});
    pages++; rows += page.rows;
    point = store.checkpoint(mode, id, binding).checkpoint;
    if (page.done) return result('complete', point);
  }
  return result('paused', point);
}
module.exports = {runWindow};
