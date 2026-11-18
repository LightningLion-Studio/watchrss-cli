'use strict';
// Register owned resources before yielding. Late registrations are destroyed
// immediately, so cancellation cannot leave a partially opened runtime alive.
class Lifecycle {
  #closed = false;
  #cleanups = new Set();
  add(cleanup) {
    if (this.#closed) cleanup(); else this.#cleanups.add(cleanup);
    return () => this.#cleanups.delete(cleanup);
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    const cleanups = [...this.#cleanups].reverse(); this.#cleanups.clear();
    let failure;
    for (const cleanup of cleanups) { try { cleanup(); } catch (error) { failure ||= error; } }
    if (failure) throw failure;
  }
}
module.exports = {Lifecycle};
