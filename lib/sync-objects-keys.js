'use strict';
const p = require('./sync-v2/primitives');
// Own only zeroable copies authenticated by the existing account key ring.
// A proxy preserves the frozen reader API and reports a missing historical
// version without replacing a key or changing any protocol bytes.
class ContentKeys {
  #closed = false;
  #keys = Object.create(null);
  constructor(userId) {
    this.userId = userId;
    try {
      this.refresh();
      if (!Object.keys(this.#keys).length) p.fail('key_unavailable');
    } catch (error) { this.close(); throw error; }
    this.values = new Proxy(this.#keys, {get: (target, version) => {
      this.check();
      if (typeof version === 'string' && /^[1-9][0-9]*$/.test(version) && !Object.hasOwn(target, version)) p.fail('key_unavailable');
      return target[version];
    }});
  }
  check() { if (this.#closed) p.fail('feature_disabled'); }
  refresh() {
    this.check(); const accountKeys = require('./cloud-keys');
    for (const version of accountKeys.versions(this.userId)) {
      const key = accountKeys.get(this.userId, version);
      if (!key) continue;
      if (this.#keys[version]) key.fill(0); else this.#keys[version] = key;
    }
  }
  get(version) { this.check(); if (p.uint(version, 4294967295) < 1) p.fail('invalid_schema'); return this.values[version]; }
  current() { this.check(); return Math.max(...Object.keys(this.#keys).map(Number)); }
  close() { for (const key of Object.values(this.#keys)) key.fill(0); this.#closed = true; }
}
module.exports = {ContentKeys};
