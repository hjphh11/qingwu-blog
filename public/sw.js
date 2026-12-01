/*
 * 长亭的 Service Worker —— 只为「关掉页面也能被叫到」存在。
 *
 * 后端发的是**空载荷**推送（见 worker/src/chat/push.ts 的说明）：
 * 不做 aes128gcm 那套加密，收到就直接弹一条固定文案，点开回长亭。
 *
 * 注意：这个文件在 `public/sw.js`，线上就是 `/sw.js`。改了之后：
 *   · 浏览器最多 24 小时才会自己更新一次 SW；
 *   · 想立刻生效要在 DevTools → Application → Service Workers 点 Update。
 * 所以非必要别在这里堆逻辑，它不好调试。
 */

self.addEventListener('install', () => {
  // 新版本立刻接替旧版本，不然用户要关掉所有标签页才生效
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let title = '长亭有人说话';
      let body = '点开看看；不看也行，消息都还在。';
      let url = '/chat/';

      // 载荷为空时 event.data 是 null —— 这是当前的设计，不是异常
      try {
        const data = event.data ? event.data.json() : null;
        if (data && typeof data.title === 'string') title = data.title;
        if (data && typeof data.body === 'string') body = data.body;
        if (data && typeof data.url === 'string') url = data.url;
      } catch {
        /* 不是 JSON 就当空载荷 */
      }

      await self.registration.showNotification(title, {
        body,
        tag: 'changting', // 同 tag 会互相替换，不会堆一屏
        renotify: true,
        icon: '/images/avatar.webp',
        badge: '/images/avatar.webp',
        data: { url },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/chat/';

  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // 已经开着长亭就聚焦，别再多开一个标签页
      for (const c of all) {
        if (typeof c.url === 'string' && c.url.includes('/chat')) {
          await c.focus();
          return;
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
