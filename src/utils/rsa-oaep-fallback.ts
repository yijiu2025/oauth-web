/**
 * 纯 JS RSA-OAEP(SHA-256) 加密降级实现
 *
 * 为什么需要它：浏览器 `crypto.subtle` 只在安全上下文（HTTPS / localhost / 127.0.0.1）
 * 暴露；通过纯 HTTP + IP（如 http://103.236.82.211:5007）打开管理后台时
 * `crypto.subtle` 是 undefined，直接调用 `crypto.subtle.importKey` 会抛
 * `Cannot read properties of undefined (reading 'importKey')`，导致登录/注册/改密全部不可用。
 *
 * 与框架内 `packages/shared-device/src/sha256.js`、`packages/challenge-client/src/pow.ts`
 * 同一口径：非安全上下文自动降级为自包含纯 JS 实现，不要求 HTTPS 或反代。
 *
 * 算法：RFC 8017 RSAES-OAEP，hash = SHA-256，MGF1(SHA-256)，label = 空串。
 * 与后端 `src/framework/security/keys/encryption.js` 的
 * `RSA_PKCS1_OAEP_PADDING + oaepHash: 'sha256'` 完全兼容（已用 Node crypto 对拍）。
 *
 * 依赖：BigInt、TextEncoder、atob/btoa、crypto.getRandomValues
 * （这些在 HTTP 非安全上下文均可用，只有 crypto.subtle 受限）。
 */

/** SHA-256 轮常量 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

const HASH_LEN = 32;

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** 字节数组 SHA-256，返回 32 字节（MGF1 需要二进制输入，不能用字符串版） */
export function sha256Bytes(data: Uint8Array): Uint8Array {
  const len = data.length;
  const paddedLen = (((len + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLen = BigInt(len) * 8n;
  view.setUint32(paddedLen - 8, Number(bitLen >> 32n));
  view.setUint32(paddedLen - 4, Number(bitLen & 0xffffffffn));

  let h0 = 0x6a09e667,
    h1 = 0xbb67ae85,
    h2 = 0x3c6ef372,
    h3 = 0xa54ff53a;
  let h4 = 0x510e527f,
    h5 = 0x9b05688c,
    h6 = 0x1f83d9ab,
    h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0,
      b = h1,
      c = h2,
      d = h3,
      e = h4,
      f = h5,
      g = h6,
      h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(HASH_LEN);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0);
  outView.setUint32(4, h1);
  outView.setUint32(8, h2);
  outView.setUint32(12, h3);
  outView.setUint32(16, h4);
  outView.setUint32(20, h5);
  outView.setUint32(24, h6);
  outView.setUint32(28, h7);
  return out;
}

/** base64url（JWK 的 n / e）→ 字节数组 */
function base64UrlToBytes(input: string): Uint8Array {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64.length % 4 === 0 ? b64 : b64 + '='.repeat(4 - (b64.length % 4));
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** 无符号大端字节数组 → BigInt */
function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = 0; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

/** BigInt → 定长无符号大端字节数组 */
function bigIntToBytes(value: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let v = value;
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/** MGF1(seed, length) with SHA-256（RFC 8017 B.2.1） */
function mgf1(seed: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array(length);
  const input = new Uint8Array(seed.length + 4);
  input.set(seed);
  const view = new DataView(input.buffer);
  let offset = 0;
  let counter = 0;
  while (offset < length) {
    view.setUint32(seed.length, counter++);
    const digest = sha256Bytes(input);
    const take = Math.min(HASH_LEN, length - offset);
    out.set(digest.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

function xor(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i];
  return out;
}

/** 模幂 c = base^exp mod mod（平方-乘，e=65537 时仅 17 次乘法） */
function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** 随机种子（crypto.getRandomValues 在 HTTP 下仍可用；极端环境兜底） */
function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(out);
  } else {
    for (let i = 0; i < length; i++) out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

/**
 * RSA-OAEP(SHA-256) 加密，返回 Base64 密文
 * @param plaintext 明文（UTF-8）
 * @param jwk 服务器公钥（JWK，含 n / e）
 */
export function rsaOaepEncryptFallback(plaintext: string, jwk: JsonWebKey): string {
  if (jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') {
    throw new Error('RSA 公钥 JWK 无效');
  }
  const n = bytesToBigInt(base64UrlToBytes(jwk.n));
  const e = bytesToBigInt(base64UrlToBytes(jwk.e));
  const k = Math.ceil(n.toString(2).length / 8);
  const message = new TextEncoder().encode(plaintext);
  if (message.length > k - 2 * HASH_LEN - 2) {
    throw new Error('明文过长，超出 RSA-OAEP 容量');
  }

  // label = 空串 ⇒ lHash = SHA256("")
  const lHash = sha256Bytes(new Uint8Array(0));
  const psLen = k - message.length - 2 * HASH_LEN - 2;
  const db = new Uint8Array(HASH_LEN + psLen + 1 + message.length);
  db.set(lHash, 0);
  db[HASH_LEN + psLen] = 0x01;
  db.set(message, HASH_LEN + psLen + 1);

  const seed = randomBytes(HASH_LEN);
  const maskedDb = xor(db, mgf1(seed, k - HASH_LEN - 1));
  const maskedSeed = xor(seed, mgf1(maskedDb, HASH_LEN));

  const em = new Uint8Array(k);
  em[0] = 0x00;
  em.set(maskedSeed, 1);
  em.set(maskedDb, 1 + HASH_LEN);

  const cipher = bigIntToBytes(modPow(bytesToBigInt(em), e, n), k);
  let binary = '';
  for (let i = 0; i < cipher.length; i++) binary += String.fromCharCode(cipher[i]);
  return btoa(binary);
}
