'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');

const root = path.resolve(__dirname, '..');
const files = ['config.js'];
for (const dir of ['bin', 'lib', 'scripts', 'test', 'vendor']) {
  for (const file of fs.readdirSync(path.join(root, dir), {recursive: true})) {
    if (/\.(?:cjs|mjs|js)$/.test(file)) files.push(path.join(dir, file));
  }
}

for (const file of files) {
  execFileSync(process.execPath, ['--check', path.join(root, file)], {stdio: 'inherit'});
}
console.log(`Node syntax checked for ${files.length} files`);
