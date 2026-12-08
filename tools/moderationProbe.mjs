// 本机出网探测：固定假 AK，只验证网关可达与签名格式，不产生审核结论。
import { createModeration } from '../function/venue/moderation.mjs';
const moderation = createModeration({ env: name => process.env[name] || '' });
console.log(JSON.stringify(await moderation.probe(), null, 2));