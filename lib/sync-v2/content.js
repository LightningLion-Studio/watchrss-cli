// Explicit subpackage factory. App startup does not import or call this module.
const p=require('./primitives');
function authBinding(options){
  return p.hash(p.jb({version:1,scope:options.scope,deviceId:options.deviceId,origin:options.isolatedOrigin,id:p.hash(options.idKey),content:Object.fromEntries(Object.entries(options.contentKeys).map(([v,k])=>[v,p.hash(k)])),authors:options.keys||{}}));
}
function open(options={}){
  if(options.enabled!==true||options.cloudEnabled!==true||options.contentEnabled!==true)return {enabled:false};
  if(options.idKey?.length!==32||options.localKey?.length!==32||options.contentKeys?.[options.keyVersion]?.length!==32)p.fail('authentication_required');
  const {ContentStore}=require('./content-store'),store=new ContentStore({port:options.port,root:options.root+'/content-'+authBinding(options),key:options.localKey,context:{scope:options.scope,authBinding:authBinding(options)}});
  const contentPublisher=options.publication?new(require('./content-publish').ContentPublisher)(options.publication):options.contentPublisher;
  const client=new(require('./content-client').ContentClient)(options),worker=new(require('./content-worker').ContentWorker)({...options,client,store,contentPublisher});
  return {enabled:true,client,store,worker};
}
module.exports={open,authBinding};
