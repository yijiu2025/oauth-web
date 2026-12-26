/**
 * RSA 加密工具类
 * 基于 Web Crypto API 实现 RSA-OAEP 加密；
 * 非安全上下文（HTTP + IP，crypto.subtle 不存在）自动降级为纯 JS RSA-OAEP(SHA-256)。
 *
 * 公钥缓存策略（双层：localStorage 持久 + 内存复用）：
 * - localStorage 缓存 { kid, jwk }，页面刷新后恢复到内存，避免每次加密都请求公钥端点
 * - 内存缓存 CryptoKey 对象（安全上下文）或 JWK（降级路径），避免重复 import 开销
 * - 解密失败 / kid 不匹配：清除两层缓存，下次请求自动重新获取
 *
 * kid 回传：fetchPublicKey 缓存当前公钥的 kid，调用方通过 getCachedKid()
 * 取出并随登录/注册请求回传，后端用该 kid 查私钥解密。
 */
import { rsaOaepEncryptFallback } from './rsa-oaep-fallback';

// 🔴 与 utils/request.ts 同口径（2026-12-04 修正）：
//   未配置 → ''（相对路径，同源反代）；显式配置 → 跨域直连。
//   DEV 曾兜底 localhost:3000，会让 iframe 里的请求跨域 ⇒ CSRF cookie 域不匹配（详见 request.ts 注释）。
//   注意这里用字符串拼接 `${SERVER}/...`：SERVER 为 '' 时得到相对路径 `/api/oauth2.1/...`，
//   绝不要给 SERVER 填 '/'（会拼成 `//host` 协议相对 URL，指向错误主机）。
const SERVER = import.meta.env.VITE_API_BASE_URL || '';
const STORAGE_KEY = 'cf_oauth_pubkey';

/** 安全上下文为 CryptoKey，非安全上下文为 JWK（纯 JS 降级） */
type PublicKeyMaterial = CryptoKey | JsonWebKey;

/** Web Crypto API 是否可用（仅安全上下文 HTTPS / localhost 暴露 subtle） */
function hasSubtleCrypto(): boolean {
  return typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle != null;
}

let cachedPublicKey: PublicKeyMaterial | null = null;
let cachedKeyId: string | null = null;

/** 从 localStorage 恢复缓存（页面刷新后调用，或首次加密前懒加载） */
function restoreFromStorage(): { kid: string; jwk: JsonWebKey } | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.kid && parsed?.jwk) return parsed;
    return null;
  } catch {
    return null;
  }
}

/** 写入 localStorage（持久化 kid + jwk，下次刷新可复用） */
function persistToStorage(kid: string, jwk: JsonWebKey): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ kid, jwk }));
  } catch {
    // localStorage 不可用（隐私模式/满）→ 退化为纯内存缓存
  }
}

/** JWK → CryptoKey（安全上下文）；HTTP 非安全上下文直接返回 JWK，交给纯 JS 降级 */
async function prepareJwk(jwk: JsonWebKey): Promise<PublicKeyMaterial> {
  if (!hasSubtleCrypto()) return jwk;
  return crypto.subtle.importKey('jwk', jwk, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
}

/**
 * 获取并导入服务器公钥
 * 优先 localStorage 持久缓存 → 内存缓存 → 请求公钥端点
 * 通过 kid 判断密钥是否更新，自动刷新缓存
 */
export async function fetchPublicKey(): Promise<PublicKeyMaterial> {
  // 1. 内存命中（同页面生命周期内最快）
  if (cachedPublicKey && cachedKeyId) return cachedPublicKey;

  // 2. localStorage 命中（页面刷新后恢复，免请求公钥端点）
  const stored = restoreFromStorage();
  if (stored) {
    try {
      cachedPublicKey = await prepareJwk(stored.jwk);
      cachedKeyId = stored.kid;
      return cachedPublicKey;
    } catch {
      // jwk 损坏，清掉走兜底
      clearPublicKeyCache();
    }
  }

  // 3. 请求公钥端点（首次 / 缓存失效）
  //    8s 超时：弱网下不能让 fetch 无限挂起（登录/注册会一直卡在加密这一步）
  const resp = await fetch(`${SERVER}/api/oauth2.1/crypto/public-key`, {
    signal: AbortSignal.timeout(8000)
  });
  if (!resp.ok) throw new Error('获取公钥失败');
  const data = await resp.json();
  const kid = data.kid;

  cachedPublicKey = await prepareJwk(data.key);
  cachedKeyId = kid;
  persistToStorage(kid, data.key);

  return cachedPublicKey;
}

/**
 * 获取当前缓存的 kid（供登录/注册请求回传）
 * 必须在 rsaEncrypt 之后调用（rsaEncrypt 会触发 fetchPublicKey 缓存 kid）
 * @returns 当前公钥 kid，未获取过返回 null
 */
export function getCachedKid(): string | null {
  return cachedKeyId;
}

/**
 * 清除公钥缓存（解密失败时调用）
 * 同时清内存 + localStorage，下次 fetchPublicKey 重新请求
 */
export function clearPublicKeyCache(): void {
  cachedPublicKey = null;
  cachedKeyId = null;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 忽略
  }
}

/**
 * ArrayBuffer 转 Base64（分块拼接，避免大数组逐字节字符串相加的性能退化）
 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const CHUNK = 0x8000; // 32KB 分块，避免 call stack 溢出 + 减少字符串拼接次数
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * RSA-OAEP 加密
 * @param plaintext 待加密明文
 */
export async function rsaEncrypt(plaintext: string): Promise<string> {
  const publicKey = await fetchPublicKey();
  if (hasSubtleCrypto()) {
    const encoded = new TextEncoder().encode(plaintext);
    const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, publicKey as CryptoKey, encoded);
    return arrayBufferToBase64(encrypted);
  }
  return rsaOaepEncryptFallback(plaintext, publicKey as JsonWebKey);
}

/**
 * 生成随机 Nonce
 */
export function generateNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 组装加密登录请求的公共字段（kid + timestamp + nonce）
 *
 * 把 nonce/timestamp/kid 的拼装从 auth.ts API 层下沉到 crypto 工具层：
 * - API 层（auth.ts）只做请求转发，不含业务逻辑
 * - nonce 是 OIDC 防 replay 的随机值，由客户端生成是标准做法，后端原样回显
 * - kid 来自 fetchPublicKey 缓存，标识本次加密用的公钥版本
 *
 * @returns { kid, timestamp, nonce } 供 login 请求体使用
 */
export function buildEncryptedLoginPayload() {
  return {
    kid: getCachedKid(),
    timestamp: Date.now(),
    nonce: generateNonce()
  };
}
