'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watchrss-config-test-'));
process.env.WATCHRSS_HOME = root;
delete process.env.WATCHRSS_URL;
delete process.env.WATCHRSS_ANON_KEY;

const configPath = require.resolve('../config');
const config = require(configPath);
const {request} = require('../lib/http');
const storage = require('../lib/storage');
const product = require('../lib/sync-objects-product');
const account = require('../lib/account');

test.after(() => fs.rmSync(root, {recursive: true, force: true}));

test('Sync v2 defaults to enabled in config and product', async t => {
  assert.equal(config.syncV2, true);
  const getSession = t.mock.method(account, 'getUsableSession', () => null);
  await assert.rejects(product.start(undefined), {code: 'authentication_required'});
  assert.equal(getSession.mock.callCount(), 1);
});

test('an explicit syncV2 false disables config and product', async t => {
  storage.writeJSON('config.json', {syncV2: false});
  delete require.cache[configPath];
  t.after(() => {
    storage.deleteFile('config.json');
    delete require.cache[configPath];
  });
  assert.equal(require(configPath).syncV2, false);
  const getSession = t.mock.method(account, 'getUsableSession', () => {
    throw new Error('disabled Sync v2 must not look up a usable session');
  });
  assert.deepEqual(await product.start(undefined), {enabled: false});
  assert.equal(getSession.mock.callCount(), 0);
});

test('unconfigured requests fail without calling fetch', async () => {
  const fetch = global.fetch;
  const config = require(configPath);
  let calls = 0;
  global.fetch = () => { calls++; throw new Error('unexpected fetch'); };
  try {
    assert.equal(config.backendBaseUrl, '');
    assert.equal(config.supabaseAnonKey, '');
    await assert.rejects(request({path: '/functions/v1/cloud/bootstrap'}), {code: 'backend_not_configured'});

    config.backendBaseUrl = 'https://example.invalid';
    await assert.rejects(request({path: '/functions/v1/cloud/bootstrap'}), {code: 'backend_not_configured'});

    config.backendBaseUrl = '';
    config.supabaseAnonKey = 'synthetic-test-key';
    await assert.rejects(request({path: '/functions/v1/cloud/bootstrap'}), {code: 'backend_not_configured'});
    assert.equal(calls, 0);
  } finally {
    config.backendBaseUrl = '';
    config.supabaseAnonKey = '';
    global.fetch = fetch;
  }
});
