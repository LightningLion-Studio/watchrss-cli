'use strict';

// Local-only copy-on-write pages. Wire objects and the pinned ports do not use
// this representation. Every reference is bound to its stable logical path.
const {createHash} = require('node:crypto');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = value => Buffer.from(JSON.stringify(value));
const PAGE = 65536, CHUNK = 64;
class ProjectionPages {
  constructor(read, write, exists) { Object.assign(this, {read, write, exists}); this.cache = new Map(); this.live = new Set(); this.keyHashes = new Map(); }
  name(path) { return 'index-' + digest(Buffer.from(path)); }
  save(node, path) {
    const name = this.name(path), hash = digest(bytes(node)), old = this.cache.get(name);
    const ref = old?.hash === hash && this.exists(old.ref) ? old.ref : this.write(node, name);
    this.cache.set(name, {hash, ref}); this.live.add(ref); return ['r', name, ref];
  }
  pack(value, path = 'root') {
    if (typeof value === 'string' && Buffer.byteLength(value) > PAGE) {
      const chunks = [];
      for (let i = 0; i < value.length; i += 4096) chunks.push(this.save(['v', value.slice(i, i + 4096)], path + '/text/' + i));
      return ['s', chunks];
    }
    if (!value || typeof value !== 'object') return ['v', value];
    if (Array.isArray(value)) {
      const nodes = value.map((v, i) => this.pack(v, path + '/' + i));
      if (bytes(nodes).length <= PAGE) return ['a', nodes];
      return this.chunks(nodes, path, 0);
    }
    const rows = Object.keys(value).sort().map(key => [key, this.pack(value[key], path + '/' + key.length + ':' + key)]);
    return this.map(rows, path, 0);
  }
  chunks(nodes, path, level) {
    if (bytes(nodes).length <= PAGE) return ['a', nodes];
    const groups = [];
    for (let i = 0; i < nodes.length; i += CHUNK) groups.push(this.save(['a', nodes.slice(i, i + CHUNK)], path + '/chunks-' + level + '/' + i));
    return ['c', this.chunks(groups, path, level + 1)];
  }
  map(rows, path, depth) {
    if (rows.length <= 256 && bytes(rows).length <= PAGE) return ['o', rows];
    if (rows.length === 1) return ['o', [[rows[0][0], this.save(rows[0][1], path + '/large-value')]]];
    if (depth >= 64) throw Object.assign(Error('object_too_large'), {code: 'object_too_large'});
    const groups = [], buckets = {};
    for (const row of rows) {
      let hash = this.keyHashes.get(row[0]); if (!hash) { hash = digest(Buffer.from(row[0])); this.keyHashes.set(row[0], hash); }
      (buckets[hash[depth]] ||= []).push(row);
    }
    for (const digit of '0123456789abcdef') {
      const group = buckets[digit];
      if (group?.length) groups.push(this.save(this.map(group, path + '/bucket-' + digit, depth + 1), path + '/bucket-' + digit));
    }
    return ['m', groups];
  }
  unpack(node) {
    if (!Array.isArray(node)) throw Object.assign(Error('invalid_projection_state'), {code: 'invalid_projection_state'});
    const [kind, value, ref] = node;
    if (kind === 'v') return value;
    if (kind === 'r') {
      const page = this.read(value, ref); this.live.add(ref);
      this.cache.set(value, {ref, hash: digest(bytes(page))}); return this.unpack(page);
    }
    if (kind === 'a') return value.map(n => this.unpack(n));
    if (kind === 'c') return this.unpack(value).flat();
    if (kind === 's') return value.map(n => this.unpack(n)).join('');
    if (kind === 'o') return Object.fromEntries(value.map(([key, n]) => [key, this.unpack(n)]));
    if (kind === 'm') return Object.assign({}, ...value.map(n => this.unpack(n)));
    throw Object.assign(Error('invalid_projection_state'), {code: 'invalid_projection_state'});
  }
}
module.exports = {ProjectionPages};
