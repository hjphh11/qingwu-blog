// 清吾 · 友链「最近更新」探测
//
// 目的只有一个：让访客在友链页一眼看出「这家还在不在写」。
//
// 做法：先抓首页，读 `<link rel="alternate" type="application/rss+xml">` 直接问出对方
// 自己声明的订阅地址；首页没声明才退回去挨个试常见路径：
//   /atom.xml  /rss.xml  /index.xml  /feed  /sitemap.xml
//
// 为什么不用第三方接口（比如各种「友链检测」服务）：多一个依赖、多一份数据外泄，
// 而且这些服务自己也是这么抓的。
//
// ⚠️ 四条实打实的限制，别指望它准：
//   1. 日期只认「标签里的日期」和 `2026-10-28` 字面量，不解析时区也不排序语义 —— 够用
//      （2026-12-14 修：以前只认 `YYYY-MM-DD` 字面量，**RFC822 的 RSS 全被判死**
//       —— n0v0rland.xyz 那种 `Fri, 11 Dec 2026 20:08:40 +0800` 的 pubDate
//       一个都匹配不上，整份 feed 被当成「没有日期」，友文里永远没有这家）
//   2. 站点没有 feed 也没有 sitemap 就抓不到（纯静态博客很多属于这类），ok=0
//   3. 有些主题的 sitemap 只列页面不写 lastmod，同样抓不到
//   4. **只从 feed 里拿文章**：靠 sitemap 保命的站有「最近更新」但没有条目（响应里没有 item）
import links from '../../src/data/links.json';
import type { Env } from './types';

/** 依次尝试的路径，按命中概率排 —— 顺序别随便改，每多试一个就多一次出站请求 */
const PROBE_PATHS = [
  '/atom.xml',
  '/rss.xml',
  // Hugo（PaperMod 等主题）的默认订阅地址就是这个，且**不在 <head> 里声明**
  // alternate 链接（或声明成别的名字），靠嗅探首页发现不了 —— 只能直接试。
  '/index.xml',
  '/feed',
  '/sitemap.xml',
];

/**
 * 单轮最多抓几个站。
 * 白名单本身只有十几个，这个上限是防止「哪天有人把白名单改成从数据库读」时
 * 又变成一次几百个出站请求的放大器。
 */
const MAX_HOSTS = 40;

// 只从审核后入库的静态友链生成名单，不接受点击请求提供的新抓取目标。
export const FRIEND_HOSTS: readonly string[] = [...new Set(
  links.friends.flatMap(({ url, visible }) => {
    if (visible === false) return [];
    try {
      const site = new URL(url);
      const host = site.hostname.replace(/^www\./i, '');
      return ['https:', 'http:'].includes(site.protocol) && !isPrivateHostname(host) ? [host] : [];
    } catch {
      return []; // 站内相对路径不参与外站探测
    }
  }),
)];

/** 是否在友链白名单里（去 www、转小写后比较） */
export function isFriendHost(host: string): boolean {
  const h = String(host || '').replace(/^www\./i, '').toLowerCase();
  return FRIEND_HOSTS.includes(h);
}

/**
 * 私网 / 回环 / 链路本地地址判定。
 * 不用 DNS 解析（Workers 里拿不到解析结果做重绑保护），所以这只是第一道；
 * 真正兜底的是上面那份白名单 —— 白名单外的 host 根本不会被抓。
 */
export function isPrivateHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || /^fe80:/.test(h) || /^f[cd][0-9a-f]{2}:/.test(h)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const p = h.split('.').map(Number);
    const [a, b] = [p[0]!, p[1]!];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/**
 * 出站抓取的唯一入口：https + 公网 + 只跟一跳同站重定向。
 *
 * `redirect: 'manual'` 是关键 —— 以前是 `'follow'`，攻击者只要让自己的站
 * 302 到 `http://127.0.0.1:8787/...`，抓取器就会跟到明文内网去。
 */
export async function safeFetch(
  url: string,
  timeoutMs = 6000,
  /**
   * 抓取 UA。默认是「老实报自己是谁」的抓取器 UA；友文「站内开窗」传浏览器 UA ——
   * 有些站对非浏览器 UA 直接回 403/挑战页，用诚实 UA 探测出来的「不可达」是假信号。
   * 不改默认值：RSS 探测那边一直这么跑，改了会让线上行为漂移。
   */
  uaOverride?: string,
): Promise<Response | null> {
  const ua = uaOverride || 'Mozilla/5.0 (compatible; qingwu-links/1.0; +https://qingwu.ink)';
  const one = async (target: URL): Promise<Response | null> => {
    if (target.protocol !== 'https:' || isPrivateHostname(target.hostname)) return null;
    const res = await fetch(target.toString(), {
      headers: { 'user-agent': ua },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res;
  };

  try {
    const start = new URL(url);
    const first = await one(start);
    if (!first) return null;
    if (first.status < 300 || first.status >= 400) return first;

    const loc = first.headers.get('location');
    if (!loc) return null;
    const next = new URL(loc, start);
    // 不跨站、不降级到 http、不进内网
    if (next.hostname !== start.hostname) return null;
    return await one(next);
  } catch {
    return null;
  }
}

/** 读响应体但**真的**截断在 cap 字节（原来 `(await res.text()).slice()` 是全量读进内存再切） */
async function readTextCapped(res: Response, cap = 200_000): Promise<string> {
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > cap * 8) return '';
  const reader = res.body?.getReader();
  if (!reader) return (await res.text()).slice(0, cap);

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
    /* 读一半断了也把已读到的用上 */
  }

  const out = new Uint8Array(Math.min(total, cap));
  let off = 0;
  for (const c of chunks) {
    const n = Math.min(c.byteLength, cap - off);
    out.set(c.subarray(0, n), off);
    off += n;
    if (off >= cap) break;
  }
  return new TextDecoder().decode(out);
}

/**
 * 日期类标签。RSS 用 `<pubDate>`/`<lastBuildDate>`（RFC822），
 * Atom 用 `<updated>`/`<published>`（ISO8601），sitemap 用 `<lastmod>`。
 * 属性里可能带 `isPermaLink`、`href` 之类，所以不能写死 `<pubDate>`。
 */
const DATE_TAGS =
  /<(?:pubDate|lastBuildDate|updated|published|modified|issued|dc:date|dcterms:modified|lastmod|created)\b[^>]*>\s*([^<]{4,80}?)\s*</gi;

/**
 * 从一段 XML 里挑最大的合法日期。
 *
 * 两遍扫描，顺序不能反：
 *   ① 先认**标签里的日期** —— 走 toIsoDate，RFC822（`Fri, 11 Dec 2026 20:08:40 +0800`）
 *      和 ISO8601 都能吃。这是 2026-12-14 之前缺的一块，少了它整份 RSS 2.0 会被判无效。
 *   ② 再兜底扫全文里的 `YYYY-MM-DD` 字面量 —— 有些极简 feed / sitemap 的日期不在标准标签里。
 */
function pickFeedDate(text: string): string | null {
  const today = new Date().toISOString().slice(0, 10);
  let latest: string | null = null;
  const take = (d: string | null) => {
    if (!d) return;
    // 下限挡掉版权年份之类（© 2008-2026 里的 2008），上限挡掉未来的排期文章
    if (d < '2015-01-01' || d > today) return;
    if (!latest || d > latest) latest = d;
  };

  for (const m of text.matchAll(DATE_TAGS)) take(toIsoDate(m[1] ?? ''));
  if (latest) return latest;

  for (const m of text.matchAll(/(\d{4}-\d{2}-\d{2})/g)) take(m[1] ?? null);
  return latest;
}

/**
 * 正文像不像 XML。
 *
 * 要它是因为「SPA 站点对任何未知路径都回 200 + index.html」：
 * n0v0rland.xyz 的 `/atom.xml`、`/index.xml`、`/feed` 全是 200 的 HTML 首页，
 * `res.ok` 为真，于是每个路径都白读一遍 —— 表现就是对方在自家 nginx 日志里
 * 看见我们反复请求根本不存在的 `/atom.xml`。
 */
function looksLikeFeed(text: string): boolean {
  const head = text.slice(0, 600);
  if (/<(?:!doctype\s+html|html|head|body)[\s>]/i.test(head)) return false;
  return /<\?xml|<rss[\s>]|<feed[\s>]|<rdf:RDF|<urlset[\s>]|<sitemapindex[\s>]/i.test(head);
}

/**
 * 从首页 HTML 里读对方自己声明的订阅地址。
 *
 * 比盲试路径强的地方：不用赌 `/rss.xml` 还是 `/atom.xml`，也不用先撞三次 404/兜底页。
 * 只接受**同主机、https**的地址 —— 和 safeFetch 的边界保持一致，不给重定向去别处留口子。
 */
function discoverFeeds(html: string, base: string): string[] {
  const out: string[] = [];
  const host = new URL(base).hostname;
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/\brel\s*=\s*["']?alternate/i.test(tag)) continue;
    if (!/\btype\s*=\s*["']?application\/(?:rss|atom)\+xml/i.test(tag)) continue;
    const raw = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!raw) continue;
    try {
      const url = new URL(decodeEntities(raw).replace(/&amp;/g, '&'), base);
      if (url.protocol !== 'https:' || url.hostname !== host) continue;
      if (!out.includes(url.href)) out.push(url.href);
    } catch {
      // 相对路径解析失败就跳过
    }
  }
  return out.slice(0, 2);
}

/** 每个站从 feed 里留几篇。「友文」是浏览用的，不是归档，5 篇够看个动向 */
const ITEMS_PER_SITE = 5;

/** 解 XML 实体。`&amp;` 必须放最后 —— 否则 `&amp;lt;` 会被解成 `<` 再被当成标签 */
function decodeEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&');
}

/** 各种日期写法统一成 YYYY-MM-DD：Atom 是 ISO，RSS 是 RFC822 */
function toIsoDate(raw: string): string | null {
  const text = decodeEntities(raw).trim();
  if (!text) return null;
  const literal = text.match(/(\d{4}-\d{2}-\d{2})/);
  if (literal?.[1]) return literal[1];
  const ts = Date.parse(text);
  if (Number.isFinite(ts)) return new Date(ts).toISOString().slice(0, 10);
  return null;
}

export interface FeedItem {
  url: string;
  host: string;
  title: string;
  published: string | null;
  excerpt: string | null;
  image: string | null;
}

/**
 * 这张内嵌图是不是「某个站点的主页截图」。
 *
 * 2026-12-19：朝朝听雨的《11月份月刊-茶室开门后》正文第一张图是 lanerc.me 的
 * 「Alexander 主页截图」（月报里顺手贴的友站门面），被当成友文卡片封面后，
 * 卡片看起来像 lanerc.me 的站 —— 站长一眼就看出「他站点不是这个」。
 * 主页截图属于那张友链卡，不是这篇文的配图：
 *   · alt 明说是主页/站点/官网截图的，一律不认；
 *   · 图在外站域名上、alt 或路径又带「截图 / screenshot」的，也不认（多半是截的别人家）。
 */
function isSiteHomeScreenshot(tag: string, articleUrl: string): boolean {
  const attr = (name: string) => decodeEntities(tag.match(new RegExp(`\\b${name}=["']([^"']*)["']`, 'i'))?.[1] ?? '');
  const alt = attr('alt');
  const src = attr('data-src') || attr('src');
  if (/(?:主页|首页|站点|网站|官网)\s*截图|(?:home\s*page|homepage|site)\s*screenshot/i.test(alt)) return true;
  if (!/截图|screenshot/i.test(`${alt} ${src}`)) return false;
  try {
    const host = (u: string) => new URL(u, articleUrl).hostname.replace(/^www\./i, '').toLowerCase();
    return host(src) !== host(articleUrl);
  } catch {
    return false;
  }
}

/** Read only preview metadata from the feed itself. Never fetch article pages or image URLs here. */
function feedPreview(block: string, articleUrl: string) {
  const field = (name: string) => decodeEntities(
    block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'))?.[1] ?? '',
  );
  const summary = field('summary') || field('description');
  const content = field('content:encoded') || field('content');
  const plain = (html: string) => decodeEntities(html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')).replace(/&nbsp;|\s+/gi, ' ').replace(/\s+/g, ' ').trim();
  const text = plain(summary) || plain(content);
  const excerpt = text.length > 180 ? text.slice(0, 179) + '…' : text || null;
  const media = block.match(/<media:thumbnail\b[^>]*>/i)?.[0]
    || block.match(/<(?:media:content|enclosure)\b(?=[^>]*(?:type=["']image\/|medium=["']image["']))[^>]*>/i)?.[0];
  const inline = (content + summary).match(/<img\b[^>]*>/gi) ?? [];
  const illustration = inline.find(tag => {
    const size = tag.match(/\b(?:width|height)=["'](\d{1,2})["']/i);
    return !size && !/(?:avatar|favicon|emoji|shields\.io|\/deploy\.svg)/i.test(tag);
  });
  /*
   * 头一张非图标的配图若是站点主页截图，就整篇不取封面（见 isSiteHomeScreenshot）。
   * 刻意不往后找替补：月报里后面还挂着别的截图/涂鸦，随手挑一张只会错得更离谱，
   * 退回摘要纸片卡（友文页大多数卡片本来就是纸片）最稳。
   */
  const cover = illustration && !isSiteHomeScreenshot(illustration, articleUrl) ? illustration : undefined;
  const raw = media?.match(/\burl=["']([^"']+)["']/i)?.[1]
    || cover?.match(/\s(?:data-src|src)=["']([^"']+)["']/i)?.[1];
  let image: string | null = null;
  if (raw) {
    try {
      const url = new URL(decodeEntities(raw), articleUrl);
      if (url.protocol === 'https:' && !isPrivateHostname(url.hostname) && !url.username && !url.password) image = url.href;
    } catch { /* malformed optional cover */ }
  }
  return { excerpt, image };
}

/**
 * 从 feed 文本里抠出最新的几条文章。
 *
 * 只认 RSS 的 `<item>` 和 Atom 的 `<entry>` 两种块 —— 它们覆盖了绝大多数博客。
 * 不用 XML 解析器：Workers 里塞一个解析器要么体积大、要么对残缺 feed 直接抛错；
 * 正则切块对「格式不标准但结构还在」的 feed 反而更皮实，这也是 pickFeedDate 的口径。
 */
export function parseFeedItems(text: string, host: string, limit = ITEMS_PER_SITE): FeedItem[] {
  const blocks = [
    ...text.matchAll(/<item\b[\s\S]*?<\/item>/gi),
    ...text.matchAll(/<entry\b[\s\S]*?<\/entry>/gi),
  ].map((m) => m[0]);

  const out: FeedItem[] = [];
  for (const block of blocks) {
    if (out.length >= limit) break;

    const titleRaw = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
    const title = decodeEntities(titleRaw).replace(/\s+/g, ' ').trim();
    if (!title) continue;

    // RSS 的 <link> 是文本，Atom 的是 <link href="..."/>
    const textLink = decodeEntities(block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? '').trim();
    const attrLink = block.match(/<link[^>]*href=["']([^"']+)["']/i)?.[1] ?? '';
    const url = /^https?:/i.test(textLink) ? textLink : attrLink;
    if (!/^https?:/i.test(url)) continue;

    const dateRaw =
      block.match(/<(?:pubDate|published|updated|dc:date)[^>]*>([\s\S]*?)<\//i)?.[1] ?? '';

    out.push({ url, host, title: title.slice(0, 200), published: toIsoDate(dateRaw), ...feedPreview(block, url) });
  }
  return out;
}

/**
 * 从首页 HTML 里取 og:image。
 *
 * 属性顺序不固定（`property` 在前 / `content` 在前 都有），所以两套正则都试。
 * 取到之后按 base 解析成绝对地址 —— 不少主题这里写的是相对路径。
 */
function pickOgImage(html: string, base: string): string | null {
  const patterns = [
    /<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:image["']/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    const raw = m?.[1];
    if (!raw) continue;
    try {
      const abs = new URL(raw, base).href;
      if (/^https?:/i.test(abs)) return abs;
    } catch {
      // 相对路径解析失败就跳过
    }
  }
  return null;
}

interface ProbeResult {
  host: string;
  date: string | null;
  source: string;
  og: string | null;
  /** 同一趟顺手解析出来的最新几篇，写进 link_posts 给「友文」页用 */
  items: FeedItem[];
}

/**
 * 探测一个站的 feed。
 *
 * `hints` 是首页声明的订阅地址（discoverFeeds 的产物），排在最前面 ——
 * 对方自己说的地址永远比我们猜的准，也省掉「先撞三次兜底页」的出站。
 */
async function probeHost(host: string, hints: string[] = []): Promise<ProbeResult> {
  const targets = [...hints, ...PROBE_PATHS.map((p) => `https://${host}${p}`)]
    .filter((u, i, arr) => arr.indexOf(u) === i);

  for (const target of targets) {
    try {
      const res = await safeFetch(target);
      if (!res || !res.ok) continue;

      /**
       * 先看 content-type：SPA / 404 兜底页一律 text/html，直接跳过，连体都不读。
       * 少数把 XML 标成 text/html 的站会在下面被 looksLikeFeed 漏掉 —— 代价可接受
       * （真 feed 基本都给 application/rss+xml / atom+xml / text/xml）。
       */
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) continue;

      // 真截断：流式读到 200KB 就停（见 readTextCapped）
      const text = await readTextCapped(res);
      if (!looksLikeFeed(text)) continue;

      const date = pickFeedDate(text);
      // 抓到日期就说明这是一份能读的 feed —— 同一次请求里顺手把条目也解析了，
      // 不额外多发出站请求
      if (date) {
        return {
          host,
          date,
          source: new URL(target).pathname,
          og: null,
          items: parseFeedItems(text, host),
        };
      }
    } catch {
      // 超时 / DNS 挂 / 证书错 —— 换下一个路径，别中断整轮
    }
  }
  return { host, date: null, source: '', og: null, items: [] };
}

/**
 * 抓一次首页：同时取 og:image 和对方声明的订阅地址。
 *
 * 两件事合并不只是省一次出站 —— 以前 og:image 是另开一轮 **并发** 抓的，
 * 15 个站 × 6 次 = 90 个出站同时在飞；现在每站最多 1（首页）+ N（feed），
 * 而且首页这一趟本来就是发现 feed 必须的。
 */
async function probeHome(host: string): Promise<{ og: string | null; feeds: string[] }> {
  const base = `https://${host}/`;
  try {
    const res = await safeFetch(base);
    if (!res || !res.ok) return { og: null, feeds: [] };
    const html = await readTextCapped(res);
    return { og: pickOgImage(html, base), feeds: discoverFeeds(html, base) };
  } catch {
    return { og: null, feeds: [] };
  }
}

/**
 * 抓取名单 = **只有白名单**。
 *
 * 以前这里会并上 `link_clicks` 里出现过的所有 host —— 而 `/link-click` 无鉴权，
 * 等于「公开的抓取目标列表」。2026-11-14 起点击表只用于计数，不再影响出站。
 * 名单与静态站使用同一份 JSON。
 */
async function collectHosts(_env: Env): Promise<string[]> {
  return FRIEND_HOSTS.slice(0, MAX_HOSTS);
}

export interface RefreshSummary {
  total: number;
  updated: number;
  failed: number;
}

/** 跑一轮全量探测并写库。站与站之间并发，单站内部串行试路径。 */
export async function refreshAllFeeds(env: Env): Promise<RefreshSummary> {
  const hosts = await collectHosts(env);

  // 第一趟只抓首页：拿 og:image + 对方自己声明的 feed 地址（每站 1 次出站）
  const homes = await Promise.allSettled(hosts.map((h) => probeHome(h)));

  // 第二趟抓 feed：优先试首页声明的那条，其次才退回常见路径
  const probes = await Promise.allSettled(
    hosts.map((h, i) => {
      const home = homes[i];
      const hints = home?.status === 'fulfilled' ? home.value.feeds : [];
      return probeHost(h, hints);
    }),
  );
  const now = Date.now();

  const statements = probes.map((r, i) => {
    const host = hosts[i]!;
    const home = homes[i];
    const og = home && home.status === 'fulfilled' ? home.value.og : null;

    if (r.status === 'fulfilled' && r.value.date) {
      return env.DB.prepare(
        `INSERT INTO link_feeds (url, last_updated, source, checked_at, ok, og_image) VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(url) DO UPDATE SET
           last_updated = excluded.last_updated,
           source = excluded.source,
           checked_at = excluded.checked_at,
           ok = 1,
           og_image = COALESCE(excluded.og_image, link_feeds.og_image)`,
      ).bind(host, r.value.date, r.value.source, now, og);
    }
    // 这次没抓到日期：保留上次的日期（站点临时挂掉不该把「最近更新」抹成空）
    return env.DB.prepare(
      `INSERT INTO link_feeds (url, last_updated, source, checked_at, ok, og_image) VALUES (?, NULL, '', ?, 0, ?)
       ON CONFLICT(url) DO UPDATE SET
         checked_at = excluded.checked_at,
         ok = 0,
         og_image = COALESCE(excluded.og_image, link_feeds.og_image)`,
    ).bind(host, now, og);
  });

  let updated = 0;
  let failed = 0;
  try {
    await env.DB.batch(statements);
    for (const r of probes) {
      if (r.status === 'fulfilled' && r.value.date) updated++;
      else failed++;
    }
  } catch {
    return { total: hosts.length, updated: 0, failed: hosts.length };
  }

  // 把「这轮谁没抓到」写进日志：友链那边的抱怨（「为什么没有我的 RSS」）
  // 全靠这一行定位，不然只能凭猜。
  const missed = hosts.filter((_h, i) => {
    const r = probes[i];
    return !(r && r.status === 'fulfilled' && r.value.date);
  });
  if (missed.length) console.warn(`[links-refresh] 未抓到：${missed.join(' ')}`);

  /* —— 顺手把解析到的文章写进 link_posts（「友文」页的数据源）——
     单独一批、单独 catch：这张表挂了不该影响「最近更新」已经写好的结果。 */
  const postStatements = [];
  for (const r of probes) {
    if (r.status !== 'fulfilled') continue;
    for (const item of r.value.items) {
      postStatements.push(
        env.DB.prepare(
          `INSERT INTO link_posts (url, host, title, published, fetched_at, excerpt, image) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(url) DO UPDATE SET
             title = excluded.title,
             published = excluded.published,
             fetched_at = excluded.fetched_at,
             excerpt = excluded.excerpt,
             image = excluded.image`,
        ).bind(item.url, item.host, item.title, item.published, now, item.excerpt, item.image),
      );
    }
  }
  // 一年前的顺手清掉，表别无限长（feed 里翻出来的老文章没有浏览价值）
  postStatements.push(
    env.DB.prepare('DELETE FROM link_posts WHERE fetched_at < ?').bind(now - 365 * 86_400_000),
  );
  try {
    await env.DB.batch(postStatements);
  } catch (err) {
    console.error('[links-refresh] 文章写入失败:', err instanceof Error ? err.message : err);
  }

  return { total: hosts.length, updated, failed };
}

/**
 * 友链「最近更新」与「友文」数据多久重抓一轮：4 小时。
 *
 * 抓取只由服务端定时任务做（crontab 每分钟调一次 scheduled，这里按水位自愈），
 * 用户访问友链/友文页时只读库里的缓存结果，不再触发任何出站抓取。
 */
export const FEED_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;

/** 同一时刻只允许一轮在跑（cron 每分钟一次 + 可能重叠的手工调用） */
let feedsInFlight = false;
/**
 * 上一次真正开始抓取的时间。库暂时不可写时 checked_at 水位不会前进，
 * 没有它会变成「每分钟重抓一遍所有友站」，用 1 小时冷却兜底。
 */
let lastFeedsAttempt = 0;

/**
 * 每轮 cron 调一次：上次探测超过 4 小时才真的跑。
 *
 * 为什么不用 `hour % 4 === 0 && minute === 0` 的定点判断：crontab 每分钟打一次，
 * 万一那一分钟进程忙/重启丢了就得多等 4 小时；用 MAX(checked_at) 水位自愈，
 * 漏拍后下一分钟自动补。与 links-latency.ts 的 maybeProbeLatency 同一思路。
 */
export async function maybeRefreshFeeds(env: Env): Promise<RefreshSummary | null> {
  if (feedsInFlight) return null;
  feedsInFlight = true;
  try {
    try {
      const row = await env.DB.prepare(`SELECT MAX(checked_at) AS last FROM link_feeds`).first<{
        last: number | null;
      }>();
      const last = row?.last ?? 0;
      if (Date.now() - last < FEED_REFRESH_INTERVAL_MS) return null;
    } catch {
      return null; // 表还不存在（迁移没跑）时直接跳过
    }
    if (Date.now() - lastFeedsAttempt < 60 * 60 * 1000) return null;
    lastFeedsAttempt = Date.now();
    return await refreshAllFeeds(env);
  } finally {
    feedsInFlight = false;
  }
}
