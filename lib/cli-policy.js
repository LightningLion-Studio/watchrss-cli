'use strict';

// CLI credentials never authorize creation or rotation of account/repo keys.
function rejectKeyWrite() {
  throw Object.assign(Error('请使用已授权手机或小程序建立或轮换密钥'), {code: 'key_migration_phone_required'});
}
function assertRequest({method = 'GET', path = '', useBaseUrl = true} = {}) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return;
  let route = new URL(path, useBaseUrl ? 'https://cli-policy.invalid' : undefined).pathname;
  try { route = decodeURIComponent(route); } catch { return; }
  route = require('node:path').posix.normalize(route);
  if (/\/(?:keys\/(?:commit|commitments|rotate)|repo\/init)\/*$/.test(route)) rejectKeyWrite();
}
module.exports = {assertRequest, rejectKeyWrite};
