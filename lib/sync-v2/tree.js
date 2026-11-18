// Resumable radix tree construction. Scratch rows never exceed one leaf + 1;
// the mapping cache separately retains at most 16 shards.
// Source pages and candidates are already committed. Each node has its own short
// projection transaction; the root becomes active only after all nodes validate.
const p = require('./primitives');
let IndexTree = /*#__PURE__*/function () {
  function IndexTree(store) {
    this.store = store;this.mappingCache=new Map();
    this.metrics = {
      nodes: 0,
      maxResidentRows: 0,
      treeBytes: 0
    };
  }
  var _proto = IndexTree.prototype;
  _proto.rows = async function rows(current, prefix) {
    const result = [];
    for (const name of Object.keys(current.manifest.files).filter(n => n.startsWith('map-') && (prefix.length < 2 ? n.slice(4).startsWith(prefix) : prefix.startsWith(n.slice(4))))) {
      const hash=current.manifest.files[name].hash;let mappings=this.mappingCache.get(hash);if(!mappings){mappings=await this.store.get(current,name);this.mappingCache.set(hash,mappings);while(this.mappingCache.size>16)this.mappingCache.delete(this.mappingCache.keys().next().value);}else{this.mappingCache.delete(hash);this.mappingCache.set(hash,mappings);}
      for (const mapping of Object.values(mappings)) if (mapping.entityKey.startsWith(prefix)) {
        result.push(mapping.indexRow);
        if (result.length > 256) return result;
      }
    }
    return result.sort((a, b) => a.entityKey < b.entityKey ? -1 : 1);
  };
  _proto.apply = function(tx,root,updates) {
    const scope=this.store.context.scope;
    const save=body=>{const bytes=p.jb(body),oid=p.oid('tree',bytes),count=body.form==='leaf'?body.rows.length:body.children.reduce((n,c)=>n+c.count,0);tx.put('tree-'+oid.slice(-64),body);return {oid,count};};
    const visit=async(oid,prefix,rows)=>{
      const body=oid?await tx.get('tree-'+oid.slice(-64)):{form:'leaf',rows:[]};
      if(body.form==='leaf'){
        const merged=new Map(body.rows.map(r=>[r.entityKey,r]));for(const row of rows)merged.set(row.entityKey,row);const values=Array.from(merged.values()).sort((a,b)=>a.entityKey<b.entityKey?-1:1),leaf={version:2,scope,form:'leaf',prefix,rows:values};
        if(values.length<=256&&p.jb(leaf).length<=262144)return save(leaf);if(prefix.length>=64)p.fail('object_too_large');
        const children=[];for(const digit of '0123456789abcdef'){const group=values.filter(r=>r.entityKey[prefix.length]===digit);if(group.length)children.push(Object.assign({digit},await visit(null,prefix+digit,group)));}return save({version:2,scope,form:'node',prefix,children});
      }
      const children=new Map(body.children.map(c=>[c.digit,c]));for(const digit of '0123456789abcdef'){const group=rows.filter(r=>r.entityKey[prefix.length]===digit);if(group.length)children.set(digit,Object.assign({digit},await visit(children.get(digit)?.oid||null,prefix+digit,group)));}return save({version:2,scope,form:'node',prefix,children:Array.from(children.values()).sort((a,b)=>a.digit<b.digit?-1:1)});
    };return visit(root,'',updates);
  };
  _proto.window = async function window(maxNodes = 8) {
    let nodes = 0;
    while (nodes < maxNodes) {
      const current = await this.store.load();
      if (!current?.manifest.state.scan?.done) p.fail('projection_scan_incomplete');
      const build = current.manifest.state.treeBuild;
      if (build?.done) return {
        done: true,
        root: build.root,
        nodes
      };
      const stack = p.clone(build?.stack || [{
          prefix: '',
          children: [],
          nextDigit: 0
        }]),
        frame = stack[stack.length - 1],
        rows = await this.rows(current, frame.prefix);
      this.metrics.maxResidentRows = Math.max(this.metrics.maxResidentRows, rows.length);
      let body = null;
      const leaf = {
        version: 2,
        scope: this.store.context.scope,
        form: 'leaf',
        prefix: frame.prefix,
        rows
      };
      if (rows.length <= 256 && p.jb(leaf).length <= 262144) body = leaf;else {
        if (frame.prefix.length >= 64) p.fail('object_too_large');
        let child = null;
        while (frame.nextDigit < 16) {
          const digit = '0123456789abcdef'[frame.nextDigit++];
          if ((await this.rows(current, frame.prefix + digit)).length) {
            child = {
              prefix: frame.prefix + digit,
              children: [],
              nextDigit: 0
            };
            break;
          }
        }
        if (child) {
          stack.push(child);
          await this.store.commit(current.record.version, tx => {
            tx.state.treeBuild = {
              stack,
              done: false
            };
          });
          continue;
        }
        body = {
          version: 2,
          scope: this.store.context.scope,
          form: 'node',
          prefix: frame.prefix,
          children: frame.children
        };
      }
      const bytes = p.jb(body),
        oid = p.oid('tree', bytes),
        count = body.form === 'leaf' ? body.rows.length : body.children.reduce((n, c) => n + c.count, 0);
      stack.pop();
      if (stack.length) stack[stack.length - 1].children.push({
        digit: frame.prefix.slice(-1),
        oid,
        count
      });
      await this.store.commit(current.record.version, tx => {
        tx.put('tree-' + oid.slice(-64), body);
        tx.state.treeBuild = Object.assign({
          stack,
          done: !stack.length
        }, !stack.length ? {
          root: oid,
          count
        } : {});
        if (!stack.length) tx.state.treeRoot = oid;
      });
      nodes++;
      this.metrics.nodes++;
      this.metrics.treeBytes += bytes.length;
    }
    return {
      done: false,
      paused: true,
      nodes
    };
  };
  return IndexTree;
}();
module.exports = {
  IndexTree
};
