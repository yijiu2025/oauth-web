/**
 * 挂载前缀（history base）—— **单一来源**
 *
 * 登录页产物可能被挂到任意前缀（生产是 `/auth/`，dev 是 `/`），所以 `vite.config.ts`
 * 把 `base` 设成相对路径 `'./'`：同一份 dist 才能复用。相对路径解决的是**静态资源**
 * （`./assets/x.js` 由 `<base href>` 解析），它**不解决路由 base** —— 这两件事必须分开算：
 *   · `router/index.ts` 的 `createWebHistory(base)` —— 决定能不能匹配到路由；
 *   · `utils/request.ts` 的 401 跳转 —— 决定「登录页在哪」。
 *
 * 🔴 不能把 `import.meta.env.BASE_URL` 直接喂给 `createWebHistory`：`base: './'` 时它是
 *    `'./'`，vue-router 的 `normalizeBase` 会归一成 `'/'`（`'/' + './'` 再剥尾斜杠），
 *    于是 `stripBase('/auth/', '/.')` 匹配失败、路径原样返回 `/auth/` —— **整站每条路由
 *    都落 404**，而且不报错、控制台干净，只有页面上一个「页面未找到」。2026-12 真踩过。
 *
 * 取值顺序：
 *   1. 后端注入的 `<base href="/auth/">`（生产挂子路径时唯一可靠来源，
 *      见 `src/framework/ingress/http/web-apps.js` 的 `injectBase`）；
 *   2. 构建期 `BASE_URL`：`'./'` 的语义就是站点根 `/`。
 *
 * 🔴 不能直接读 `document.baseURI`：没有 `<base>` 标签时它会退化成**当前文档 URL**，
 *    于是深链 `/auth/authorize` 得到 base `/auth/authorize`、路由被解析成 `/` ——
 *    授权页会静默渲染成登录页（dev 下必然发生，Vite 的 index.html 没有 base 标签）。
 *
 * 相对 href 一律按站点根解析（`new URL(href, origin + '/')`），不做文档 URL 相对：
 * 文档 URL 在深链下自带路径段，解析结果会漂移。
 *
 * @author yijiu2025
 * @since 2026-12-08
 */

/**
 * 推导挂载前缀
 *
 * @returns 形如 `/` 或 `/auth/` 的路径前缀（必以 `/` 结尾）
 */
export function historyBase(): string {
  const href = document.querySelector('base[href]')?.getAttribute('href')?.trim();
  const raw = href || import.meta.env.BASE_URL || '/';
  if (raw === '.' || raw === './') return '/';
  const path = new URL(raw, `${window.location.origin}/`).pathname;
  return path.endsWith('/') ? path : `${path}/`;
}

/**
 * 应用内路径 → 可整页导航的绝对路径
 *
 * 整页导航（`window.location.href / replace`）不走路由，因此**必须自己拼前缀**：
 * 产物 base 是 `'./'`，深链在 `/auth/authorize` 时写相对地址会拼成
 * `/auth/authorize/mini-login`（404）。
 *
 * 已经带前缀的入参原样返回（幂等），避免「回跳目标本身就是全路径」时被拼两次。
 *
 * @param path 应用内路径（可带 query，可带或不带前导 `/`）
 * @returns 带挂载前缀的绝对路径
 */
export function appUrl(path: string): string {
  const base = historyBase();
  const rel = String(path).replace(/^\/+/, '');
  // 幂等保护：调用方可能已经传了 `/auth/mini-login`（如 401 拦截器用
  // `location.pathname` 拼回跳地址）。只有真落在前缀内才认，避免把
  // `/authorize` 这类恰好以相同字母开头的路径误判成已带前缀。
  if (base !== '/' && (rel === base.slice(1, -1) || rel.startsWith(base.slice(1)))) {
    return `/${rel}`;
  }
  return `${base}${rel}`;
}
