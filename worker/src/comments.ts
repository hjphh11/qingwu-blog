// 清吾 · 评论核心（留言板 / 文章评论共用）
//
// 一份逻辑挂两个门面：
//   · `friends-board.ts`  → post_slug = 'friends'（友链页底的留言板）
//   · `post-comments.ts`  → post_slug = '/blog/<slug>'（每篇文章下面）
//
// 合并的原因很实际：回复、点赞、删除、审核、限流、头像三档兜底这些东西
// 两边一模一样，各写一份迟早会跑偏（一边修了另一边漏）。**差异只有两处**，
// 都用 `BoardCfg.kind` 分叉：
//   1. 新建后的状态：留言板落 `pending`（还没收录进友链墙），文章评论直接 `visible`
//   2. 友链申请识别（补一条待审记录）：只有留言板要
//
// 小爱自动回复**两处都开**（2026-11-22 站长要的），规则同一套、不另设分支；
// 通知邮件的措辞与回链则按 slug 拼。
//
// ⚠️ 隐私边界与原来一致：邮箱只用来发通知，**任何响应里都不会出现它**。
//    下面所有 SELECT 都显式列字段，没有 `SELECT *`。
// ⚠️ 发信一律 `ctx.waitUntil`：邮件失败不能把访客的话卡在 502 上。

import type { Env } from './types';
import { json, originAllowed, parseOrigins, plainOf, secretEqual } from './util';
import { boardMailText, flushOutbox, sendMail } from './mail';
import { autoReplyTo, moderateComment } from './admin/ai';
import type { ModerationResult } from './admin/ai';
import { fallbackApply, parseApplyBody, saveApply } from './admin/recon';
import { recordModeration } from './admin/moderation';
// 统一身份：谁在说话由 auth 模块决定；**能不能说话**由这里决定（REQUIRE_LOGIN）
import { isOn } from './auth/common';
import { avatarFromEmail, avatarFromHash } from './auth/avatar';
import { sessionUser, type AccountRow } from './auth/store';
import { loginRequiredMessage } from './auth/index';
import { visitorKey } from './visitor';

/** 友链留言板在 comments 表里的分区名 */
export const FRIENDS_SLUG = 'friends';

/** 文章评论的分区名前缀 —— 后面接 `/blog/<slug>` */
export const POST_PREFIX = '/blog/';

/** 一篇文章的评论分区名形如 `/blog/hello-astro`；别的一律不认 */
export function isPostSlug(slug: string): boolean {
  return /^\/blog\/[a-z0-9][a-z0-9._-]{0,120}$/i.test(slug);
}

export interface BoardCfg {
  /** comments.post_slug 的值 */
  slug: string;
  /** 审核提示词里的「这是哪个页面」 */
  path: string;
  kind: 'friends' | 'post';
}

const LIMITS = { author: 30, url: 300, avatar: 300, email: 254 } as const;

/** 正文上限：留言板一句介绍 300 够，文章评论允许写长一点 */
const BODY_MAX = { friends: 300, post: 1000 } as const;

/** 一条留言最多放几张图 —— 数的是正文里 `![说明](https://…)` 的数量（含外站图） */
const MAX_IMAGES = 4;
const IMAGE_MD_RE = /!\[[^\]\n]{0,200}\]\((?:https?:\/\/[^\s)]+)\)/g;

/** 同一访客 10 分钟最多 6 条 —— 和 /apply 的 5 条一个量级 */
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 6;

const URL_RE = /^https?:\/\/[^\s/]+\.[^\s]+$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const SITE = 'https://www.qingwu.ink';

interface CommentRow {
  id: number;
  parent_id: number | null;
  author: string;
  author_url: string | null;
  avatar: string | null;
  body: string;
  status: string;
  ts: number;
  /** 邮箱的 MD5 —— 列表靠它取 Gravatar/QQ 头像，**不是邮箱本身** */
  email_hash: string | null;
  /** 这条回复有没有 @ 主楼作者（1 = 有，会发邮件）；主楼恒为 1 */
  notify: number | null;
  /** 归属账号。老留言与匿名留言为 null */
  account_id: number | null;
  /** 回的是哪一条回复（纯 id，不嵌套）。空 = 回主楼 */
  reply_to_id: number | null;
  /** 这条属于哪个分区（只在按 id 查单条时要） */
  post_slug?: string;
  /**
   * 账号**当前**的头像 / 署名（LEFT JOIN accounts 带出来的）。
   *
   * 有这两个字段，改了头像或署名之后历史留言会跟着变 —— 那才叫「一份档案」。
   * 匿名留言这两列是 null，回落 `avatar` / `author` 那份历史快照。
   */
  acc_avatar?: string | null;
  acc_name?: string | null;
  /** 账号身份（`admin` = 站长）。前台据此挂站长标 */
  acc_role?: string | null;
}

// ——————————————————————————————————————————————————————————
// 小工具
// ——————————————————————————————————————————————————————————
function withCors(request: Request, env: Env, extra: Record<string, string> = {}) {
  const origin = request.headers.get('origin') || '';
  const headers: Record<string, string> = { 'cache-control': 'no-store', ...extra };
  if (origin && originAllowed(origin, parseOrigins(env.ALLOWED_ORIGINS))) {
    headers['access-control-allow-origin'] = origin;
    // 会话 cookie：同源 /api 用不到这一行，但「浏览器直连 Worker」时要它才肯带凭证
    headers['access-control-allow-credentials'] = 'true';
  }
  return headers;
}

/**
 * 当前账号。
 *
 * 返回三种值，**含义不能混**：
 *   · `AccountRow` —— 已登录
 *   · `null`       —— 没登录（正常情况）
 *   · `undefined`  —— 身份表还没迁移 / 查询挂了
 *
 * `undefined` 时照常放行（退回老行为）。理由：迁移没跑完就把评论区锁死，
 * 代价远大于放进来几条匿名留言 —— 而且此时 REQUIRE_LOGIN 也拿不到任何账号，
 * 一刀切会让所有人（包括站长）都发不出去。
 */
async function currentAccount(request: Request, env: Env): Promise<AccountRow | null | undefined> {
  try {
    const s = await sessionUser(request, env);
    return s?.account ?? null;
  } catch (err) {
    console.warn('[comments] 会话读取失败，按未迁移处理：', err instanceof Error ? err.message : err);
    return undefined;
  }
}

/** 登录后点过的赞按账号去重；未登录仍按 IP|UA 哈希 */
function likeKeyOf(key: string, account: AccountRow | null | undefined): string {
  return account ? `a${account.id}` : key;
}

/**
 * 限流：10 分钟内同一个「人」最多 6 条 —— **主楼和回复都算**，按分区各算各的。
 *
 * 登录后按账号计：NAT / 校园网下几十个人共用一个出口 IP，
 * 按 IP 限会让素不相识的人互相顶额度。未登录仍按 IP|UA 哈希。
 * （`account` 为 undefined = 身份表没迁移，按未登录处理。）
 */
async function overRate(
  env: Env,
  account: AccountRow | null | undefined,
  anonKey: string,
  now: number,
  slug: string,
): Promise<boolean> {
  const row = account
    ? await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM comments WHERE post_slug = ? AND account_id = ? AND ts > ?`,
      )
        .bind(slug, account.id, now - RATE_WINDOW_MS)
        .first<{ n: number }>()
    : await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM comments WHERE post_slug = ? AND ip_hash = ? AND ts > ?`,
      )
        .bind(slug, anonKey, now - RATE_WINDOW_MS)
        .first<{ n: number }>();

  return (row?.n ?? 0) >= RATE_MAX;
}

/**
 * 32 位 hex 的删除凭证。
 *
 * 为什么要它：不登录也能留言，光有评论 id 谁都能删别人的。
 * 这个 token 只在创建时回给提交者一次（列表接口不返回），前端存 localStorage，
 * 删除时带上比对。
 */
function newDeleteToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function normalizeUrl(raw: string): string {
  const t = (raw || '').trim();
  if (!t) return '';
  return /^https?:\/\//i.test(t) ? t : `https://${t}`;
}

interface Payload {
  name?: unknown;
  email?: unknown;
  url?: unknown;
  avatar?: unknown;
  intro?: unknown;
  /** 前端算好的邮箱 MD5（只决定头像长什么样，校验格式后存） */
  avatarHash?: unknown;
  /** 回复专用：false = 访客取消了 @，不显示 @某某、也不发通知邮件 */
  notify?: unknown;
  /** 回复专用：在回哪一条回复（纯数字 comment id）。不带 = 回主楼 */
  replyTo?: unknown;
  /** 文章评论专用：`/blog/<slug>` */
  path?: unknown;
}

interface Clean {
  name: string;
  email: string;
  url: string;
  avatar: string;
  intro: string;
}

function validate(
  body: Payload,
  hasAccount: boolean,
  kind: BoardCfg['kind'],
): { ok: true; v: Clean } | { ok: false; fields: Record<string, string> } {
  /**
   * ⚠️ 登录后署名 / 站点 / 头像 / 邮箱一律取自档案（见 postComment / postReply），
   *    前端传的会被整包忽略 —— 所以**也不能再拿它们去校验**。
   *
   *    2026-12-16 修：登录账号的头像存的是站内相对路径 `/api/auth/avatar/1?v=…`，
   *    前端回复时顺手把 `account.avatar` 塞进请求体，`normalizeUrl` 拼成 `https:///api/…`
   *    不达 URL_RE ⇒ 有自定义头像的账号**回复全部 400**（文章评论 + 留言板），
   *    且校验错误里没有 message，前台看到的就是「点发送没反应」。
   */
  const v: Clean = {
    name: String(body.name ?? '').trim(),
    email: hasAccount ? '' : String(body.email ?? '').trim(),
    url: !hasAccount && body.url ? normalizeUrl(String(body.url)) : '',
    avatar: !hasAccount && body.avatar ? normalizeUrl(String(body.avatar)) : '',
    intro: String(body.intro ?? '').trim(),
  };
  const bodyMax = BODY_MAX[kind];
  const e: Record<string, string> = {};
  // 登录后署名与站点来自档案，可以都不填 —— 档案里也没有才报错
  if (!v.name && !hasAccount) e.name = '请填一下名字';
  else if (v.name.length > LIMITS.author) e.name = `名字最多 ${LIMITS.author} 个字`;
  if (!v.intro) e.intro = '内容不能为空';
  else if (v.intro.length > bodyMax) e.intro = `内容最多 ${bodyMax} 个字`;
  else {
    const imgs = v.intro.match(IMAGE_MD_RE)?.length ?? 0;
    if (imgs > MAX_IMAGES) e.intro = `最多放 ${MAX_IMAGES} 张图片`;
  }
  if (!hasAccount) {
    if (v.url && (!URL_RE.test(v.url) || v.url.length > LIMITS.url)) e.url = '网址看起来不太对';
    if (v.avatar && (!URL_RE.test(v.avatar) || v.avatar.length > LIMITS.avatar)) e.avatar = '头像地址看起来不对';
    // 登录后邮箱来自账号，不再接受前端传的邮箱（避免手填别人的邮箱接通知）
    if (v.email && (!EMAIL_RE.test(v.email) || v.email.length > LIMITS.email)) {
      e.email = '邮箱格式看起来不对';
    }
  }
  return Object.keys(e).length ? { ok: false, fields: e } : { ok: true, v };
}

/**
 * 组装成前端要的公开形状（字段名与 `src/lib/friendsBoard.ts` 的 FriendEntry 对齐）
 */
function toEntry(
  row: CommentRow,
  replies: CommentRow[],
  likes: number,
  opts: { mine?: boolean; liked?: boolean } = {},
) {
  /**
   * 「这条回复是在回谁」。
   *
   * 结构上所有回复都挂在主楼（一层），二级回复只多了个 `reply_to_id`。
   * 所以 @ 的名字要现查：先按 id 在同楼的回复里找，找不到（被删了）就退回主楼作者 ——
   * 宁可 @ 得笼统一点，也别留一个空的「@」。
   */
  const nameOf = new Map(replies.map((r) => [r.id, r.acc_name || r.author]));
  const mainName = row.acc_name || row.author;
  const toOf = (r: CommentRow) => {
    if (r.notify === 0) return '';
    if (!r.reply_to_id) return mainName;
    return nameOf.get(r.reply_to_id) || mainName;
  };

  const isOwner = (role?: string | null) => (role ?? '') === 'admin';

  return {
    id: `c-${row.id}`,
    // 账号有当前档案就优先用它 —— 改了署名/头像，历史留言跟着变
    name: row.acc_name || row.author,
    url: row.author_url ?? '',
    /**
     * 头像三档兜底：账号档案 → 留言时存下的 URL → 由邮箱哈希现拼。
     * 以前第三档交给前端（前端拿 `emailHash` 自己拼），等于把「无盐 md5(邮箱)」
     * 回给每个访客；现在服务端拼好，`emailHash` 不再外发。
     */
    avatar: row.acc_avatar || row.avatar || avatarFromHash(row.email_hash || ''),
    /** 站长本人的留言 —— 前台挂「站长」标（和 AI 标并列，两者可能同时出现） */
    admin: isOwner(row.acc_role),
    intro: row.body,
    at: new Date(row.ts).toISOString(),
    // 文章评论没有「收录进友链墙」这个概念，一律按 approved 给；
    // 留言板沿用原语义（visible = 已收录，pending = 等我看看）。
    status: row.status === 'visible' ? ('approved' as const) : ('pending' as const),
    /**
     * 2026-11-14 起**不再下发**这个字段。
     *
     * 它等于 `md5(lower(email))`，公开回发就是一个「这个邮箱在不在本站」的
     * 枚举 oracle（对任意候选邮箱算一次 md5 比对即可）。头像已经由 `avatar`
     * 兜住了，前端不需要它。保留字段名（空串）是为了兼容还没更新的旧前端缓存。
     */
    emailHash: '',
    likes,
    /** 是不是自己发的（登录态才算得出来；未登录恒 false） */
    mine: Boolean(opts.mine),
    /** 自己点过赞没有 —— 由服务端给，前台不用再猜 */
    liked: Boolean(opts.liked),
    replies: replies.map((r) => ({
      id: `c-${r.id}`,
      name: r.acc_name || r.author,
      // notify = 0 表示访客主动取消了 @：不给 to，前端就不显示「@某某」
      to: toOf(r),
      avatar: r.acc_avatar || r.avatar || avatarFromHash(r.email_hash || ''),
      emailHash: '',
      // 站长在自己的回复上也挂标 —— 回自己的楼和回别人的楼都得认得出
      admin: isOwner(r.acc_role),
      intro: r.body,
      at: new Date(r.ts).toISOString(),
    })),
  };
}

/**
 * 读列表：**主楼和回复分两条查**，主楼支持游标分页。
 *
 * 以前是一条 `ORDER BY ts DESC LIMIT 300` 把两类一次捞出来，再在内存里按 parent_id 分组。
 * 那样有个迟早会炸的坑：回复也算进这 300 条 —— 活跃的楼里回复一多，
 * 老的主楼就被挤出窗口，然后**它下面的回复全部变成孤儿、整栋楼从页面上消失**。
 * 现在先取一页主楼，再按这批 id 取它们的回复，数量再多也不会互相挤。
 *
 * 分页用 **ts 游标**（`before`）而不是 OFFSET：翻页时有人刚发了新留言，
 * OFFSET 会让同一条重复出现两次；按时间往前取则永远接着上一页。
 *
 * JOIN accounts 是为了拿「当前」头像与署名（改名换头像后历史留言跟着变）；
 * 身份表还没迁移时 accounts 可能不存在，整段退到不带 JOIN 的老查询 ——
 * **列表永远不能因为「新功能没就位」而挂掉**。
 */
async function loadBoardRows(
  env: Env,
  opts: { limit: number; before: number },
  slug: string,
): Promise<{ roots: CommentRow[]; reps: CommentRow[]; hasMore: boolean; nextBefore: number }> {
  const joined = `SELECT c.id, c.parent_id, c.author, c.author_url, c.avatar, c.body, c.status,
                          c.ts, c.email_hash, c.notify, c.account_id, c.reply_to_id,
                          a.avatar_url AS acc_avatar, CASE WHEN a.id IS NOT NULL THEN COALESCE(NULLIF(a.display_name,''),'匿名朋友') END AS acc_name, a.role AS acc_role
                     FROM comments c LEFT JOIN accounts a ON a.id = c.account_id`;
  const plain = `SELECT id, parent_id, author, author_url, avatar, body, status,
                        ts, email_hash, notify, account_id
                   FROM comments`;

  type Page = { roots: CommentRow[]; reps: CommentRow[]; hasMore: boolean; nextBefore: number };

  async function run(sel: string, prefix: 'c.' | ''): Promise<Page> {
    // 多取一条只为判断「还有没有」，不返回给前端
    const older = opts.before > 0 ? ` AND ${prefix}ts < ?` : '';
    const stmt = env.DB.prepare(
      `${sel} WHERE ${prefix}post_slug = ? AND ${prefix}parent_id IS NULL
        AND ${prefix}status IN ('visible', 'pending')${older}
        ORDER BY ${prefix}ts DESC LIMIT ?`,
    );
    const roots = opts.before > 0
      ? await stmt.bind(slug, opts.before, opts.limit + 1).all<CommentRow>()
      : await stmt.bind(slug, opts.limit + 1).all<CommentRow>();

    const fetched = roots.results ?? [];
    const hasMore = fetched.length > opts.limit;
    const page = hasMore ? fetched.slice(0, opts.limit) : fetched;
    const ids = page.map((r) => r.id);
    if (ids.length === 0) return { roots: [], reps: [], hasMore: false, nextBefore: 0 };

    const reps = await env.DB.prepare(
      `${sel} WHERE ${prefix}post_slug = ? AND ${prefix}parent_id IN (${ids.map(() => '?').join(',')})
        AND ${prefix}status IN ('visible', 'pending') ORDER BY ${prefix}ts ASC`,
    )
      .bind(slug, ...ids)
      .all<CommentRow>();

    return {
      roots: page,
      reps: reps.results ?? [],
      hasMore,
      // 下一页从这一页最旧的那条往前取
      nextBefore: page[page.length - 1]?.ts ?? 0,
    };
  }

  try {
    return await run(joined, 'c.');
  } catch {
    // 0023/0024/0025 没跑时 accounts 或 reply_to_id 可能不存在 —— 退到最朴素的查询
    return run(plain, '');
  }
}

// ——————————————————————————————————————————————————————————
// GET /<分区>?limit=20&before=<ts>
// ——————————————————————————————————————————————————————————
export async function getBoard(request: Request, env: Env, slug: string): Promise<Response> {
  const headers = withCors(request, env);
  try {
    const url = new URL(request.url);
    const asked = Number.parseInt(url.searchParams.get('limit') || '', 10);
    // 每页条数：默认 20，最多 50（再多首屏就没人愿意等了）
    const limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 50) : 20;
    const before = Number(url.searchParams.get('before') || '') || 0;

    const { roots: rootRows, reps: replyRows, hasMore, nextBefore } = await loadBoardRows(
      env,
      { limit, before },
      slug,
    );

    // 只统计本页主楼，最多绑定 50 个主楼和两个身份。
    const likeMap = new Map<number, number>();
    const likedSet = new Set<number>();
    const account = await currentAccount(request, env);
    if (rootRows.length) {
      const anonKey = await visitorKey(request, env);
      const keys = account ? [likeKeyOf(anonKey, account), anonKey] : [anonKey];
      const ids = rootRows.map((row) => row.id);
      const marks = (values: unknown[]) => values.map(() => '?').join(',');
      const likes = await env.DB.prepare(
        `SELECT comment_id, COUNT(*) AS n, MAX(visitor IN (${marks(keys)})) AS mine
         FROM friend_likes WHERE comment_id IN (${marks(ids)}) GROUP BY comment_id`,
      ).bind(...keys, ...ids).all<{ comment_id: number; n: number; mine: number }>();
      for (const row of likes.results ?? []) {
        likeMap.set(row.comment_id, row.n);
        if (row.mine) likedSet.add(row.comment_id);
      }
    }

    const byParent = new Map<number, CommentRow[]>();
    for (const r of replyRows) {
      if (r.parent_id === null) continue;
      const list = byParent.get(r.parent_id) ?? [];
      list.push(r);
      byParent.set(r.parent_id, list);
    }

    const items = rootRows.map((r) =>
      toEntry(
        r,
        // 楼中楼按时间正序，读起来才是对话顺序
        (byParent.get(r.id) ?? []).sort((a, b) => a.ts - b.ts),
        likeMap.get(r.id) ?? 0,
        {
          mine: Boolean(account) && r.account_id === account!.id,
          liked: likedSet.has(r.id),
        },
      ),
    );

    return json(
      {
        ok: true,
        items,
        /** 还有更早的没有 —— 前端据此显示「加载更多」 */
        hasMore,
        /** 下一页的游标（这一页最旧那条的 ts）；0 = 没有了 */
        nextBefore,
        // 前台据此决定「能不能发」以及要不要显示登录入口
        auth: {
          signedIn: Boolean(account),
          requireLogin: isOn(env.REQUIRE_LOGIN),
        },
      },
      200,
      headers,
    );
  } catch (err) {
    console.error('[comments] 读取失败:', err instanceof Error ? err.message : err);
    return json({ ok: false, error: 'storage', message: '列表暂时读不出来' }, 502, headers);
  }
}

// ——————————————————————————————————————————————————————————
// POST —— 新建一条主楼
// ——————————————————————————————————————————————————————————
export async function postComment(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  cfg: BoardCfg,
): Promise<Response> {
  const headers = withCors(request, env);
  let body: Payload;
  try {
    body = (await request.json()) as Payload;
  } catch {
    return json({ ok: false, error: 'bad_request', message: '请求格式不对' }, 400, headers);
  }

  // 未登录能不能发：REQUIRE_LOGIN（默认开）。身份表还没迁移时 account 是 undefined，
  // 这种情况放行 —— 否则一次没跑完的迁移会把整个评论区锁死（见 currentAccount 注释）。
  const account = await currentAccount(request, env);
  if (isOn(env.REQUIRE_LOGIN) && account === null) {
    return json({ ...loginRequiredMessage() }, 401, headers);
  }

  const v = validate(body, Boolean(account), cfg.kind);
  if (!v.ok) {
    // 带上 message：前台失败提示优先读它，没有就只会落成一句笼统的「稍后再试」
    const message = Object.values(v.fields)[0] || '内容需要改一下';
    return json({ ok: false, error: 'validation', message, fields: v.fields }, 400, headers);
  }

  const now = Date.now();
  const key = await visitorKey(request, env);

  // 限流：同一个「人」10 分钟最多 6 条（登录按账号、未登录按 IP|UA）
  if (await overRate(env, account, key, now, cfg.slug)) {
    return json(
      { ok: false, error: 'rate_limited', message: '说得有点频繁，歇一会儿再来 ~' },
      429,
      headers,
    );
  }

  try {
    // 只认 32 位 hex；它只决定头像，所以前端传什么都不会影响安全
    const hashRaw = String(body.avatarHash ?? '').trim().toLowerCase();
    const hash = /^[a-f0-9]{32}$/.test(hashRaw) ? hashRaw : null;

    /**
     * 署名、站点、头像：**登录后一律以档案为准**，前端传的当作没看见。
     *
     * 以前是 `v.name || account.display_name`，看着只是「允许本条覆盖」，
     * 实际等于「任何登录用户都能把自己写成任意名字」—— 实测传一个 `name: "爱弥斯"`
     * 就顶着 AI 的名字和徽章发帖了。三格在登录后本来就不显示，这条口子没有任何产品价值。
     *
     * 邮箱反过来 —— 登录后一律不落明文，通知走 `accounts.email`。
     */
    const author = account
      ? (account.display_name || '匿名朋友').slice(0, LIMITS.author)
      : v.v.name.slice(0, LIMITS.author);
    const site = account ? account.site_url || '' : v.v.url;
    const avatar = account ? account.avatar_url || avatarFromEmail(account.email) : v.v.avatar;
    const emailHash = account ? account.email_hash : hash;
    const emailPlain = account ? null : v.v.email || null;

    /**
     * 发布前审核 —— **每一条都会过这一遍**，没有开关。
     *
     * 这是唯一一条会挡住访客提交的路径，每条多花 200ms~1s（Jev 快，走聊天模型的慢）。
     * 规则（类别 / 阈值）在 /admin/review，判定逻辑在 admin/ai.ts 的 moderateComment。
     *
     * 三条原则：
     *   · 审核自己挂了（超时、key 失效、表没迁移）→ **放行**。宁可漏一条垃圾，
     *     也不能因为上游抖动就让评论区收不到话。
     *   · 命中就落 `spam`，**不丢** —— 前台不展示，收件箱「垃圾」里留着能复核，
     *     误判了站长点一下就放行。
     *   · 不告诉访客「你被拦了」。判定理由里常有「像广告」这种话，说出去很冲。
     */
    let status: string = cfg.kind === 'friends' ? 'pending' : 'visible';
    /** 判定结果留到 INSERT 之后 —— 记录表要 comment_id，此刻还没有 */
    let mod: ModerationResult | null = null;
    try {
      mod = await moderateComment(env, {
        id: 0,
        author,
        body: plainOf(v.v.intro),
        path: cfg.path,
        replies: [],
      });
      if (mod?.hit) {
        status = 'spam';
        console.log(`[comments] 审核拦截 ${author}：${mod.verdict} ${mod.score} >= ${mod.threshold}`);
      }
    } catch (e) {
      console.warn('[comments] 审核失败，照常收下：', e instanceof Error ? e.message : e);
    }

    /**
     * 留言板的新留言一律 `pending`（被审核拦下的落 `spam`）。
     *
     * ⚠️ 留言板里的 pending **不是「待审核」**，是「还没收录进友链墙」——
     * 前台徽章据此显示「等我看看」。内容审核在上一步已经做完了。
     * 文章评论没有这个环节，直接 `visible`。
     */
    const deleteToken = newDeleteToken();

    const res = await env.DB.prepare(
      `INSERT INTO comments (post_slug, parent_id, author, email, email_hash, author_url, avatar, body, status, ts, ip_hash, delete_token, account_id)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        cfg.slug,
        author,
        emailPlain,
        emailHash,
        site || null,
        avatar || null,
        v.v.intro,
        status,
        now,
        key,
        deleteToken,
        account?.id ?? null,
      )
      .run();

    const id = Number(res.meta.last_row_id);

    /**
     * 拦了就要留下依据 —— 命中才写，一条留言最多一行。
     *
     * 走 waitUntil：这只是「记一笔证据」，不该让访客多等。
     * recordModeration 内部全 try/catch，记不下也不影响这条已经落库的事实。
     */
    if (mod?.hit) {
      ctx.waitUntil(
        recordModeration(env, {
          commentId: id,
          verdict: mod.verdict,
          score: mod.score,
          threshold: mod.threshold,
          reasons: mod.reasons,
          note: mod.note,
          model: mod.model,
          ms: mod.ms,
        }),
      );
    }

    /* ————— 下面两段只有留言板要，文章评论不走 ————— */

    /**
     * 判成友链申请的，补一条「友链审核」待审记录。
     *
     * **留言板和友链申请表是两条队列**：留言落 `comments`，友链审核读 `applications`，
     * 两者之间原本没有任何桥 —— 有人按「站点名称 / 地址 / 头像 / 简介」留言申请，
     * 后台「友链审核」那页就永远是 0 条（2026-11-18 站长的原话：「为什么没有申请」）。
     *
     * 判据两个来源，任一命中都补录：
     *   · judge 同一次调用里顺手判出来的 `friendApply`（能认出不按格式写的）
     *   · 结构化字段正则（judge 没配、超配额、或漏判时的兜底）
     *
     * ⚠️ 只识别、不拦截：这条路径和留言收不收完全无关，被判 spam 的也绝不进待审。
     */
    if (cfg.kind === 'friends' && status !== 'spam') {
      const plain = plainOf(v.v.intro);
      const structured = parseApplyBody(plain);
      if (structured || mod?.friendApply?.yes) {
        const apply = structured ?? fallbackApply(plain, author, site);
        // 邮箱一起带上 —— 审核通过后要联系对方，这里不填就只剩一条孤儿记录
        if (apply) ctx.waitUntil(saveApply(env, apply, emailPlain));
      }
    }

    /**
     * 小爱回一句 —— 留言板和文章评论都回，**规则完全同一套**
     * （见 admin/ai.ts 的 autoReplyTo：只回顶层、路径闸、关键词、单访客额度、
     *   幂等、站长本人不触发、先过 judge 再起草）。
     *
     * 把 `mod` 递进去：同一条留言刚刚已经判过一次，她那边直接复用结论，
     * 不再重判（省一次 judge 调用）。`mod` 为 null 也照传 —— 表示「判过、没结果」。
     *
     * **必须走 waitUntil**：它要做判定 + 起草两次模型调用（1~3 秒），
     * await 在请求路径上会让访客盯着"提交中"发呆。
     * 失败也只是少一条回复 —— autoReplyTo 内部全 try/catch，不抛错。
     * 被判成垃圾的就不叫小爱来接话了 —— 别在她嘴里复述一条广告。
     */
    if (status !== 'spam') ctx.waitUntil(autoReplyTo(env, id, { verdict: mod }));

    // 通知站长（配了 RESEND_KEY + MAIL_TO 才发）
    if (env.MAIL_TO) {
      // 邮件标题别把 slug 塞进去（那是一串英文），页面地址放到正文里就行
      const where = cfg.kind === 'friends' ? '友链评论区' : '文章评论';
      const link = cfg.kind === 'friends' ? `${SITE}/links/#friends-comments` : `${SITE}${cfg.path}#comments`;
      ctx.waitUntil(
        sendMail(env, {
          to: env.MAIL_TO,
          subject: `${where} · ${author}`,
          text: `有人留了言：\n\n${plainOf(v.v.intro)}\n\n站点：${site || '（没填）'}\n\n${link}`,
        }),
      );
      // 机会式补发积压的通知信：cron 每天才一次，有人留言说明站点正热，
      // 顺手把队列里到期的那几封发掉（只试 2 封，别在访客路径上耗时）
      ctx.waitUntil(flushOutbox(env, 2).catch(() => {}));
    }

    return json(
      {
        ok: true,
        entry: {
          id: `c-${id}`,
          name: author,
          url: site,
          avatar,
          // 自己发的这条也要立刻挂上站长标，别等刷新
          admin: account?.role === 'admin',
          intro: v.v.intro,
          at: new Date(now).toISOString(),
          status: cfg.kind === 'friends' ? 'pending' : 'approved',
          emailHash: emailHash ?? '',
          likes: 0,
          mine: true,
          liked: false,
          replies: [],
        },
        // ⚠️ 只在这里返回一次，列表接口永远不带它
        deleteToken,
      },
      200,
      headers,
    );
  } catch (err) {
    console.error('[comments] 写入失败:', err instanceof Error ? err.message : err);
    return json({ ok: false, error: 'storage', message: '这条没能存下来，稍后重试' }, 502, headers);
  }
}

// ——————————————————————————————————————————————————————————
// POST /:id/reply —— 回复（自动 @ + 邮件通知）
// ——————————————————————————————————————————————————————————
/** 只允许操作某个分区里的留言（`match` 拿到这条的 post_slug 后自己判） */
export type SlugMatch = (slug: string) => boolean;

export async function postReply(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  idParam: string,
  match: SlugMatch,
): Promise<Response> {
  const headers = withCors(request, env);
  const parentId = Number(idParam);
  if (!Number.isInteger(parentId) || parentId <= 0) {
    return json({ ok: false, error: 'bad_request', message: '找不到这条留言' }, 400, headers);
  }

  let body: Payload;
  try {
    body = (await request.json()) as Payload;
  } catch {
    return json({ ok: false, error: 'bad_request', message: '请求格式不对' }, 400, headers);
  }

  const account = await currentAccount(request, env);
  if (isOn(env.REQUIRE_LOGIN) && account === null) {
    return json({ ...loginRequiredMessage() }, 401, headers);
  }

  // 只允许回复主楼（不做无限嵌套），并且要能拿到被回复者的邮箱用于通知。
  // 登录后留言不再存明文邮箱，所以从账号那边取 —— 这也是「邮箱只在一个地方」的好处。
  const parent = await env.DB.prepare(
    `SELECT c.id AS id, c.author AS author, c.email AS email, a.email AS acc_email,
            c.account_id AS acc_id, c.post_slug AS post_slug
       FROM comments c LEFT JOIN accounts a ON a.id = c.account_id
      WHERE c.id = ? AND c.parent_id IS NULL AND c.status != 'deleted'`,
  )
    .bind(parentId)
    .first<{
      id: number;
      author: string;
      email: string | null;
      acc_email: string | null;
      acc_id: number | null;
      post_slug: string;
    }>();

  // 不区分「没这条」和「不是这个分区的」—— 免得能拿来探测 id 是否存在
  if (!parent || !match(parent.post_slug)) {
    return json({ ok: false, error: 'not_found', message: '这条留言已经不在了' }, 404, headers);
  }

  const slug = parent.post_slug;
  const kind: BoardCfg['kind'] = slug === FRIENDS_SLUG ? 'friends' : 'post';
  const cfg: BoardCfg = { slug, path: slug === FRIENDS_SLUG ? '/friends/' : slug, kind };

  const v = validate(body, Boolean(account), kind);
  if (!v.ok) {
    const message = Object.values(v.fields)[0] || '内容需要改一下';
    return json({ ok: false, error: 'validation', message, fields: v.fields }, 400, headers);
  }

  const now = Date.now();
  const key = await visitorKey(request, env);

  // 回复与主楼共用同一个限流额度 —— 以前回复**完全没有闸门**，
  // 只要有一栋楼存在就能无限往里刷
  if (await overRate(env, account, key, now, slug)) {
    return json(
      { ok: false, error: 'rate_limited', message: '说得有点频繁，歇一会儿再来 ~' },
      429,
      headers,
    );
  }

  /**
   * 是不是在回「某一条回复」。**仍然平铺在同一层**，只记一个指针（见 0025 迁移）。
   * 校验必须带上 `parent_id = ?`：不然可以拿别栋楼的回复 id 当目标，
   * 把通知发到不相干的人那里去。
   * 找不到（刚被删）就当回复主楼，不报错 —— 用户那边不该因为一条已删的回复发不出去。
   */
  const replyToId = Number(body.replyTo ?? 0) || 0;
  const target = replyToId
    ? await env.DB.prepare(
        `SELECT c.author AS author, c.email AS email, a.email AS acc_email, CASE WHEN a.id IS NOT NULL THEN COALESCE(NULLIF(a.display_name,''),'匿名朋友') END AS acc_name,
                c.account_id AS acc_id
           FROM comments c LEFT JOIN accounts a ON a.id = c.account_id
          WHERE c.id = ? AND c.parent_id = ? AND c.post_slug = ? AND c.status != 'deleted'`,
      )
        .bind(replyToId, parentId, slug)
        .first<{
          author: string;
          email: string | null;
          acc_email: string | null;
          acc_name: string | null;
          acc_id: number | null;
        }>()
    : null;

  /** 被回复的人（名字用于 @ 显示，邮箱用于发信）；没有二级目标就是主楼作者 */
  const targetName = target ? target.acc_name || target.author : parent.author;

  /**
   * 通知收件人 —— **只给「登录账号」的邮箱发信**。
   *
   * 2026-11-14 加固：匿名留言的 `email` 是访客随手填的、从未验证过，
   * 以前拿它当收件人 = 任何人填上受害者邮箱留一条言、再自己回一条，
   * 就能用 `noreply@qingwu.ink` 把攻击者写的正文投递到受害者信箱
   * （骚扰 + 消耗发信域名信誉）。现在只有 `account_id` 非空（邮箱经 OTP 验过）才发。
   */
  const targetEmail = target
    ? target.acc_id
      ? target.acc_email || null
      : null
    : parent.acc_id
      ? parent.acc_email || null
      : null;

  try {
    // 默认 @ 对方（发信）；访客手动取消就是 false
    const notify = body.notify === false ? 0 : 1;

    // 同留言：登录后署名/站点/头像一律取档案，不接受前端覆盖（防冒充）
    const author = account
      ? (account.display_name || '匿名朋友').slice(0, LIMITS.author)
      : v.v.name.slice(0, LIMITS.author);
    const site = account ? account.site_url || '' : v.v.url;
    const avatar = account ? account.avatar_url || avatarFromEmail(account.email) : v.v.avatar;

    /**
     * 回复也要过审。
     *
     * ⚠️ 这里原来直接写死 `status='visible'` —— 只要主楼过了审，回复就是一条
     * **完全不过筛的通道**：广告、辱骂随便回，一样挂在前台，站长连拦截记录都看不到。
     * 现在和主楼同一套：判一遍，命中落 `spam`（前台不展示，收件箱里能复核）。
     * 审核自己挂了照常放行 —— 规则同主楼，宁可漏一条也不让评论区发不出话。
     */
    let status = 'visible';
    let mod: ModerationResult | null = null;
    try {
      mod = await moderateComment(env, {
        id: 0,
        author,
        body: plainOf(v.v.intro),
        path: cfg.path,
        replies: [],
      });
      if (mod?.hit) {
        status = 'spam';
        console.log(`[comments] 回复被拦 ${author}：${mod.verdict} ${mod.score} >= ${mod.threshold}`);
      }
    } catch (e) {
      console.warn('[comments] 回复审核失败，照常收下：', e instanceof Error ? e.message : e);
    }

    const res = await env.DB.prepare(
      `INSERT INTO comments (post_slug, parent_id, author, email, email_hash, author_url, avatar, body, status, ts, ip_hash, notify, account_id, reply_to_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        slug,
        parentId,
        author,
        account ? null : v.v.email || null,
        account ? account.email_hash : null,
        site || null,
        avatar || null,
        v.v.intro,
        status,
        now,
        key,
        notify,
        account?.id ?? null,
        target ? replyToId : null,
      )
      .run();

    const id2 = Number(res.meta.last_row_id);

    // 被拦下的回复留一笔依据（与主楼同一张表、同一套口径）
    if (mod?.hit) {
      ctx.waitUntil(
        recordModeration(env, {
          commentId: id2,
          verdict: mod.verdict,
          score: mod.score,
          threshold: mod.threshold,
          reasons: mod.reasons,
          note: mod.note,
          model: mod.model,
          ms: mod.ms,
        }),
      );
    }

    // 通知被回复的人：他登录了就用账号邮箱，老留言用当时填的邮箱。
    // 二级回复通知的是**被回复的那条**，不是主楼 —— 不然一句「谢谢」会把楼主也叫起来。
    // notify = 0 表示访客主动取消了 @，那就不打扰对方。
    // 被判成垃圾的也不发 —— 别替一条广告去敲人家的门。
    const notifyTo = targetEmail;
    if (notify && notifyTo && status !== 'spam') {
      const where = kind === 'friends' ? '友链评论区' : '文章评论';
      ctx.waitUntil(
        sendMail(env, {
          to: notifyTo,
          // 用回复者的名字，别写死「清吾」—— 站长现在会用「爱弥斯」的身份回复
          subject: `${author} 回复了你在${where}的留言`,
          text: boardMailText({
            kind: 'reply',
            from: author,
            toName: targetName,
            // 邮件是纯文本，别把 Markdown 标记原样塞进去
            body: plainOf(v.v.intro),
            site,
            where,
            link: kind === 'friends' ? `${SITE}/links/#friends-comments` : `${SITE}${cfg.path}#comments`,
          }),
        }),
      );
      // 同上：机会式补发（回复场景下被回复的人更在等这封信）
      ctx.waitUntil(flushOutbox(env, 2).catch(() => {}));
    }

    return json(
      {
        ok: true,
        reply: {
          id: `c-${id2}`,
          name: author,
          admin: account?.role === 'admin',
          // @ 的是「被回复的那条」的作者；回主楼时就是主楼作者
          to: notify ? targetName : '',
          replyToId: target ? `c-${replyToId}` : '',
          // 访客回复一般没有头像；站长用爱弥斯身份回复时带上，前端就显示那张脸
          avatar: avatar || '',
          // 头像挂了的时候要用它换 Cravatar —— 回复也走三档兜底，不能只给首字
          emailHash: account ? account.email_hash : null,
          intro: v.v.intro,
          at: new Date(now).toISOString(),
        },
      },
      200,
      headers,
    );
  } catch (err) {
    console.error('[comments] 回复失败:', err instanceof Error ? err.message : err);
    return json({ ok: false, error: 'storage', message: '回复没能存下来，稍后重试' }, 502, headers);
  }
}

// ——————————————————————————————————————————————————————————
// POST /:id/like —— 点赞（按访客去重，可取消）
// ——————————————————————————————————————————————————————————
export async function postLike(
  request: Request,
  env: Env,
  idParam: string,
  match: SlugMatch,
): Promise<Response> {
  const headers = withCors(request, env);
  const commentId = Number(idParam);
  if (!Number.isInteger(commentId) || commentId <= 0) {
    return json({ ok: false, error: 'bad_request' }, 400, headers);
  }

  /**
   * 先确认这条留言真的在。
   *
   * 以前不查就写 `friend_likes` —— 任何 id 都能点出一行「赞」，
   * 表可以被无意义地撑大（`SELECT COUNT(*) WHERE comment_id=?` 还会跟着变慢），
   * 而且回给前端一个并不属于任何留言的计数。
   */
  const exists = await env.DB.prepare(
    `SELECT post_slug AS post_slug FROM comments WHERE id = ? AND status != 'deleted'`,
  )
    .bind(commentId)
    .first<{ post_slug: string }>();
  if (!exists || !match(exists.post_slug)) {
    return json({ ok: false, error: 'not_found' }, 404, headers);
  }

  // 登录后按账号去重（换设备也算同一个人的赞）；未登录仍按 IP|UA 哈希
  const account = await currentAccount(request, env);
  const anonKey = await visitorKey(request, env);
  /**
   * **同一个人可能占两个 key**：没登录时点是 `IP|UA 哈希`，登录后是 `a<id>`。
   * 只查一种的话，同一个人登录前后各点一次就算两票 —— 实测确实能刷出 +2。
   * 所以取消/判重都同时认这两种；真正插入时只写账号那一个（登录后身份是账号）。
   */
  const keys = account ? [likeKeyOf(anonKey, account), anonKey] : [anonKey];
  const inClause = keys.map(() => '?').join(',');

  try {
    const existing = await env.DB.prepare(
      `SELECT visitor FROM friend_likes WHERE comment_id = ? AND visitor IN (${inClause})`,
    )
      .bind(commentId, ...keys)
      .all<{ visitor: string }>();

    if ((existing.results ?? []).length > 0) {
      // 全删：历史数据里可能两种 key 都在，取消就该整个取消掉
      await env.DB.prepare(
        `DELETE FROM friend_likes WHERE comment_id = ? AND visitor IN (${inClause})`,
      )
        .bind(commentId, ...keys)
        .run();
    } else {
      await env.DB.prepare(
        'INSERT OR IGNORE INTO friend_likes (comment_id, visitor, ts, account_id) VALUES (?, ?, ?, ?)',
      )
        .bind(commentId, keys[0]!, Date.now(), account?.id ?? null)
        .run();
    }

    const cnt = await env.DB.prepare('SELECT COUNT(*) AS n FROM friend_likes WHERE comment_id = ?')
      .bind(commentId)
      .first<{ n: number }>();

    return json(
      { ok: true, liked: (existing.results ?? []).length === 0, likes: cnt?.n ?? 0 },
      200,
      headers,
    );
  } catch (err) {
    console.error('[comments] 点赞失败:', err instanceof Error ? err.message : err);
    return json({ ok: false, error: 'storage' }, 502, headers);
  }
}

// ——————————————————————————————————————————————————————————
// DELETE /:id —— 留言人删自己的
// ——————————————————————————————————————————————————————————
//
// 凭据是创建时发的那串 token（存 localStorage），或者登录账号本身。
// 校验不过一律 403，不区分「没这条」和「不是你的」，免得能拿来探测 id 是否存在。
//
// 删除是**软删**（status='deleted'），GET 的过滤会跳过；需要恢复就直接改状态，
// 比硬删安全。
//
// ⚠️ 这里**不按 post_slug 限定**：`match` 只在「这条属于谁的分区」上做归属判断时有用，
//    但删除的授权锚点是 account_id / delete_token，和分区无关。
//    于是「我的留言」抽屉里点删除，文章评论也删得掉（原来只认好友链评论区）。
export async function deleteComment(
  request: Request,
  env: Env,
  idParam: string,
  _match?: SlugMatch,
): Promise<Response> {
  const headers = withCors(request, env);
  const id = Number(idParam);
  if (!Number.isInteger(id) || id <= 0) {
    return json({ ok: false, error: 'bad_request' }, 400, headers);
  }

  let body: { token?: unknown };
  try {
    body = (await request.json()) as { token?: unknown };
  } catch {
    return json({ ok: false, error: 'bad_request', message: '请求格式不对' }, 400, headers);
  }

  const token = String(body.token ?? '').trim();
  // 凭证可以不给 —— 登录用户直接凭 account_id 判，见下面
  if (token && !/^[a-f0-9]{32}$/i.test(token)) {
    return json({ ok: false, error: 'forbidden', message: '这个删除凭证不对' }, 403, headers);
  }

  const row = await env.DB.prepare(
    'SELECT delete_token, status, account_id, parent_id FROM comments WHERE id = ?',
  )
    .bind(id)
    .first<{ delete_token: string | null; status: string; account_id: number | null; parent_id: number | null }>();

  if (!row) {
    return json({ ok: false, error: 'not_found', message: '这条留言已经不在了' }, 404, headers);
  }

  /**
   * 判定顺序：**账号 → 删除凭证**。
   *
   * 账号优先是迁移之后的主路径（换设备也能删）；`delete_token` 留着兜底 ——
   * 迁移前的匿名留言、以及没留邮箱的老留言，仍然只有那台设备能删。
   */
  const account = await currentAccount(request, env);
  const byAccount = Boolean(account) && row.account_id === account!.id;
  const byToken = Boolean(token) && Boolean(row.delete_token) && (await secretEqual(token, row.delete_token!));

  if (!byAccount && !byToken) {
    return json(
      { ok: false, error: 'forbidden', message: '只有留言的人自己能删这条' },
      403,
      headers,
    );
  }
  // 已经删过就直接当成功，免得多点两下报错
  if (row.status === 'deleted') return json({ ok: true }, 200, headers);

  /**
   * 删主楼就把整栋一起删 —— 光把主楼置 deleted，它的回复会变成一串
   * 没有主楼的孤儿：列表里看不见（分组时找不到父楼），**但谁也删不掉**
   * （接口只能按 id 一条条删，而它们不在任何列表里）。
   * 删单条回复时 `parent_id` 非空，就只删它自己。
   */
  const stmts = [env.DB.prepare("UPDATE comments SET status = 'deleted' WHERE id = ?").bind(id)];
  if (row.parent_id === null) {
    stmts.push(
      env.DB.prepare("UPDATE comments SET status = 'deleted' WHERE parent_id = ?").bind(id),
    );
  }
  await env.DB.batch(stmts);

  return json({ ok: true }, 200, headers);
}
