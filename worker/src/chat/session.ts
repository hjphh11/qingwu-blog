// 长亭 · 换底层后的登录桥（2027-01-02）
//
// 长亭前端不再自己存聊天数据，消息 / 房间 / 在线 / 已读全部走 Synapse + matrix-js-sdk。
// 但登录仍然是博客账号体系（邮箱唯一锚点）—— 所以只需要worker 做两件事：
//
//   1) POST /chat/session
//      拿博客会话（q_sess / q_chat_guest）换一个 Matrix 的 access_token。
//      · 已登录账号：用户名就是 Matrix localpart（@username:matrix.qingwu.ink），
//        没建号就用 admin 接口补建（密码随机、不落库），token 由 admin 「login as user」
//        签发并 AES 加密缓存在 accounts.matrix_token（sender.ts 的 tokenOf）。
//      · 访客：每个访客账号一个独立的 @guest_<id> 的 Matrix 号（不是共用的 @guest），
//        昵称取 accounts.display_name。这样收/发/撤回都是本人，不冲突。
//      · 顺手确保这个人在大厅里（ensureHallMembership：房间是邀请制，管理员邀请 → 自己 join）。
//   2) GET /chat/roster
//      本站成员名册（accounts 里已开通 Matrix 的账号）+ 互联站点名册（chat_roster 缓存）。
//      不读任何 chat_* 聊天数据表 —— 那些表是旧底层的，已经不用了。
//
// 安全：返回 access_token 等于把这个人登录态交出去，所以 POST 必须校验 Origin + cookie 会话。

import type { Env } from '../types';
import { json, originAllowed, parseOrigins } from '../util';
import { corsHeaders, randomToken } from '../auth/common';
import { chatSessionUser, type AccountRow } from '../auth/store';
import { avatarFromHash } from '../auth/avatar';
import { chatTokenFor, ensureHallMembership } from './sender';
import { getRoster, hostOfUrl } from './roster';

/** 只放行「本站来源」调用—— 同 guest.ts 的口径 */
function originOk(request: Request, env: Env): boolean {
  const allowed = parseOrigins(env.ALLOWED_ORIGINS).filter((o) => o !== '*');
  allowed.push(new URL(request.url).origin);
  if (env.SITE_URL) allowed.push(env.SITE_URL);
  return originAllowed(request.headers.get('origin'), allowed);
}

function synapseAdmin(env: Env): { hs: string; admin: string; server: string } | null {
  const hs = String(env.SYNAPSE_HS ?? env.MATRIX_HS ?? '').trim().replace(/\/+$/, '');
  const admin = String(env.SYNAPSE_ADMIN_TOKEN ?? env.ACCOUNT_MATRIX_ADMIN_TOKEN ?? '').trim();
  const accountHs = String(env.ACCOUNT_MATRIX_HS ?? '').trim();
  let server = '';
  try {
    server = new URL(accountHs).host;
  } catch {
    server = '';
  }
  if (!hs || !admin || !server) return null;
  return { hs, admin, server };
}

/**
 * 确保账号有 Matrix 身份。
 *
 * 已开通（active + matrix_user_id）直接返回；否则用 admin API 建号/UPSERT。
 * 密码是随机 32 字节 —— 站点不存它，用户也不需要知道（登录态永远由博客会话换）。
 * 以后用户用密码登录博客时，syncMatrix 会把密码同步成真正的站内密码（matrix_pw_synced_at 还没置）。
 */
async function ensureMatrixUserId(env: Env, a: AccountRow): Promise<string | null> {
  const cfg = synapseAdmin(env);
  if (!cfg) return null;
  if (a.matrix_status === 'active' && a.matrix_user_id) return a.matrix_user_id;

  const localpart =
    a.role === 'chat_guest'
      ? `guest_${a.id}`
      : String(a.username ?? '').trim().toLowerCase();
  if (!localpart || (a.role !== 'chat_guest' && a.username_provisional)) return null;

  const userId = `@${localpart}:${cfg.server}`;
  try {
    const res = await fetch(
      `${cfg.hs}/_synapse/admin/v2/users/${encodeURIComponent(userId)}`,
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${cfg.admin}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          password: randomToken(24),
          displayname: a.display_name || localpart,
          admin: false,
        }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) {
      console.warn(`[chat/session] 建号失败 ${res.status}（${userId}）`);
      return null;
    }
  } catch (err) {
    console.warn('[chat/session] 建号异常：', err instanceof Error ? err.message : err);
    return null;
  }

  const now = Date.now();
  await env.DB.prepare(
    `UPDATE accounts SET matrix_status='active', matrix_user_id=?, matrix_hs=?,
       matrix_created_at=coalesce(matrix_created_at,?), matrix_name_synced_at=?,
       matrix_token=NULL
     WHERE id=?`,
  )
    .bind(userId, env.ACCOUNT_MATRIX_HS ?? null, now, now, a.id)
    .run();
  return userId;
}

function guestOf(a: AccountRow) {
  if (a.role !== 'chat_guest') return null;
  return {
    role: 'chat_guest' as const,
    id: a.id,
    name: a.display_name || `访客#${a.id}`,
    avatar: a.avatar_url || avatarFromHash(a.email_hash || ''),
    avatarCustom: false as const,
    emailHash: a.email_hash || '',
    site: '',
  };
}

export async function postSession(request: Request, env: Env): Promise<Response> {
  const headers = corsHeaders(request, env);
  if (!originOk(request, env)) return json({ ok: false, reason: 'origin' }, 403, headers);

  const cur = await chatSessionUser(request, env);
  if (!cur) {
    return json({ ok: false, reason: 'login', message: '先登录或访客加入，再进长亭。' }, 401, headers);
  }
  const a = cur.account;

  const userId = await ensureMatrixUserId(env, a);
  if (!userId) {
    return json(
      { ok: false, reason: 'identity', message: '大厅身份还没准备好：请先在个人页设置用户名或稍后再试。' },
      409,
      headers,
    );
  }

  // 进大厅（邀请制：管理员邀请 → 自己 join）。失败不挡登录，前端同步时还会再试一次 join。
  const joined = await ensureHallMembership(env, a.id).catch(() => false);

  const tok = await chatTokenFor(env, a.id);
  if (!tok) {
    return json({ ok: false, reason: 'token', message: '暂时拿不到大厅通行证，稍后再试。' }, 502, headers);
  }

  return json(
    {
      ok: true,
      baseUrl: String(env.ACCOUNT_MATRIX_HS ?? 'https://matrix.qingwu.ink').replace(/\/+$/, ''),
      userId,
      accessToken: tok.token,
      roomId: String(env.MATRIX_ROOM ?? ''),
      joined,
      silent: Boolean((a as unknown as { matrix_silent?: number }).matrix_silent),
      guest: guestOf(a),
      me: {
        id: a.id,
        name: a.display_name || `茶客#${a.id}`,
        avatar: a.avatar_url || avatarFromHash(a.email_hash || ''),
        admin: a.role === 'admin',
        role: a.role,
        mxid: userId,
      },
    },
    200,
    headers,
  );
}

/**
 * GET /chat/roster —— 名册（只读 accounts 与互联名册缓存，不碰聊天数据）
 *
 * accounts：本站已经开通大厅身份的账号，给前端拼「本站成员」；头像仍然走
 * `/api/chat/avatar/u/:id`（worker 代理，公开可缓存）。
 * peers：互联站点（federated-chat members.json 缓存版），带 homeserver 方便前端
 * 按 mxid 的 server 映射站名。
 */
export async function getRosterApi(request: Request, env: Env): Promise<Response> {
  const headers = corsHeaders(request, env);
  if (!originOk(request, env)) return json({ ok: false, reason: 'origin' }, 403, headers);

  const rows = await env.DB.prepare(
    `SELECT id, username, display_name AS name, bio, site_url AS site, role,
            matrix_user_id AS mxid
       FROM accounts
      WHERE status = 'active' AND role IN ('visitor', 'admin')
        AND matrix_status = 'active' AND matrix_user_id IS NOT NULL
      ORDER BY (role = 'admin') DESC, id ASC
      LIMIT 200`,
  ).all<{
    id: number;
    username: string | null;
    name: string | null;
    bio: string | null;
    site: string | null;
    role: string | null;
    mxid: string | null;
  }>();

  const accounts = (rows.results ?? []).map((r) => ({
    id: r.id,
    username: r.username || '',
    name: r.name || `茶客#${r.id}`,
    avatar: `/api/chat/avatar/u/${r.id}`,
    bio: r.bio || '',
    site: r.site || '',
    admin: r.role === 'admin',
    mxid: r.mxid || '',
  }));

  let peers: Array<Record<string, unknown>> = [];
  try {
    const roster = await getRoster(env, Date.now());
    const selfHost = hostOfUrl(String(env.SITE_URL ?? '')) || 'qingwu.ink';
    const bare = (h: string) => h.replace(/^www\./i, '').toLowerCase();
    const entries = roster.map((m) => ({
      host: m.host,
      name: m.name,
      n: 0,
      home: false,
      icon: m.icon || undefined,
      url: m.url || undefined,
      desc: m.desc || undefined,
      color: m.color || undefined,
      hs: m.homeserver || '',
    }));
    const homeEntry =
      entries.find((m) => bare(m.host) === bare(selfHost)) ??
      entries.find((m) => m.hs && bare(m.hs.replace(/^matrix\./i, '')) === bare(selfHost));
    peers = [
      {
        host: homeEntry?.host || selfHost,
        name: '',
        n: 0,
        home: true,
        icon: homeEntry?.icon,
        url: homeEntry?.url,
      },
      ...entries.filter((m) => m !== homeEntry),
    ];
  } catch (err) {
    console.warn('[chat/roster] 读互联名册失败：', err instanceof Error ? err.message : err);
  }

  return json({ ok: true, accounts, peers }, 200, headers);
}
