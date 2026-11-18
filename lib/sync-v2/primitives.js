// Sync Objects v2-rc6 local primitives. No network, account or business writes.
const crypto = require('../crypto');
const util = require('../util');
const {
  p256,
  sha256
} = require('../../vendor/noble-crypto');
const own = (v, k) => Object.prototype.hasOwnProperty.call(v, k);
const clone = v => {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(clone);
  const out = {};
  for (const k of Object.keys(v)) Object.defineProperty(out, k, {
    value: clone(v[k]),
    enumerable: true,
    writable: true,
    configurable: true
  });
  return out;
};
function fail(code) {
  throw Object.assign(Error(code), {
    code
  });
}
function exact(v, keys) {
  if (!v || Object.getPrototypeOf(v) !== Object.prototype) fail('invalid_schema');
  const names=Reflect.ownKeys(v);
  if(names.length!==keys.length||names.some(k=>typeof k!=='string'||!keys.includes(k))||keys.some(k=>{const d=Object.getOwnPropertyDescriptor(v,k);return !d||!own(d,'value');}))fail('invalid_schema');
}
function d64(v) {
  if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(v) || BigInt(v) > 18446744073709551615n) fail('invalid_schema');
  return BigInt(v);
}
function nextD64(v) {
  const n = d64(v);
  if (n === 18446744073709551615n) fail('counter_exhausted');
  return String(n + 1n);
}
function uint(v, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(v) || Object.is(v, -0) || v < 0 || v > max) fail('invalid_schema');
  return v;
}
function hexBytes(v, length) {
  if (typeof v !== 'string' || !/^(?:[a-f0-9]{2})*$/.test(v) || length !== undefined && v.length !== length * 2) fail('invalid_encoding');
  return util.hexDecode(v);
}
function base64url(v, length) {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]*$/.test(v)) fail('invalid_encoding');
  const b = util.base64Decode(v.replace(/-/g, '+').replace(/_/g, '/'));
  if (util.base64UrlEncode(b) !== v || length !== undefined && b.length !== length) fail('invalid_encoding');
  return b;
}
function text(v, max = 245760) {
  if (typeof v !== 'string') fail('invalid_schema');
  for (let i = 0; i < v.length; i++) {
    const a = v.charCodeAt(i);
    if (a >= 0xd800 && a <= 0xdbff) {
      const b = v.charCodeAt(++i);
      if (!(b >= 0xdc00 && b <= 0xdfff)) fail('invalid_encoding');
    } else if (a >= 0xdc00 && a <= 0xdfff) fail('invalid_encoding');
  }
  if (util.utf8ToBytes(v).length > max) fail('object_too_large');
  return v;
}
function canonical(v) {
  if (v === null || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'string') {
    text(v, Number.MAX_SAFE_INTEGER);
    return JSON.stringify(v);
  }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || Object.is(v, -0)) fail('invalid_encoding');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    const out = [];
    for (let i = 0; i < v.length; i++) {
      if (!own(v, i)) fail('invalid_encoding');
      out.push(canonical(v[i]));
    }
    return '[' + out.join(',') + ']';
  }
  if (v && Object.getPrototypeOf(v) === Object.prototype) {
    const keys = Reflect.ownKeys(v);
    if (keys.some(k => typeof k !== 'string')) fail('invalid_encoding');
    return '{' + keys.sort().map(k => {
      text(k, Number.MAX_SAFE_INTEGER);
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (!own(d, 'value')) fail('invalid_encoding');
      return JSON.stringify(k) + ':' + canonical(d.value);
    }).join(',') + '}';
  }
  fail('invalid_encoding');
}
const utf8 = s => util.utf8ToBytes(s),
  jb = v => utf8(canonical(v));
const sha = bytes => sha256(bytes),
  hash = bytes => util.hexEncode(sha(bytes));
function lp(parts) {
  return util.bytesConcat(parts.map(b => {
    const n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, b.length, false);
    return util.bytesConcat([n, b]);
  }));
}
function scope(v) {
  exact(v, ['repoId', 'libraryEpoch', 'contentGeneration']);
  hexBytes(v.repoId, 16);
  if (d64(v.libraryEpoch) < 1n || d64(v.contentGeneration) < 1n) fail('invalid_schema');
}
function objectOid(v, type, nullable = false) {
  if (nullable && v === null) return;
  if (typeof v !== 'string' || !new RegExp('^' + type + ':sha256:[a-f0-9]{64}$').test(v)) fail('invalid_schema');
}
const oid = (type, bytes) => type + ':sha256:' + hash(bytes);
function entity(key, repo, kind, id) {
  hexBytes(repo, 16);
  if (!['article', 'book', 'note', 'source', 'rss-state', 'book-reading', 'asset', 'folder'].includes(kind) || !text(id, 1024).length || key.length !== 32) fail('invalid_schema');
  return util.hexEncode(crypto.hmacSha256(key, lp(['wrss.sync.v2/entity', repo, kind, id].map(utf8))));
}
function opaque(key, s, type, plain) {
  scope(s);
  return util.hexEncode(crypto.hmacSha256(key, lp([utf8('wrss.sync.v2/content'), jb(s), utf8(type), sha(plain)])));
}
const signedMessage = (domain, body) => lp([utf8(domain), jb(body)]);
function publicBytes(key) {
  return p256.getPublicKey(hexBytes(key, 32), false);
}
function sign(key, message) {
  return util.base64UrlEncode(p256.sign(sha(message), hexBytes(key, 32), {
    lowS: true
  }).toCompactRawBytes());
}
function checkSignature(pub, message, signature) {
  try {
    const bytes = hexBytes(pub, 65),
      sig = base64url(signature, 64);
    return bytes[0] === 4 && p256.verify(sig, sha(message), bytes, {
      lowS: true
    });
  } catch (_) {
    return false;
  }
}
function encrypt(value, header, key, nonce = crypto.randomBytes(12)) {
  const aad = jb(header);
  return {
    header: clone(header),
    nonce: util.base64UrlEncode(nonce),
    ciphertext: util.base64UrlEncode(crypto.aesGcmEncrypt(key, nonce, jb(value), aad))
  };
}
function decrypt(value, key) {
  const bytes = crypto.aesGcmDecrypt(key, base64url(value.nonce, 12), base64url(value.ciphertext), jb(value.header));
  const decoded = util.bytesToUtf8(bytes);
  const result = JSON.parse(decoded);
  if (canonical(result) !== decoded) fail('invalid_encoding');
  return result;
}
module.exports = {
  own,
  clone,
  fail,
  exact,
  d64,
  nextD64,
  uint,
  hexBytes,
  base64url,
  text,
  canonical,
  utf8,
  jb,
  sha,
  hash,
  lp,
  scope,
  objectOid,
  oid,
  entity,
  opaque,
  signedMessage,
  publicBytes,
  sign,
  checkSignature,
  encrypt,
  decrypt
};
// Candidate sealing only; no transport or publication. Fixed salt/nonce parameters
// are accepted solely by the explicit byte-vector helper. Scanner always uses RNG.
function sealCandidate({
  idKey,
  contentKey,
  scope: sc,
  keyVersion,
  type,
  plain,
  salt = crypto.randomBytes(32),
  nonce = crypto.randomBytes(12)
}) {
  scope(sc);
  if (idKey.length !== 32 || contentKey.length !== 32 || salt.length !== 32 || nonce.length !== 12 || !['meta', 'state'].includes(type) || uint(keyVersion, 4294967295) < 1 || plain.length > 262144) fail('invalid_schema');
  const header = {
      domain: 'wrss.sync.v2/sealed',
      version: 2,
      scope: sc,
      keyVersion,
      type,
      opaqueContentId: opaque(idKey, sc, type, plain),
      encoding: 'identity',
      plainBytes: plain.length,
      encodedBytes: plain.length,
      salt: util.base64UrlEncode(salt),
      nonce: util.base64UrlEncode(nonce)
    },
    aad = jb(header),
    derived = crypto.hkdfSha256(contentKey, salt, lp([utf8('wrss.sync.v2/aead'), sha(aad)]), 32),
    length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, aad.length, false);
  const bytes = util.bytesConcat([utf8('WRS2'), length, aad, crypto.aesGcmEncrypt(derived, nonce, plain, aad)]);
  return {
    oid: oid(type, bytes),
    sealedBase64: util.base64UrlEncode(bytes)
  };
}
module.exports.sealCandidate = sealCandidate;

function progressMicros(value){if(!Number.isFinite(value)||value<0||value>1)fail('invalid_schema');return Math.floor(value*1000000+0.5);}
module.exports.progressMicros=progressMicros;

// Define data properties so opaque legacy IDs never invoke __proto__ setters.
function mergeData(){const out={};for(let i=0;i<arguments.length;i++)for(const key of Object.keys(arguments[i]))Object.defineProperty(out,key,{value:arguments[i][key],enumerable:true,writable:true,configurable:true});return out;}
module.exports.mergeData=mergeData;
