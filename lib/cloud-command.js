// CLI commands must fail when the shared projection driver reports degradation.
// Its result carries error *codes*, not Error objects. Never throw a bare string.
const WRITE_PAUSED=new Set(['cloud_format_write_disabled','r48_write_feature_disabled','cloud_format_upgrade_required']);
async function flush({allowWritePaused=false}={}){const resumed=await require('./upload-plan').resume();let result;try{result=await require('./cloud-library').flush({force:true,refreshPublic:false});}catch(error){if(!allowWritePaused||error.code!=='cloud_format_upgrade_required')throw error;result={privateError:error.code,pending:true,upgradeRequired:true};}if(resumed.upgradeRequired)result={...result,pending:true,upgradeRequired:true,code:'cloud_format_upgrade_required',retryable:false};const codes=[result.recordError,result.privateError,result.snapshotError,result.upgradeRequired?result.code:null].filter(Boolean);
 if(codes.length){if(allowWritePaused&&codes.every(code=>WRITE_PAUSED.has(code)))return{...result,pending:true,writePaused:true};const code=codes.find(code=>!WRITE_PAUSED.has(code))||codes[0];throw Object.assign(Error('云同步尚未完成，本机修改已保留：'+code),{code,status:code==='cloud_record_conflict'?409:code==='cloud_format_upgrade_required'?426:undefined});}
 const v2=await require('./sync-objects-product').fromAccount();
 if(v2.enabled)await v2.runtime.pull();
 return result;}
module.exports={flush};
