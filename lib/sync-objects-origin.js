'use strict';
const {fail} = require('./sync-v2/primitives');
// Node's test runner supplies this configuration to its test processes. There
// is no CLI flag or saved product setting that enables insecure loopback I/O.
const testConfiguration = process.env.NODE_TEST_CONTEXT === 'child-v8' || process.env.NODE_TEST_CONTEXT === 'child';
function parse(value) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#]+\/?$/.test(value) || /[\s\\@?#]/.test(value)) fail('isolated_backend_required');
  let url; try { url = new URL(value); } catch { fail('isolated_backend_required'); }
  const authority = value.slice(value.indexOf('://') + 3).replace(/\/$/, '');
  const host = authority.startsWith('[') ? authority.slice(0, authority.indexOf(']') + 1) : authority.split(':')[0];
  // Reject URL normalization aliases, including numeric IPv4 and encoded hosts.
  if (host !== url.hostname || url.pathname !== '/' || url.username || url.password) fail('isolated_backend_required');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(host);
  if (loopback ? !testConfiguration : url.protocol !== 'https:') fail('isolated_backend_required');
  return url;
}
function origin(value, backendBaseUrl = value) {
  const url = parse(value), bound = parse(backendBaseUrl);
  if (url.protocol !== bound.protocol || url.hostname !== bound.hostname || url.port !== bound.port) fail('isolated_backend_required');
  return url.origin;
}
function requestURL(value, bound) {
  let url; try { url = new URL(value); } catch { fail('isolated_backend_required'); }
  origin(url.origin, bound);
  if (url.username || url.password || url.hash || !url.pathname.startsWith('/functions/v1/sync/v2/') || /[%\\]/.test(url.pathname)) fail('isolated_backend_required');
  return url;
}
module.exports = {origin, requestURL, testConfiguration};
