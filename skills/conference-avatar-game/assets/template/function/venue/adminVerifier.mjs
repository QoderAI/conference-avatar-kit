// 自动派生：仅保存单向 PBKDF2-SHA256 校验摘要，绝不包含明文管理密钥。
export const adminKeyVerifier = {
  iterations: 100000,
  saltHex: '21e3f8f3bf560d0c085f466e9f4017b8',
  hashHex: 'e62dd6623109556aadbecd8128acee845d515826a8f5621b08513b6131dade0f'
};
