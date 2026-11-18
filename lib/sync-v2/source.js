// Read-only wx business file adapter. Reads arrays/maps in bounded byte chunks;
// never calls library ownership/migration helpers and never rewrites the source.
// Compressed legacy files replay the decoder prefix, not previously mapped rows.
const p = require('./primitives'),
  util = require('../util');
const OMIT=new Set(['contentText','contentHtml','contentTextGzip','contentHtmlGzip','syncBodyHash','syncBodyByteCount','syncChunkSize','syncChunkHashesJson','syncMetadataHash','__bodyFile','__localBody','__indexEntry']);
let Records = /*#__PURE__*/function () {
  function Records(offset, limit, onRow, config={}) {
    this.offset = offset;
    this.limit = limit;
    this.onRow = onRow;
    this.at = 0;
    this.start = -1;
    this.depth = 0;
    this.string = false;
    this.escape = false;
    this.bytes = [];
    this.key = [];
    this.keyString = false;
    this.expectKey = false;
    this.skip = false;
    this.omitted = [];
    this.rows = 0;
    this.next = offset;
    this.lastKey = null;this.shape=config.shape||'array';this.select=config.select;this.selected=!config.select||offset>0;this.prefixDepth=0;this.prefixString=false;this.prefixEscape=false;this.prefixKey=[];this.prefixLast=null;this.ended=false;this.idleString=false;this.idleEscape=false;
  }
  var _proto = Records.prototype;
  _proto.push = function push(bytes) {
    for (const b of bytes) {
      const pos = this.at++;
      if (pos < this.offset || this.rows >= this.limit) continue;
      if(!this.selected){
        if(this.prefixString){this.prefixKey.push(b);if(this.prefixEscape){this.prefixEscape=false;continue;}if(b===92){this.prefixEscape=true;continue;}if(b===34){this.prefixString=false;if(this.prefixDepth===1)this.prefixLast=JSON.parse(util.bytesToUtf8(new Uint8Array(this.prefixKey)));}continue;}
        if(b===34){this.prefixString=true;this.prefixKey=[b];continue;}
        if(b===123){if(this.prefixDepth===1&&this.prefixLast===this.select){this.selected=true;continue;}this.prefixDepth++;}if(b===125)this.prefixDepth--;continue;
      }
      if(this.ended)continue;
      if (this.start < 0) {
        if(this.idleString){if(this.idleEscape)this.idleEscape=false;else if(b===92)this.idleEscape=true;else if(b===34)this.idleString=false;continue;}
        if(b===34&&this.shape==='map'){this.idleString=true;continue;}
        if(b===(this.shape==='map'?125:93)){this.ended=true;continue;}
        if(b===123){this.start=pos;this.depth=1;this.bytes=[b];this.expectKey=true;}continue;
      }
      if (this.string) {
        if (!this.skip) this.bytes.push(b);
        if (this.keyString) this.key.push(b);
        if (this.escape) {
          this.escape = false;
          continue;
        }
        if (b === 92) {
          this.escape = true;
          continue;
        }
        if (b === 34) {
          this.string = false;
          if (this.keyString) {
            this.lastKey = JSON.parse(util.bytesToUtf8(new Uint8Array(this.key)));
            this.keyString = false;
          }
          if (this.skip) {
            this.bytes.push(34);
            this.skip = false;
          }
        }
        if (this.bytes.length > 262144) p.fail('object_too_large');
        continue;
      }
      if (b === 34) {
        this.string = true;
        this.escape = false;
        this.keyString = this.depth === 1 && this.expectKey;
        this.key = this.keyString ? [b] : [];
        this.skip = this.depth === 1 && !this.expectKey && OMIT.has(this.lastKey);
        if (this.skip) this.omitted.push(this.lastKey);
        this.bytes.push(b);
        continue;
      }
      this.bytes.push(b);
      if (b === 123 || b === 91) this.depth++;
      if (b === 125 || b === 93) this.depth--;
      if (this.depth === 1 && b === 58) this.expectKey = false;
      if (this.depth === 1 && b === 44) this.expectKey = true;
      if (this.depth === 0) {
        const raw=new Uint8Array(this.bytes),text=util.bytesToUtf8(raw);if(!util.bytesEqual(raw,util.utf8ToBytes(text)))p.fail('invalid_encoding');const row=require('../json-raw').parse(text);
        for(const key of OMIT)delete row[key];
        if(this.onRow(row)===false){this.rows=this.limit;}else{this.rows++;this.next=this.at;}
        this.start = -1;
        this.bytes = [];
        this.omitted = [];
        this.lastKey = null;
      }
      if (this.bytes.length > 262144) p.fail('object_too_large');
    }
  };
  return Records;
}();
let FileSource = /*#__PURE__*/function () {
  function FileSource({
    readChunk,
    stat,
    files,
    revision = '0'
  }) {
    this.readChunk = readChunk;
    this.stat = stat;
    this.files = p.clone(files);
    this.revision = revision;
    p.d64(revision);
    this.metrics = {
      reads: 0,
      sourceBytes: 0,
      decoderReplayBytes: 0
    };
    this.known = null;
  }
  var _proto2 = FileSource.prototype;
  _proto2.capture = async function capture() {
    const signatures = [];
    for (const file of this.files) signatures.push(await this.stat(file.filePath));
    const snapshot = {
      revision: this.revision,
      signatures
    };
    this.known = snapshot;
    return p.clone(snapshot);
  };
  _proto2.readPage = async function readPage(cursor, limit, R0) {
    if (R0 !== this.revision) p.fail('choice_stale');
    p.uint(limit, 128);
    const bookmark = cursor || {
        file: 0,
        offset: 0
      },
      rows = [];
    let fileIndex = bookmark.file,
      nextCursor = bookmark;
    for (; fileIndex < this.files.length && rows.length < limit; fileIndex++) {
      const config = this.files[fileIndex];
      if (!['array','map'].includes(config.shape)) p.fail('unsupported_feature');
      const before = await this.stat(config.filePath);
      let position = 0,
        compressed = null,
        gzip = null,
        encoded = '';
      let pageBytes=0;const offset = fileIndex === bookmark.file ? bookmark.offset : 0,
        parser = new Records(offset, limit - rows.length, value => {
          const logicalId = config.idFields?config.idFields.map(k=>String(value[k])).join(':'):value[config.idField];const size=util.utf8ToBytes(JSON.stringify(value)).length;if(rows.length&&pageBytes+size>131072)return false;pageBytes+=size;
          p.text(logicalId, 1024);
          rows.push({kind:config.kind,logicalId,value});return true;
        },config);
      while (parser.rows < parser.limit) {
        const wanted = Math.min(before.size - position, compressed === null ? 16 : compressed ? 128 : 8192),
          bytes = wanted > 0 ? await this.readChunk(config.filePath, position, wanted) : new Uint8Array(0);
        this.metrics.reads++;
        this.metrics.sourceBytes += bytes.length;
        position += bytes.length;
        if (compressed === null) {
          const text = util.bytesToUtf8(bytes);
          compressed = text.startsWith('wrss:gzip:v1\n');
          if (compressed) {
            gzip = new (require('../../vendor/fflate-browser').Gunzip)(chunk => parser.push(chunk));
            encoded = text.slice('wrss:gzip:v1\n'.length);
          } else {
            if (!text.trimStart().startsWith(config.shape==='map'?'{':'[')) p.fail('unsupported_feature');
            if (offset) {
              position = offset;
              parser.at = offset;
            } else parser.push(bytes);
          }
        } else if (compressed) encoded += util.bytesToUtf8(bytes);else parser.push(bytes);
        if (compressed) {
          const size = bytes.length ? Math.floor(encoded.length / 4) * 4 : encoded.length;
          if (size) {
            gzip.push(util.base64Decode(encoded.slice(0, size)), bytes.length === 0);
            encoded = encoded.slice(size);
          } else if (!bytes.length) gzip.push(new Uint8Array(0), true);
        }
        if (!bytes.length) break;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      if (p.canonical(before) !== p.canonical(await this.stat(config.filePath))) p.fail('source_changed');
      this.metrics.decoderReplayBytes += compressed ? offset : 0;
      if (parser.rows === parser.limit) {
        nextCursor = {
          file: fileIndex,
          offset: parser.next
        };
        return {
          rows,
          nextCursor,
          done: false
        };
      }
      if (parser.start !== -1||!parser.ended) p.fail('invalid_encoding');
      nextCursor = {
        file: fileIndex + 1,
        offset: 0
      };
    }
    return {
      rows,
      nextCursor,
      done: fileIndex >= this.files.length
    };
  };
  return FileSource;
}();
module.exports = {Records, FileSource};
