const storage = require('./lib/storage');
const saved = storage.readJSON('config.json', {});
module.exports = {
  syncV2: saved.syncV2 !== false,
  backendBaseUrl: process.env.WATCHRSS_URL || saved.backendBaseUrl || '',
  supabaseAnonKey: process.env.WATCHRSS_ANON_KEY || saved.supabaseAnonKey || '',
  appVersionHeader: 'cli-0.2.0',
};
