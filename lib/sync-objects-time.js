'use strict';
const {performance} = require('node:perf_hooks');
const p = require('./sync-v2/primitives');
const DAY = 86400000, ROLLBACK = 300000;
class TrustedTime {
  #anchor;
  constructor({monotonic = () => performance.now()} = {}) { this.monotonic = monotonic; }
  now() {
    const tick = this.monotonic(), elapsed = this.#anchor && tick - this.#anchor.tick;
    if (!this.#anchor || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= DAY) p.fail('trusted_time_unavailable');
    return p.uint(this.#anchor.utc + Math.floor(elapsed));
  }
  estimate() {
    const elapsed = this.#anchor && this.monotonic() - this.#anchor.tick;
    if (!this.#anchor || !Number.isFinite(elapsed) || elapsed < 0) p.fail('trusted_time_unavailable');
    return p.uint(this.#anchor.utc + Math.floor(elapsed));
  }
  accept(signed, scope, publicHex) {
    // Signature, complete checkpoint schema and scope are verified before this
    // timestamp can become an anchor. Host wall time is never a trust root.
    const body = require('./sync-v2/coordinator').checkpoint(signed, scope, publicHex, signed?.body?.issuedAtMillis);
    const tick = this.monotonic();
    if (!Number.isFinite(tick) || tick < 0) p.fail('trusted_time_unavailable');
    if (this.#anchor) {
      const elapsed = tick - this.#anchor.tick;
      if (elapsed < 0 || body.issuedAtMillis < this.#anchor.utc + Math.floor(elapsed) - ROLLBACK) p.fail('trusted_time_unavailable');
    }
    this.#anchor = {utc: body.issuedAtMillis, tick};
    return this.now();
  }
  clear() { this.#anchor = undefined; }
}
module.exports = {TrustedTime};
