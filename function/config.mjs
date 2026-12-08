// UID 可通过环境变量 TRUSTED_PROJECT_OWNER_ID 注入；未配置时使用默认站点 owner 标识。
const readEnv = (key) => {
  if (typeof process !== 'undefined' && process.env?.[key]) return process.env[key];
  const denoEnv = globalThis.Deno?.env;
  if (denoEnv && typeof denoEnv.get === 'function') return denoEnv.get(key) || '';
  return '';
};

export const trustedProjectOwnerId = readEnv('TRUSTED_PROJECT_OWNER_ID') || 'conference-avatar-kit-owner';
export const cloudAgentsOrigin = readEnv('CLOUD_AGENTS_ORIGIN') || 'https://api.qoder.com';
export const aiProvider = null;
