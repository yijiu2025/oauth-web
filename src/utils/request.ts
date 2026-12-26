/**
 * HTTP 请求封装
 * 特性：请求/响应拦截、Token 自动注入、401 无感刷新队列、请求取消
 */
import axios from 'axios';
import type { AxiosRequestConfig } from 'axios';

const service = axios.create({
  // 🔴 baseURL 兜底口径（2026-12-04 修正，与 crypto.ts / vite.config.ts 对齐）：
  //   · 未配置 / 空串 → ''（**相对路径**）→ 请求走当前 origin，由 vite proxy（DEV）/ Nginx（PROD）反代到后端；
  //   · 显式配置（如 https://api.example.com）→ 跨域直连（生产多域部署才需要）。
  //
  // 🔴 DEV 曾兜底 `http://localhost:3000`（绝对地址），这是 CSRF 失效的根因：
  //    oauth-web 被以 `oauth.localhost:5174` 嵌进 iframe，而绝对地址把请求打到 `localhost:3000`
  //    —— 两个不同 host。后端 Set-Cookie 的 `_csrf` 落在 `localhost` 域，iframe 页面
  //    `document.cookie` 读的是 `oauth.localhost` 域的那枚，double-submit 两边永远对不上 ⇒ 登录必 403
  //    「CSRF token 无效」。改走同源相对路径后，cookie 与页面同域，握手成立。
  //    vite proxy 已覆盖 `/api/oauth2.1` `/verify` `/user` `/auth`（见 vite.config.ts），无需绝对地址兜底。
  baseURL: import.meta.env.VITE_API_BASE_URL || '',
  timeout: 15_000,
  withCredentials: true // 允许跨域请求携带 Cookie（同源时无副作用）
});

/* ========== 请求拦截 ========== */
import { getDeviceFingerprint, isDeviceFingerprintEnabled, getStableDeviceId, handleDeviceSyncInResponse } from 'stable-deviceid';
import { generateNonce } from './crypto';
import { generateSignWithKey, serializeParamsForSign, getAppKey } from './sign';
import { isMobileViewport } from '@/device';
import { appUrl } from './base';
import { reportError } from '../composables/useErrorReporter';
import { notifyHostChallengeRequired } from './challenge-bridge';
import { humanizeApiMessage } from './api-error';

/* ========== CSRF（U21） ========== */

/**
 * Double-submit CSRF：后端在 `/api/oauth2.1` 作用域下发 `_csrf`（非 HttpOnly），
 * 非安全方法必须原值回传到 `x-csrf-token`，两者不一致即 403。
 *
 * 为什么需要 `ensureCsrfToken`：登录前用户还没有任何 `_csrf` cookie（它由安全方法签发），
 * 而登录本身就是非安全方法。所以第一次提交前先打一次引导端点 `GET /api/oauth2.1/csrf`
 * 把 cookie 铺好 —— 否则「打开登录页直接登录」会被自己的 CSRF 保护挡成 403。
 */
const SAFE_METHODS = new Set(['get', 'head', 'options']);

/** 从 cookie 读当前 token（读不到返回 null） */
function readCsrfCookie(): string | null {
  const match = document.cookie.match(/(?:^|;\s*)_csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/** 引导请求去重：并发多个非安全请求时只打一次 */
let csrfBootstrap: Promise<string> | null = null;

/**
 * 确保拿到可用的 CSRF token
 *
 * 失败时返回空串（调用方照样发请求）：后端会以 403 明确拒绝，
 * 比在拦截器里静默挂起更容易定位。
 */
async function ensureCsrfToken(): Promise<string> {
  const existing = readCsrfCookie();
  if (existing) return existing;

  if (!csrfBootstrap) {
    csrfBootstrap = service
      .get('/api/oauth2.1/csrf', { timeout: 5_000 })
      .then(res => {
        const fromBody = (res as { token?: string } | undefined)?.token;
        return fromBody || readCsrfCookie() || '';
      })
      .catch(() => readCsrfCookie() || '')
      .then(token => {
        csrfBootstrap = null;
        return token;
      });
  }

  return csrfBootstrap;
}

service.interceptors.request.use(
  async config => {
    // 纯 Cookie 鉴权模式，不需要手动往 Headers 注入 Authorization 头部

    // 稳定设备标识注入（跨域 iframe cookie 不可靠，改用 x-device-id 头主动发送）
    // 后端 getDeviceId 优先读此头，跨账号复用同设备码（localStorage 持久）
    if (config.headers) {
      config.headers['x-device-id'] = getStableDeviceId();
    }

    // CSRF：/api/oauth2.1 下的非安全方法必须回传 double-submit token
    // （登录 / 授权确认 / 扫码确认 / 登出都在保护范围内，token/revoke 后端口已排除）
    const method = (config.method || 'get').toLowerCase();
    const urlPath = (config.url || '').split('?')[0];
    if (config.headers && urlPath.startsWith('/api/oauth2.1') && !SAFE_METHODS.has(method)) {
      const csrfToken = await ensureCsrfToken();
      if (csrfToken) config.headers['x-csrf-token'] = csrfToken;
    }

    // 设备指纹注入（仅 DEVICE_FINGERPRINT_ENABLED=true 时，配合后端验证码/consent 指纹增强）
    if (isDeviceFingerprintEnabled() && config.headers) {
      try {
        const deviceFp = await getDeviceFingerprint();
        if (deviceFp) {
          config.headers['X-Device-Fp'] = deviceFp;
        }
      } catch {
        // 采集失败不影响主流程（后端未启用时此头被忽略）
      }
    }

    // 计算并注入动态签名（头 + query 双带，兼容大厂 URL 签名方式）
    // 后端 verifySignature 从头或 query 任一读取，两边都算同一签名值
    // 签名密钥：h5TokenMd5（cookie 会话密钥）+ appKey（前后端共享常量）双因子
    const cookieMatch = document.cookie.match(/(^| )_m_h5_tk=([^;]*)(;|$)/);
    if (cookieMatch && getAppKey()) {
      const m5H5Tk = decodeURIComponent(cookieMatch[2]);
      const [h5TokenMd5] = m5H5Tk.split('_');

      if (h5TokenMd5 && config.headers && config.url) {
        const timestamp = Date.now();
        // nonce 用密码学安全随机（防重放，比 Math.random 强）
        const nonce = generateNonce();
        // x-device-id 与签名一并注入 query（大厂风格：参数随 URL 走）
        const deviceId = getStableDeviceId();

        const urlPath = config.url.split('?')[0];
        const bodyStr = config.data ? JSON.stringify(config.data) : '';
        // params 按 key 排序序列化纳入签名，防 query 篡改
        const paramsStr = serializeParamsForSign(config.params);
        // 签名串：h5TokenMd5 + appKey 双因子 + timestamp/nonce/url/params/body
        // appKey 前后端共享（env），sign 在前端算（见 utils/sign.ts），后端用同 appKey 验签
        const clientSign = await generateSignWithKey(h5TokenMd5, timestamp, nonce, urlPath, paramsStr, bodyStr);

        // 注入请求头
        config.headers['X-Sign'] = clientSign;
        config.headers['X-Timestamp'] = String(timestamp);
        config.headers['X-Nonce'] = nonce;

        // 同步注入 query 参数（像抖音 x-signature 那样拼 URL 后面）
        // 🔴 先剥离旧的签名参数再写入：风险验证通过后 handleRiskBlock 会用
        //    service(res.config) 重发原请求，而 config.url 已被上一轮改写 ——
        //    不剥直接拼会让 x-sign/x-timestamp/x-nonce/x-device-id 重复堆叠，
        //    后端从 query 取签名时可能读到旧值（验签失败）。
        const SIGN_QUERY_KEYS = ['x-sign', 'x-timestamp', 'x-nonce', 'x-device-id'];
        const [pathPart, queryPart = ''] = config.url.split('?');
        const signParams = new URLSearchParams(queryPart);
        for (const key of SIGN_QUERY_KEYS) signParams.delete(key);
        signParams.set('x-sign', clientSign);
        signParams.set('x-timestamp', String(timestamp));
        signParams.set('x-nonce', nonce);
        signParams.set('x-device-id', deviceId);
        const qs = signParams.toString();
        config.url = qs ? `${pathPart}?${qs}` : pathPart;
      }
    }

    return config;
  },
  error => {
    return Promise.reject(error);
  }
);

/* ========== 响应拦截 ========== */

service.interceptors.response.use(
  res => {
    // 设备 ID 同步（从响应头同步）
    handleDeviceSyncInResponse(res);

    // 假设后端返回结构为 { code, message, data }
    const { code, message, data } = res.data;
    // 如果没有 code，则认为直接返回的是数据 (兼容普通 REST)
    if (code === undefined) return res.data;

    // 风险拦截：403 + __risk__.warn → 弹人机验证弹窗
    if (code === 403 && res.data?.__risk__) {
      return handleRiskBlock(res);
    }

    if (code !== 0 && code !== 200) {
      // 401：Session 模式无 token 刷新（sid 过期靠后端 sid_r 自动刷新在 onRequest 处理），
      // 前端收到 401 说明 sid_r 也过期或未登录 → 跳登录页重新认证。
      // 不重发（避免空 token 死循环），清残留凭证后跳转。
      if (code === 401) {
        redirectToLogin();
        return Promise.reject(new Error(message || '登录已过期，请重新登录'));
      }
      // 非 401 业务错误：上报到监控（生产 console 已被 drop），不影响主流程
      // 上报保留原始报文（含领域码，便于按码聚合），**给调用方/界面的则要剥掉码**
      reportError(new Error(message || '请求失败'), `[API Error] url=${res.config?.url || ''}`);
      return Promise.reject(new Error(humanizeApiMessage(message)));
    }
    return data;
  },
  error => {
    if (axios.isCancel(error)) return Promise.reject(error);

    // 失败响应同样要同步设备 ID：服务端判定「设备 ID 丢失/变更」时，是把
    // X-Device-Id（+ Set-Cookie device_id）和 403 拦在**同一次响应**里回写的。
    // 只在成功分支同步会丢掉这份回写 → 客户端永远不采纳 → 下一个写请求继续 403，
    // 只能等某次 GET 200 才收敛（跨域读不到头时则永久不收敛）。
    if (error.response) handleDeviceSyncInResponse(error.response);

    // 风险拦截（HTTP 403 响应走 error 分支，因为拦截器抛非 2xx）
    if (error.response?.status === 403 && error.response?.data?.__risk__) {
      return handleRiskBlock({ data: error.response.data, config: error.config });
    }

    // 401（HTTP 状态码分支）：同上，跳登录页
    if (error.response?.status === 401) {
      redirectToLogin();
      return Promise.reject(new Error('登录已过期，请重新登录'));
    }

    // 优先从后端返回的 JSON 数据中提取 message
    const backendMessage = error.response?.data?.message;

    /*
     * 428 = 防火墙要求先完成人机验证（`x-firewall-challenge`）。
     *
     * 这是**预期前置条件**，不是客户端错误：h5-token 预取与首个业务请求都会命中一次，
     * 若按错误上报，每次加载都会往监控里灌两条同源噪音（实测一次加载 2 条
     * `[ClientError]`）。这里只把 `status` 挂在 error 上、照常 reject ——
     * 调用方仍能识别并引导验证，监控侧不再污染。
     *
     * 另一个动作是**通知宿主**：本应用常被以 iframe 嵌入后台，自己没有验证页
     * （见 `utils/challenge-bridge.ts` 的文件头）。
     */
    if (error.response?.status === 428) {
      notifyHostChallengeRequired();
      const challengeError = new Error(
        humanizeApiMessage(backendMessage, '需要完成人机验证后才能继续访问')
      ) as Error & {
        status?: number;
      };
      challengeError.status = 428;
      return Promise.reject(challengeError);
    }

    if (backendMessage) {
      // 同上：日志留原始码，界面只看到说明
      reportError(new Error(backendMessage), `[API Error] status=${error.response?.status}`);
      return Promise.reject(new Error(humanizeApiMessage(backendMessage)));
    }

    console.error(error.message || '网络异常');
    return Promise.reject(error);
  }
);

/**
 * 跳转登录页（避免 401 死循环：Session 模式无 token 可刷新）
 * 保留当前 URL 作 redirect 参数，登录后可回跳
 */
interface RedirectFn {
  (): void;
  _locked: boolean;
}
const redirectToLogin: RedirectFn = () => {
  // 防抖：并发多个 401 时只跳一次
  if (redirectToLogin._locked) return;
  redirectToLogin._locked = true;
  // 清残留凭证（sid/sid_r 由后端清，这里清前端侧 localStorage 等）
  // 注意：不要清 device_id cookie（跨账号复用，设备标识需保留）
  try {
    const current = window.location.pathname + window.location.search;
    // 按设备形态选登录页：手机上进移动端全屏页，避免桌面紧凑页在手机上体验差
    // 🔴 整页跳转不走路由，必须自己拼挂载前缀（`appUrl`）：产物 base 是 `'./'`，
    //    深链在 `/auth/authorize` 时写 `/mini-login` 会跳到站点根的 404。
    const loginUrl = isMobileViewport()
      ? appUrl(`m/login?redirect=${encodeURIComponent(current)}`)
      : appUrl(`mini-login?from=mini&redirect=${encodeURIComponent(current)}`);
    window.location.href = loginUrl;
  } catch {
    window.location.href = isMobileViewport() ? appUrl('m/login') : appUrl('mini-login');
  }
};
redirectToLogin._locked = false;
/**
 * 风险拦截响应（后端 `__risk__` 字段）——窄接口，只声明前端用到的成员。
 * 载荷可能出现在 `res.data.__risk__`（已解包）或 `res.data.data.__risk__`（信封嵌套）两层。
 */
interface RiskBlockPayload {
  level: string;
  verifyToken?: string;
  reasons?: string[];
  message?: string;
  /** 本次命中风险所属会话的应用 id（共享系统候选表可能选中别的应用会话，回传它才能验到同一会话） */
  appId?: string | null;
}

/** handleRiskBlock 的入参：既能接拦截器里的 AxiosResponse，也能接 error 分支手搓的 { data, config } */
interface RiskBlockInput {
  data?: { __risk__?: RiskBlockPayload; data?: { __risk__?: RiskBlockPayload }; message?: string };
  config?: AxiosRequestConfig;
}

/** 从任意响应形态里提取 __risk__ 载荷（顶层或信封嵌套一层） */
function extractRisk(data: RiskBlockInput['data']): RiskBlockPayload | undefined {
  return data?.__risk__ || data?.data?.__risk__;
}

async function handleRiskBlock(res: RiskBlockInput): Promise<unknown> {
  const risk = extractRisk(res.data);
  if (!risk || risk.level !== 'warn' || !risk.verifyToken) {
    return Promise.reject(new Error(res.data?.message || '请求被拦截'));
  }
  // 动态导入 + 挂载弹窗（避免 request.ts 强依赖组件）
  const { createApp } = await import('vue');
  const SliderCaptcha = (await import('@/components/common/SliderCaptcha.vue')).default;

  return new Promise((resolve, reject) => {
    const container = document.createElement('div');
    document.body.appendChild(container);

    // SliderCaptcha 内部自管开关，关闭靠 onClose 回调，无需外部 ref 绑定
    const app = createApp(SliderCaptcha, {
      isOpen: true,
      verifyToken: risk.verifyToken,
      reasons: risk.reasons || [],
      appId: risk.appId || '',
      onClose: () => {
        cleanup();
        reject(new Error('用户取消人机验证'));
      },
      onSuccess: () => {
        cleanup();
        // 验证通过，重发原请求（基准已更新，不再拦截）。
        // config 可能缺失（error 分支手搓入参时）→ 缺失则直接 reject，避免 `service(undefined)`。
        if (res.config) {
          resolve(service(res.config));
        } else {
          reject(new Error('验证通过但缺少原始请求配置，请重试'));
        }
      }
    });
    app.mount(container);

    function cleanup() {
      app.unmount();
      if (container.parentNode) container.parentNode.removeChild(container);
    }
  });
}

export default service;
