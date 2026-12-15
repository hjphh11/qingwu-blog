import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import vercel from '@astrojs/vercel';
import tailwindcss from '@tailwindcss/vite';
import qingwuWarm from './src/lib/shiki-qingwu.mjs';

// https://astro.build/config
export default defineConfig({
  // 站点主域名统一用**带 www** 的写法（canonical / OG / RSS / sitemap 都以它为准）
  site: 'https://www.qingwu.ink',
  // 页面静态预渲染，适配器同时打包剩余的服务端端点。
  outDir: process.env.QINGWU_STAGE === '1' ? './.dist-next' : './dist',
  adapter: vercel(),
  // 后台不进 sitemap：它本来就叫 noindex，别一边禁止收录一边把地址交出去
  integrations: [react(), mdx(), sitemap({
    filter: (page) => !page.includes('/admin') && !page.includes('/drafts'),
    // public/ 里的独立文章页 sitemap 扫不到，手动补一条（《给友文开了一个窗户》）
    customPages: ['https://www.qingwu.ink/blog/friend-window/'],
  })],
  /*
   * 代码块高亮：换成自定义暖棕主题（见 src/lib/shiki-qingwu.mjs）。
   * 默认 github-dark 的蓝黑底压在这站的奶油纸张上太跳 —— 深色块本身没问题，
   * 问题是色相：这里是暖棕底 + 玫瑰/琥珀/陶土的语法色，和 token 同源。
   * 换主题只影响构建产物（Shiki 在构建期把颜色内联到每个 span），不需要客户端脚本。
   */
  markdown: {
    shikiConfig: {
      theme: qingwuWarm,
    },
  },
  // 本地改界面时那根黑色浮动工具条会压住页面内容，截图和肉眼都碍事
  devToolbar: { enabled: false },
  // 默认只绑 IPv6 的 [::1]，某些机器上 http://127.0.0.1:4321 连不上；
  // 显式绑 IPv4 回环，预览地址就固定成 http://127.0.0.1:4321
  server: { host: '127.0.0.1', port: 4321 },
  vite: {
    plugins: [tailwindcss()],
    /*
     * 本地预览后台：`astro dev` 只负责页面，数据在 `worker/` 那份 Worker 里。
     * 线上是 nginx 把 `/api/` 转给 Worker（**去掉前缀**），这里做同一件事，
     * 所以前端那套 `fetch('/api/admin/...')` 一行都不用改，同源也不会有 CORS。
     *
     * Worker 不在时页面照常打开，依赖接口的数据会加载失败。
     */
    server: {
      proxy: {
        // 本地预览时把 /api/* 整体转给 Worker，**与线上同源**：
        // 会话 cookie（q_sess）在 dev 下也能正常带上，跨源那套 CORS/凭证问题不会在本地冒出来。
        // 线上走 nginx 的 location /api/，行为一致（都去前缀）。
        '/api': {
          target: process.env.QINGWU_WORKER_DEV || 'http://127.0.0.1:8799',
          rewrite: (p) => p.replace(/^\/api/, ''),
        },
      },
    },
  },
});
