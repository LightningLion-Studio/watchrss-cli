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

const config = require('../config');
const {request} = require('../lib/http');

test.after(() => fs.rmSync(root, {recursive: true, force: true}));

test('unconfigured requests fail without calling fetch', async () => {
  const fetch = global.fetch;
  let calls = 0;
  global.fetch = () => { calls++; throw new Error('unexpected fetch'); };
  try {
    assert.equal(config.backendBaseUrl, '');
    assert.equal(config.supabaseAnonKey, '');
    assert.equal(config.syncV2, false);
    await assert.rejects(request({path: '/functions/v1/cloud/bootstrap'}), {code: 'backend_not_configured'});

    config.backendBaseUrl = 'https://example.invalid';
    await assert.rejects(request({path: '/functions/v1/cloud/bootstrap'}), {code: 'backend_not_configured'});
    assert.equal(calls, 0);
  } finally {
    global.fetch = fetch;
  }
});
