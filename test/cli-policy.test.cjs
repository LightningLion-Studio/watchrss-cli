'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {spawnSync} = require('node:child_process');
process.env.WATCHRSS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wrss-p1-refusal-'));
const policy = require('../lib/cli-policy'), http = require('../lib/http'), access = require('../lib/appaccess');
test.after(() => fs.rmSync(process.env.WATCHRSS_HOME, {recursive: true, force: true}));
test('P1 key commit/commitments/rotate and repo-init reject before credential issuance or transport', async () => {
  const native = global.fetch;
  global.fetch = () => assert.fail('forbidden transport');
  try {
    for (const suffix of ['keys/commit', 'keys/commitments', 'keys/rotate', 'sync-objects/v2/repo/init', 'repo/init']) {
      for (const method of ['POST', 'PUT', 'DELETE', 'post']) {
        const options = {method, path: '/functions/v1/cloud/' + suffix, body: {platform: 'mini'}, extraHeaders: {'x-watchrss-platform': 'android'}};
        assert.throws(() => policy.assertRequest(options), {code: 'key_migration_phone_required'});
        await assert.rejects(access.request(options), {code: 'key_migration_phone_required'});
        await assert.rejects(http.request(options), {code: 'key_migration_phone_required'});
      }
    }
    for (const route of ['/functions/v1/cloud/keys/rotate/?test=1', '/functions/v1/cloud/keys/%63ommitments', '/functions/v1/cloud/repo/init', '/functions/v1/cloud/keys/unused/../rotate', '/functions/v1/cloud/keys/unused/%2e%2e/rotate']) {
      assert.throws(() => policy.assertRequest({method: 'POST', path: route}), {code: 'key_migration_phone_required'});
      assert.throws(() => policy.assertRequest({method: 'POST', path: 'https://synthetic.invalid' + route, useBaseUrl: false}), {code: 'key_migration_phone_required'});
    }
    assert.deepEqual(fs.readdirSync(process.env.WATCHRSS_HOME), []);
  } finally { global.fetch = native; }
});
test('P1 native policy retains descriptor/key reads and existing non-key writes', () => {
  for (const suffix of ['repo/descriptor', 'keys/commitments']) policy.assertRequest({method: 'GET', path: '/functions/v1/cloud/' + suffix});
  policy.assertRequest({method: 'POST', path: '/functions/v1/cloud/records'});
});
test('P1 forbidden CLI key and repo commands reject without login, key files or requests', () => {
  for (const mode of ['hybrid', 'cloud']) for (const args of [['keys', 'init'], ['keys', 'commit'], ['keys', 'rotate'], ['repo', 'init']]) {
    const run = spawnSync(process.execPath, [path.join(__dirname, '../bin/watchrss.cjs'), '--mode', mode, ...args], {env: {...process.env, WATCHRSS_URL: 'http://127.0.0.1:1'}, encoding: 'utf8'});
    assert.equal(run.status, 1, run.stdout);
    assert.equal(JSON.parse(run.stdout).error.code, 'key_migration_phone_required');
    assert(!run.stdout.includes('wrc_'));
  }
  assert.deepEqual(fs.readdirSync(process.env.WATCHRSS_HOME), []);
});
