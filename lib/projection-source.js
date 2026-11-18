'use strict';
const fs = require('node:fs/promises'), path = require('node:path');
const {FileSource} = require('./sync-v2/source');
const p = require('./sync-v2/primitives');
function fileSource({root, mode, files, revision = '0'}) {
  if (!['hybrid', 'cloud'].includes(mode) || !Array.isArray(files)) p.fail('invalid_schema');
  const base = path.resolve(root);
  async function resolve(file) {
    const actual = await fs.realpath(file), owner = await fs.realpath(base), relative = path.relative(owner, actual);
    if (!relative || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || /^modes\/(hybrid|cloud)\//.test(relative) && !relative.startsWith('modes/' + mode + '/')) p.fail('cloud_scope_changed');
    return actual;
  }
  return new FileSource({files, revision,
    stat: async file => { const value = await fs.stat(await resolve(file), {bigint: true}); return {size: p.uint(Number(value.size)), mtime: value.mtimeNs.toString(), inode: value.ino.toString()}; },
    readChunk: async (file, position, length) => {
      const handle = await fs.open(await resolve(file), 'r');
      try { const out = Buffer.alloc(length), value = await handle.read(out, 0, length, position); return new Uint8Array(out.subarray(0, value.bytesRead)); }
      finally { await handle.close(); }
    }
  });
}
module.exports = {fileSource};
