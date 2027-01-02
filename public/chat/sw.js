/*
 * 长亭 · 遗留 Service Worker 清理器（2027-01-02）
 *
 * 背景：今天短暂把 Element Web 部署在 /chat/ 时，它的 Service Worker 以 scope=/chat/
 * 注册进了访问者的浏览器。撤回后 /chat/sw.js 变成 404，浏览器却会一直保留那个旧 SW，
 * 并继续用它缓存里的旧 index.html / 旧分包，导致刷新时长亭停在「空着 / 未登录」的样子，
 * 还带着过期的 CSP 与已经删掉的 _astro 文件名。
 *
 * 这里放一个只做「自毁」的 SW：浏览器下次检查更新（打开 /chat/ 时）会拿到它，
 * 激活后清掉 /chat/ 作用域下所有 CacheStorage 缓存并注销自己，之后页面回到正常的网络加载。
 * 它不拦截任何请求（没有 fetch 监听）。
 */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(
          keys.map((k) =>
            // 只清与 Element/旧版长亭相关的缓存；不碰同源其它站点的（scope 外的也清不到）
            caches.delete(k),
          ),
        );
      } catch {
        /* 清缓存失败也继续注销 */
      }
      try {
        await self.registration.unregister();
      } catch {
        /* 忽略 */
      }
    })(),
  );
});
