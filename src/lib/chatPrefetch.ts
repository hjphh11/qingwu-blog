/**
 * 长亭 · 首屏预取（2027-01-02）
 *
 * `/chat/` 是 `client:only="react"` 岛：要等 ChatRoom 那组 JS 全下完、组件挂载，
 * 才会发 `POST /api/chat/session`、才会去拉 matrix-js-sdk。网络一慢，骨架屏
 * 「正在推开长亭的门…」就要挂好几秒。
 *
 * 这里做两件提前量（都不改数据流，只是把「稍后才做的事」提前）：
 *   1. 页面 HTML 里的内联脚本先把 `/api/chat/session` 发出去（见 chat/index.astro），
 *      结果挂在 `window.__qwChatSessionP`，ChatRoom 挂载后直接接这个 Promise；
 *   2. 会话一旦返回 ok（= 登录/访客身份有效），立刻预取 matrix-js-sdk 的包 ——
 *      这样等组件挂载时 SDK 已经在内存里；未登录的访客不预取，不浪费 1MB。
 */
export function prefetchChatSdk(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as { __qwChatSessionP?: Promise<Response | null> };
  const p = w.__qwChatSessionP;
  if (!p) return;
  p.then((res) => {
    if (res && res.ok) void import('matrix-js-sdk');
  }).catch(() => {
    /* 会话都没有就不预取 */
  });
}
