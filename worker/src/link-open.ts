// 清吾 · 友文「站内开窗」的两个后端接口
//
// 契约：
//   GET /link-embed?url=<绝对URL>  → `{ ok, embeddable, reason }`
//        只读响应头，不读正文。给前端决定「装 iframe 还是转阅读模式」。
//   GET /link-read?url=<绝对URL>   → `{ ok, title, site, published, html, words }`
//        抓回原文 HTML，抽正文、白名单清洗、相对链接绝对化，交给前端自己排版。
//
// 为什么要两个接口而不是一个：
//   能内嵌的站（18 个友链里 12 个）只需要读头，读头比读全文便宜一个数量级，
//   而为这 12 个站白抓一遍全文纯属浪费对方带宽。先问一句再决定，是这件事的公道做法。
//
// 三条安全铁律（和 /link-click 同源）：
//   1. **只抓友链白名单里的 host**（含其子域）。这是唯一真正的边界 ——
//      参数里给个任意 URL 就能让服务器去访问，那是教科书 SSRF，而且会把
//      站长 IP 变成别人的扫描器。
//   2. **出站仍走 safeFetch**：https + 公网 + 只跟一跳同站重定向，
//      防「对方 302 到 127.0.0.1:8792」把内网 sidecar 摸出来。
//   3. **返回给前端的 HTML 必须过白名单清洗**。这段 HTML 会被塞进本站 DOM，
//      对方页面里一句 `<img src=x onerror=...>` 就是本站的 XSS —— 清洗不是可选项。
//
// 还有一个前提要知道：本文件判定的「不可嵌」，浏览器和我们的口径**未必一致**
// （对方可能按 UA / IP 变脸）。所以前端任何时候都保留「去原文」这条退路。
import type { Env } from './types';
import { FRIEND_HOSTS, isPrivateHostname, safeFetch } from './links-refresh';
import { json, originAllowed, parseOrigins } from './util';

/**
 * 探测和读正文用的 UA。
 *
 * 为什么在这里「装成浏览器」而不是老实报 `qingwu-links`：
 * 这个功能的定位是**替访客打开一扇窗**，访客点下去本来就该看到人看到的那一页。
 * 用抓取器 UA 去问，WordPress 的安全插件、Cloudflare 的挑战页都会给出与访客
 * 不同的答案（403 / 验证页），于是好好的站被误判成「打不开」。
 * RSS 探测那边仍然用诚实 UA —— 那是后台任务，不是替人看页面。
 */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 正文最多读这么多字节。超过就截断 —— 但截断会切断标签，见 dropScriptBlocks 的注释。 */
const READ_CAP = 900_000;

/** 抽出来的正文最多这么多字，防「整站首页被当成正文」时把 JSON 撑爆。 */
const MAX_WORDS = 60_000;

/** 可嵌性缓存多久。对方改响应头是低频事件，6 小时足够新鲜。 */
const EMBED_TTL = 6 * 3600_000;
const EMBED_CACHE_MAX = 200;

interface EmbedVerdict {
  embeddable: boolean;
  reason: string;
  at: number;
}

/**
 * 可嵌性缓存放在**进程内存**里，不落 D1。
 *
 * 理由：这只是个「省一次出站请求」的加速层，丢了完全无副作用；
 * 而落库要加迁移、要在服务器上跑 migrate、还要处理归档只读那份的写口 ——
 * 为一张随时可以重建的缓存表付这些代价不值。
 */
const embedCache = new Map<string, EmbedVerdict>();

function cacheGet(key: string): EmbedVerdict | null {
  const hit = embedCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > EMBED_TTL) {
    embedCache.delete(key);
    return null;
  }
  return hit;
}

function cacheSet(key: string, verdict: { embeddable: boolean; reason: string }) {
  // 简单上限：满了就清空。十几条记录的场景，LRU 是过度设计。
  if (embedCache.size >= EMBED_CACHE_MAX) embedCache.clear();
  embedCache.set(key, { ...verdict, at: Date.now() });
}

/**
 * 目标地址是否允许抓。
 *
 * 白名单比对要用「去 www + 小写」的归一值（FRIEND_HOSTS 天生是这个形状），
 * 同时放行白名单站的子域 —— 有些站正文在 `blog.example.com` 上，
 * 而友链登记的是 `example.com`，不放行子域会把它判成非法。
 */
function allowTarget(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (isPrivateHostname(u.hostname)) return null;
  const host = u.hostname.replace(/^www\./i, '').toLowerCase();
  const hit = FRIEND_HOSTS.includes(host) || FRIEND_HOSTS.some((f) => host.endsWith(`.${f}`));
  return hit ? u : null;
}

function withCors(request: Request, env: Env) {
  const origin = request.headers.get('origin') || '';
  const headers: Record<string, string> = {};
  if (origin && originAllowed(origin, parseOrigins(env.ALLOWED_ORIGINS))) {
    headers['access-control-allow-origin'] = origin;
  }
  return headers;
}

/**
 * 从响应头判定「浏览器能不能把它装进 iframe」。
 *
 * 只认两家说了算的：X-Frame-Options 与 CSP 的 frame-ancestors。
 *   · `ALLOW-FROM` 早已被所有现代浏览器忽略，不当真（当真会放过本该拒的站）
 *   · `Content-Security-Policy-Report-Only` 不强制，直接无视
 *   · frame-ancestors 里出现 `*`、`https:`、或明确写给 qingwu.ink 的，才算放行
 */
function judgeHeaders(headers: Headers): { embeddable: boolean; reason: string } {
  const xfo = (headers.get('x-frame-options') || '').toLowerCase().trim();
  if (xfo.startsWith('deny')) return { embeddable: false, reason: 'xfo-deny' };
  if (xfo.startsWith('sameorigin')) return { embeddable: false, reason: 'xfo-sameorigin' };

  const csp = headers.get('content-security-policy') || '';
  const m = /frame-ancestors([^;]*)/i.exec(csp);
  if (m) {
    const v = (m[1] || '').toLowerCase();
    if (v.includes("'none'")) return { embeddable: false, reason: 'csp-none' };
    const ok = /(^|[\s])https:(\s|$)/.test(v) || /(^|[\s])\*(\s|$)/.test(v) || v.includes('qingwu.ink');
    if (!ok) return { embeddable: false, reason: 'csp-ancestors' };
  }

  return { embeddable: true, reason: 'ok' };
}

/** GET /link-embed */
export async function getLinkEmbed(request: Request, env: Env): Promise<Response> {
  const headers = withCors(request, env);

  /**
   * 来源校验和别的只读接口一个口径：不带 Origin（服务端转发/同源）就放过，
   * 带了但不在白名单才拒绝。挡不住 curl，真正的边界是上面的白名单。
   */
  const origin = request.headers.get('origin');
  if (origin && !originAllowed(origin, parseOrigins(env.ALLOWED_ORIGINS))) {
    return json({ ok: false, embeddable: false, reason: 'bad_origin' }, 200, headers);
  }

  const url = new URL(request.url).searchParams.get('url') || '';
  const target = allowTarget(url);
  if (!target) return json({ ok: false, embeddable: false, reason: 'not_friend' }, 200, headers);

  const key = target.hostname.replace(/^www\./i, '').toLowerCase();
  const cached = cacheGet(key);
  if (cached) {
    allowBrowserCache(headers, 6 * 3600);
    return json({ ok: true, embeddable: cached.embeddable, reason: cached.reason }, 200, headers);
  }

  const res = await safeFetch(target.toString(), 6000, BROWSER_UA);
  if (!res) {
    /**
     * ⚠️ 抓不到**不等于**不能嵌。
     *
     * 对方可能只是拒绝了这个位机的 IP，而访客的浏览器正好打得开。
     * 这里给 `embeddable: true` 是刻意的：真让 iframe 去试，试不通前端有兜底，
     * 「因为我们探测失败就不许访客看」才是更糟的错。
     * 但**不写缓存** —— 我们并没有真的得出结论。
     */
    return json({ ok: true, embeddable: true, reason: 'unknown' }, 200, headers);
  }

  const verdict = judgeHeaders(res.headers);
  // 头读完就没用了，正文一个字节都不该从对方那里拉走
  try {
    await res.body?.cancel();
  } catch {
    /* 取消失败无所谓，连接自己会断 */
  }
  cacheSet(key, verdict);
  allowBrowserCache(headers, 6 * 3600);
  return json({ ok: true, embeddable: verdict.embeddable, reason: verdict.reason }, 200, headers);
}

/**
 * 让浏览器把结论/正文缓存一会儿。
 *
 * 只写 `private`：CORS 的 ACAO 是按请求的 Origin 回显的，公共缓存会把
 * A 站的源串给 B 站；`Vary: Origin` 一并带上。失败与 `unknown` 不加 —— 那些要立刻重试。
 */
function allowBrowserCache(headers: Record<string, string>, seconds: number) {
  headers['cache-control'] = `private, max-age=${seconds}`;
  headers['vary'] = 'Origin';
}

// ——————————————————————————————————————————————
// 阅读模式：抓、抽、洗
// ——————————————————————————————————————————————

/**
 * 读响应体到 `cap` 字节（真截断，不是读全了再 slice）。
 * 和 links-refresh 里那份的区别：这里要**原始字节**，因为接下来要按页面声明的
 * charset 解码 —— 论坛类站点还有 GBK 的，先按 utf-8 解出满屏乱码再猜就晚了。
 */
async function readBytesCapped(res: Response, cap: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(await res.arrayBuffer()).subarray(0, cap);

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
      if (total >= cap) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch {
    /* 读一半断了就把读到的用上：半页正文也好过空手 */
  }

  const out = new Uint8Array(Math.min(total, cap));
  let off = 0;
  for (const c of chunks) {
    const n = Math.min(c.byteLength, cap - off);
    out.set(c.subarray(0, n), off);
    off += n;
    if (off >= cap) break;
  }
  return out;
}

/** 从字节流头部嗅 charset。认不出就 utf-8（绝大多数站的默认）。 */
function sniffCharset(bytes: Uint8Array): string {
  let head = '';
  const n = Math.min(bytes.byteLength, 2048);
  for (let i = 0; i < n; i++) head += String.fromCharCode(bytes[i]!);
  const m = /charset\s*=\s*["']?([a-z0-9_-]+)/i.exec(head);
  const c = (m?.[1] || '').toLowerCase();
  if (/^(gb2312|gbk|gb18030)$/.test(c)) return 'gbk';
  return 'utf-8';
}

function decodeHtml(bytes: Uint8Array): string {
  const cs = sniffCharset(bytes);
  try {
    return new TextDecoder(cs).decode(bytes);
  } catch {
    // workerd 不一定带全 ICU：解码器不认这个编码就退回 utf-8，别让整页挂掉
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (raw, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : raw;
    }
    return ENTITIES[body.toLowerCase()] ?? raw;
  });
}

function metaOf(html: string, names: string[]): string {
  for (const name of names) {
    // property/name 两种写法都认，属性顺序不固定，所以整段 <meta ...> 里找
    const re = new RegExp(`<meta\\b[^>]*(?:property|name)\\s*=\\s*["']${name}["'][^>]*>`, 'i');
    const tag = re.exec(html)?.[0];
    if (!tag) continue;
    const content = /content\s*=\s*(["'])([\s\S]*?)\1/i.exec(tag)?.[2];
    if (content && content.trim()) return decodeEntities(content.trim());
  }
  return '';
}

/**
 * 先把脚本、样式整块摘掉，再交给 HTMLRewriter。
 *
 * ⚠️ 这**不是**多余的重复劳动，是修一个实测踩到的坑：
 *    iamyukino.cn 那种 Astro 站，整页 1.15MB，正文数据以 JSON 内联在十几段 `<script>` 里。
 *    按字节截断到 cap 时，很可能正好断在一段 `<script>` 中间 ——
 *    而 HTMLRewriter 遇到「未闭合的 script」会把**它之后的所有内容**都当成脚本文本吞掉，
 *    结果 900KB 的页面洗出来只剩 13KB，正文一个字不剩（表现为 `no_text`，极难看出是截断的锅）。
 *
 *    先正则摘掉完整的 script/style 块，再把末尾那段「开了没关」的尾巴砍掉，
 *    送进 HTMLRewriter 的就是一份结构完整、且只有 1/10 大小的文档。
 */
function dropScriptBlocks(html: string): string {
  let out = html
    .replace(/<!doctype[^>]*>/gi, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');

  // 截断留下的未闭合尾巴：最后一个 <script 比最后一个 </script 更靠后 ⇒ 从那里截掉
  for (const tag of ['script', 'style']) {
    const open = out.toLowerCase().lastIndexOf(`<${tag}`);
    const close = out.toLowerCase().lastIndexOf(`</${tag}`);
    if (open > close) out = out.slice(0, open);
  }
  return out;
}

/** 页面标题：优先 og:title，退回 <title>（去掉站名尾巴） */
function pickTitle(html: string): string {
  const og = metaOf(html, ['og:title', 'twitter:title']);
  if (og) return og;
  const raw = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '';
  return decodeEntities(raw.replace(/\s+/g, ' ').trim());
}

function pickPublished(html: string): string {
  const meta = metaOf(html, [
    'article:published_time', 'og:article:published_time', 'datePublished',
    'publishdate', 'pubdate', 'date', 'og:release_date',
  ]);
  if (meta) return meta;
  return /\bdatetime\s*=\s*["'](\d{4}-\d{2}-\d{2}[^"']*)["']/i.exec(html)?.[1] || '';
}

/** 纯文字长度（去掉脚本与标签）—— 质量门用 */
function textLength(frag: string): number {
  return frag
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}

/**
 * 正文的起止边界。
 *
 * 起点只认「段落级」标签，**不认 ul/ol/img** —— 导航菜单大多是 ul 或散落的 a，
 * 一放进来就会把菜单当正文开头。结尾同理，切到最后一个段落级闭合为止。
 *
 * 代价：开头是纯图片的文章（摄影博客）会被切掉开头的图。
 * 这个代价我认 —— 比起把一整条导航塞进阅读模式，丢一张首图伤害小得多。
 */
const CONTENT_START = /<(p|h[1-6]|figure|pre|blockquote|table)\b/i;
const BLOCK_END = /<\/(p|h[1-6]|figure|pre|blockquote|table)>/gi;

function trimToContent(fragment: string): string {
  const start = fragment.search(CONTENT_START);
  if (start < 0) return fragment;

  BLOCK_END.lastIndex = start;
  let end = -1;
  let m: RegExpExecArray | null;
  while ((m = BLOCK_END.exec(fragment))) end = m.index + m[0].length;

  if (end <= start) return fragment;
  // 收尾顺手清掉空段落（很多主题留一堆 `<p>&nbsp;</p>` 占位）
  return fragment
    .slice(start, end)
    .replace(/<p\b[^>]*>(?:\s|&nbsp;|&#160;)*<\/p>/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * 段落质量：字数 / 链接密度 / 段落数。
 *
 * 这是「宁可失败也别给一屏垃圾」的闸门 —— 抽不出来时前端会显示
 * 「这扇窗打不开，去原文看」，那比递一堆导航文字诚实。
 */
function paragraphQuality(fragment: string): { words: number; density: number; paragraphs: number } {
  const ps = fragment.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi) || [];
  let words = 0;
  let inLinks = 0;
  let paragraphs = 0;
  for (const p of ps) {
    const len = textLength(p);
    words += len;
    if (len >= 2) paragraphs += 1;
    for (const a of p.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gi)) inLinks += textLength(a[0]);
  }
  return { words, density: words ? inLinks / words : 1, paragraphs };
}

/** 要整个丢掉、一个字节都不留的标签 */
const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'iframe', 'object', 'embed', 'form', 'input', 'button',
  'select', 'textarea', 'option', 'svg', 'canvas', 'video', 'audio', 'source', 'track',
  'link', 'meta', 'base', 'template', 'math', 'dialog',
  // 语义化的「页面外壳」：导航、侧栏、页脚、头图区。
  // 删掉它们比靠「去头去尾」切干净得多 —— 有些主题的侧栏在正文之后、页脚之前，
  // 中间夹着一堆 `<p>`（标签云、最近评论），只切两头是切不掉的。
  'nav', 'aside', 'footer', 'header', 'head',
]);

/**
 * 允许出现在输出里的标签。**不在这个集合里的一律「拆壳留内容」**
 * （div / section / span / article / custom-element 都是这么处理的）。
 *
 * 为什么默认拆壳而不是默认丢弃：
 *   博客主题的正文被包在十几层 div 里，只留 p/h1/a/img 这些语义标签就够排版了，
 *   而拆壳后导航、侧栏自然退化成散落的链接文字，后面的「去头去尾」才切得准。
 */
const KEEP_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'code', 'em', 'strong', 'b', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'sub', 'sup',
  'br', 'hr', 'a', 'img', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
]);

/** 空元素：没有闭合标签 */
const VOID_TAGS = new Set(['br', 'hr', 'img']);

/**
 * HTML 里从来不需要闭合标签的元素。
 *
 * ⚠️ `<source>` 必须在这里：`<picture><source ...><img></picture>` 里
 * source 是不闭合的，若把它当容器开始跳过，就会一路吞到文件末尾 ——
 * 实测 seasir.top 整篇正文因此消失（stuck='source'）。
 */
const VOID_ANY = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** 允许保留的属性。别的（`style`、`class`、`id`、所有 `on*`、`srcset`）一律删。 */
const KEEP_ATTR = new Set([
  'href', 'src', 'alt', 'title', 'datetime', 'cite', 'colspan', 'rowspan', 'start', 'reversed', 'value',
]);

function absoluteUrl(raw: string, base: string): string | null {
  try {
    const u = new URL(raw.trim(), base);
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') return u.toString();
    // javascript:/data:text/html/... 之类一律不留（`data:image/*` 在 img 那边另判）
    return null;
  } catch {
    return null;
  }
}

/** 从 start 处的 `<` 找到标签结束的 `>`（跳过引号内的 `>`）。找不到 = 截断的尾巴。 */
function findTagEnd(s: string, start: number): number {
  let quote = '';
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '>') return i;
  }
  return -1;
}

/** 解析标签里的属性（只用于白名单过滤，不追求完整的 HTML 语法） */
function parseAttrs(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  const body = raw
    .replace(/^<\/?[a-zA-Z][a-zA-Z0-9:-]*/, '')
    .replace(/\/?>$/, '');
  for (const m of body.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    const name = (m[1] || '').toLowerCase();
    if (!name || map.has(name)) continue;
    map.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return map;
}

/** 图片地址：优先真 src，退回懒加载属性，再退回 srcset 第一项 */
function pickImageSrc(attrs: Map<string, string>, base: string): string | null {
  const direct = ['src', 'data-src', 'data-original', 'data-lazy-src'];
  for (const key of direct) {
    const raw = attrs.get(key);
    // data:image 占位图不算，真地址在别的属性里
    if (!raw || /^\s*data:/i.test(raw)) continue;
    const abs = absoluteUrl(raw, base);
    if (abs) return abs;
  }
  const set = attrs.get('srcset') || attrs.get('data-srcset');
  if (set) {
    const first = set.split(',')[0]?.trim().split(/\s+/)[0];
    if (first) {
      const abs = absoluteUrl(first, base);
      if (abs) return abs;
    }
  }
  return null;
}

function escapeText(s: string): string {
  return s.replace(/&(?!#?[a-zA-Z0-9]+;)/g, '&amp;').replace(/</g, '&lt;');
}

/**
 * 白名单清洗（手写扫描器）。
 *
 * 为什么不用 HTMLRewriter：它没有 unwrap，而删掉一个**未闭合**的容器
 * （截断的页面、或者语法畸形的主题模板）会把后面全部内容一起吞掉 ——
 * iamyukino.cn 实测：900KB 页面洗出来只剩 13KB，正文一个字不剩，
 * 还因为 `remove()` 不报错而完全看不出来。
 * 这个扫描器只依赖「< ... >」与引号，行为完全可预测，也不会因为畸形输入静默丢内容。
 *
 * 输出直接进前端 `innerHTML`，所以边界是**白名单**：
 *   标签不在 KEEP_TAGS 就拆壳留内容；属性不在 KEEP_ATTR 就删；
 *   脚本/样式/表单/媒体一律连内容丢掉；`javascript:` 之类协议直接拒。
 */
function sanitizeHtml(html: string, base: string): { html: string; stuck: string } {
  const out: string[] = [];
  const n = html.length;
  let i = 0;
  let skipTag = '';
  let skipDepth = 0;

  /**
   * 每个「要整块跳过」的标签，最后一次闭合出现在哪里。
   *
   * 用处：判断某个开始标签往后**到底有没有**闭合标签。没有的话就只丢这一个标签，
   * 绝不进入跳过状态 —— 否则一个孤立的 `<script`（截断页面、或者被正则漏掉的）
   * 会把它后面整篇正文都吞掉，而且不报任何错。
   * 一次扫描建表，避免在每个标签处都 indexOf 全文。
   */
  const lastClose = new Map<string, number>();
  for (const m of html.matchAll(/<\/([a-zA-Z][a-zA-Z0-9:-]*)\b/g)) {
    lastClose.set((m[1] || '').toLowerCase(), m.index ?? 0);
  }

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out.push(escapeText(html.slice(i)));
      break;
    }
    if (lt > i) out.push(escapeText(html.slice(i, lt)));
    i = lt;

    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html.startsWith('<!', i) || html.startsWith('<?', i)) {
      const end = html.indexOf('>', i);
      i = end < 0 ? n : end + 1;
      continue;
    }

    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(i, i + 48));
    if (!m) {
      // 不是标签，是正文里的裸 `<`（"a < b" 这种）
      out.push('&lt;');
      i += 1;
      continue;
    }

    const isClose = m[1] === '/';
    const tag = (m[2] || '').toLowerCase();
    const end = findTagEnd(html, i);
    if (end < 0) break; // 截断的尾巴：剩下的不是一个完整标签，丢掉
    const raw = html.slice(i, end + 1);
    const selfClosing = /\/>$/.test(raw);
    i = end + 1;

    // 正在跳过的元素内部：只数同名标签的深度
    if (skipDepth > 0) {
      if (tag === skipTag && !selfClosing) skipDepth += isClose ? -1 : 1;
      continue;
    }

    if (SKIP_TAGS.has(tag)) {
      if (isClose || selfClosing || VOID_ANY.has(tag)) continue;
      // 后面没有闭合标签 ⇒ 这是个孤立的开始标签，只丢它一个
      const closePos = lastClose.get(tag);
      if (closePos === undefined || closePos < i) continue;
      skipTag = tag;
      skipDepth = 1;
      continue;
    }

    if (!KEEP_TAGS.has(tag)) continue; // 拆壳：标签本身不输出，内容照旧往后走

    if (isClose) {
      if (!VOID_TAGS.has(tag)) out.push(`</${tag}>`);
      continue;
    }

    if (VOID_TAGS.has(tag)) {
      if (tag === 'br') out.push('<br>');
      else if (tag === 'hr') out.push('<hr>');
      else {
        const src = pickImageSrc(parseAttrs(raw), base);
        // 没有可用地址的图直接摘掉，别留一个破图标在正文里
        if (src) out.push(`<img src="${escapeAttr(src)}" alt="${escapeAttr(parseAttrs(raw).get('alt') || '')}" referrerpolicy="no-referrer" loading="lazy" decoding="async">`);
      }
      continue;
    }

    // 其余保留标签：按白名单重建，属性只留 KEEP_ATTR 里的
    const attrs = parseAttrs(raw);
    const parts: string[] = [];
    for (const [name, value] of attrs) {
      if (!KEEP_ATTR.has(name)) continue;
      if (name === 'href' || name === 'src') {
        const abs = absoluteUrl(value, base);
        if (!abs) continue;
        parts.push(`${name}="${escapeAttr(abs)}"`);
      } else {
        parts.push(`${name}="${escapeAttr(value)}"`);
      }
    }

    if (tag === 'a') {
      // 外链一律新开：阅读模式里跳走会把「站内开窗」这件事变成假的
      if (!parts.some((p) => p.startsWith('href='))) {
        out.push('<a>');
        continue;
      }
      out.push(`<a ${parts.join(' ')} target="_blank" rel="noopener noreferrer">`);
      continue;
    }

    out.push(parts.length ? `<${tag} ${parts.join(' ')}>` : `<${tag}>`);
  }

  // 跳过一个元素却跳到了 EOF（未闭合的 script/svg 等）—— 内容不要了，标签也别留
  return { html: out.join(''), stuck: skipDepth > 0 ? skipTag : '' };
}

function escapeAttr(s: string): string {
  return s.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** GET /link-read */
export async function getLinkRead(request: Request, env: Env): Promise<Response> {
  const headers = withCors(request, env);

  const origin = request.headers.get('origin');
  if (origin && !originAllowed(origin, parseOrigins(env.ALLOWED_ORIGINS))) {
    return json({ ok: false, reason: 'bad_origin' }, 200, headers);
  }

  const url = new URL(request.url).searchParams.get('url') || '';
  const target = allowTarget(url);
  if (!target) return json({ ok: false, reason: 'not_friend' }, 200, headers);

  const res = await safeFetch(target.toString(), 8000, BROWSER_UA);
  if (!res) return json({ ok: false, reason: 'fetch' }, 200, headers);
  if (res.status >= 400) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return json({ ok: false, reason: `http_${res.status}` }, 200, headers);
  }

  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (type && !type.includes('html')) {
    return json({ ok: false, reason: 'not_html' }, 200, headers);
  }

  const html = decodeHtml(await readBytesCapped(res, READ_CAP));
  if (!html || html.length < 500) return json({ ok: false, reason: 'empty' }, 200, headers);

  // 顺序不能反：先摘脚本（截断尾巴会让解析器吞掉后文），
  // 再清洗（顺手拆掉包装容器），最后去头去尾。
  const washed = sanitizeHtml(dropScriptBlocks(html), target.toString());
  const cleaned = washed.html;
  const content = trimToContent(cleaned);

  /**
   * 质量门。
   *
   * 两条通道，任一通过就算抽到了：
   *   ① 段落通道 —— 至少 2 个像样的 <p>、180 字以上、链接密度 ≤ 50%。
   *      绝大多数博客走这条。
   *   ② 宽松通道 —— 没有像样的段落（老式博客用 <br> 分段、正文全在一个 div 里），
   *      但纯文字够长（400+）且几乎不含链接。没有它会把这类站一律判死。
   *
   * 不通过就**什么都不该编**：前端显示「这扇窗打不开，去原文看」，
   * 比把一屏导航文字当正文递过去诚实。
   */
  const quality = paragraphQuality(content);
  const passStrict = quality.words >= 180 && quality.paragraphs >= 2 && quality.density <= 0.5;
  const passLoose = textLength(content) >= 400 && quality.density <= 0.3;

  /**
   * 抽歪了的信号：两万字以上的「正文」几乎一定不是一篇文章。
   *
   * iamyukino.cn 是客户端渲染站，正文 HTML 根本不在源码里（只在 <script> 的 JSON 里），
   * 于是清洗完剩下整页外壳 —— 导航 + 侧栏 + 时间线组件，6 万字，链接密度还很低，
   * 前面那两道门全都放行。这种「整页当正文」比抽不出来更糟：
   * 访客会以为窗口坏了。宁可判失败让他去原文。
   */
  const absurd = quality.words > 20_000;

  if (absurd || (!passStrict && !passLoose)) {
    return json(
      {
        ok: false,
        reason: 'no_text',
        // 数字只在排障和前端「约 xx 字」提示里用，不含任何原文内容
        stats: { html: html.length, cleaned: cleaned.length, content: textLength(content), ...quality },
      },
      200,
      headers,
    );
  }

  const words = textLength(content);

  // 正文抓回来就不会频繁变；浏览器自己缓存半小时，同一访客重开/刷新不用再找 worker
  allowBrowserCache(headers, 1800);
  return json(
    {
      ok: true,
      title: pickTitle(html).slice(0, 200),
      site: metaOf(html, ['og:site_name', 'application-name']).slice(0, 80),
      published: pickPublished(html).slice(0, 40),
      html: content.slice(0, 400_000),
      words: Math.min(words, MAX_WORDS),
      truncated: words > MAX_WORDS,
    },
    200,
    headers,
  );
}
