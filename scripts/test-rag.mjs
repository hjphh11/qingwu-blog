// 清吾 · RAG 检索自测
//
// 用法：
//   1) 先构建一次（生成 dist/client/rag-index.json）：npm run build
//   2) node scripts/test-rag.mjs
//
// 它用 esbuild 把 worker/src/rag/core.ts 打成内存模块，拿真实索引跑一组
// 访客常见问题，检查「该召回的召回了、纯寒暄不乱塞资料」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexPath = path.join(root, 'dist', 'client', 'rag-index.json');
if (!fs.existsSync(indexPath)) {
  console.error('缺少 dist/client/rag-index.json，请先运行 npm run build');
  process.exit(1);
}
const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));

const require = createRequire(path.join(root, 'worker', 'package.json'));
const esbuild = require('esbuild');
const built = await esbuild.build({
  entryPoints: [path.join(root, 'worker', 'src', 'rag', 'core.ts')],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'neutral',
  target: 'es2022',
});
const mod = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

const cases = [
  { q: '你这个网站是用什么搭的？', page: '/', expect: /Astro|技术栈|服务器|Cloudflare/ },
  { q: '怎么申请友链？', page: '/friends/', expect: /友链|申请/ },
  { q: '友链有什么要求吗', page: '/friends/', expect: /HTTPS|互换|要求/ },
  { q: '爱弥斯是谁呀', page: '/about/', expect: /爱弥斯|鸣潮|电子幽灵/ },
  { q: '你做过什么项目？', page: '/projects/', expect: /环境检测|清吾 API|项目/ },
  { q: '音乐馆有多少首歌', page: '/music/', expect: /歌|首|鸣潮/ },
  { q: '这篇文章讲了什么？', page: '/blog/ai-auto-reply-guards', expect: /简介|小爱|自动回复|闸/ },
  { q: '最近写了什么文章', page: '/', expect: /文章目录|最近|篇/ },
  { q: '怎么联系站长呀', page: '/about/', expect: /联系|留言|邮件/ },
  { q: '长亭是什么', page: '/chat/', expect: /聊天室|长亭/ },
  { q: '怎么登录和注册', page: '/login/', expect: /邮箱|登录|验证码/ },
  { q: '画市有多少张图', page: '/gallery/', expect: /画市|图片墙|张/ },
  { q: '这篇文章的配色是怎么定的', page: '/blog/emis-palette-tokens', expect: /配色|token|颜色|绯红/ },
  { q: '你好呀', page: '/', expect: null },
  { q: '沙发', page: '/blog/hello-astro', expect: null },
];

const verbose = process.argv.includes('-v') || process.argv.includes('--verbose');
let failed = 0;

for (const c of cases) {
  const block = mod.buildRagBlock(index, { query: c.q, page: c.page });
  const top = mod.debugRag(index, c.q, c.page, 3);

  let ok;
  if (c.expect === null) ok = block === '';
  else ok = c.expect.test(block);
  if (!ok) failed++;

  console.log(`${ok ? 'PASS' : 'FAIL'}  「${c.q}」（${c.page}）`);
  if (verbose || !ok) {
    for (const t of top) console.log(`      ${t.score}  《${t.title}》· ${t.section}`);
    console.log(`      block: ${block ? block.split('\n').slice(1).join(' | ').slice(0, 180) : '（空）'}`);
  } else if (block) {
    const first = block.split('\n')[1] ?? '';
    console.log(`      → ${first.slice(0, 90)}`);
  } else {
    console.log('      → （不注入资料）');
  }
}

console.log(`\n${cases.length - failed}/${cases.length} 通过`);
process.exit(failed ? 1 : 0);
