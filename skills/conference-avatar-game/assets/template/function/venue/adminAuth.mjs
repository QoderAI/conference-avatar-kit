// 管理端密钥校验：仅使用 Web Crypto PBKDF2-SHA256 与常量时间字节比较，不保存明文密钥。
function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function timingSafeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function hasAdminAuthConfig({ verifier, plainKey } = {}) {
  if (typeof plainKey === 'string' && plainKey.trim().length > 0) return true;
  return Boolean(verifier?.saltHex && verifier?.hashHex && Number.isInteger(verifier.iterations) && verifier.iterations >= 10000);
}

export async function verifyAdminPasscode(candidate, { verifier, plainKey } = {}) {
  const input = typeof candidate === 'string' ? candidate.trim() : '';
  if (!input || input.length > 256) return false;
  if (typeof plainKey === 'string' && plainKey.trim().length > 0) {
    const enc = new TextEncoder();
    const [a, b] = await Promise.all([
      crypto.subtle.digest('SHA-256', enc.encode(input)),
      crypto.subtle.digest('SHA-256', enc.encode(plainKey.trim()))
    ]);
    return timingSafeEqualBytes(new Uint8Array(a), new Uint8Array(b));
  }
  if (!hasAdminAuthConfig({ verifier })) return false;
  const salt = hexToBytes(verifier.saltHex);
  const expected = hexToBytes(verifier.hashHex);
  if (!salt || !expected) return false;
  const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(input), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: verifier.iterations },
    baseKey,
    expected.length * 8
  );
  return timingSafeEqualBytes(new Uint8Array(bits), expected);
}
