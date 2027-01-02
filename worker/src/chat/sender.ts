/**
 * 长亭 · 出站「用谁的身份发」
 *
 * 规则（站长 2026-11-28 定）：
 *   · 登录用户且已经建好自建号（`matrix_status='active'`）→ **用他自己的 token**，
 *     **不加**正文协议头（sender 本身就是他）；
 *   · 访客（`role='chat_guest'`）、还是 `pending/none` 的用户 → 用**共用的 `@guest`**，
 *     **加** `[ID:昵称];[URL:头像]` 协议头（否则大厅里全叫「长亭访客」）。
 *
 * ## 为什么要在这里现取 token
 *
 * 账号体系 v2 建号时是 `inhibit_login: true`（拿不到 access_token，也不该留密码）。
 * 发消息需要 token，所以用**服务端的 admin 接口**给该用户签一个：不是替用户登录，
 * 是「服务器替自己的用户要一个设备令牌」，随时可以 revoke。
 * 签出来的 token 用 AES-GCM 加密存 `accounts.matrix_token`，明文只在这个进程里存在。
 *
 * ## 取不到就退访客，绝不因此丢消息
 *
 * 任何一步失败（homeserver 抖动、没配 admin token、解密失败）都退回 `@guest` ——
 * 宁可大厅里显示「长亭访客 + 昵称」，也不能让这条消息发不出去。
 */

import type { Env } from '../types';

export interface Sender {
  /** 用哪个 Bearer token 发 */
  token: string;
  /** 是否拼 `[ID:][URL:]` 协议头（共用账号必须拼） */
  withHeaders: boolean;
  /** 自己的 Matrix ID；用访客号时为 null（撤回时要靠它选 token） */
  userId: string | null;
}

interface AccRow {
  role: string | null;
  matrix_status: string | null;
  matrix_user_id: string | null;
  matrix_token: string | null;
}

const B64 = {
  enc: (b: ArrayBuffer | Uint8Array) =>
    btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, ''),
  dec: (s: string) => {
    const t = s.replace(/-/g, '+').replace(/_/g, '/');
    const pad = t + '='.repeat((4 - (t.length % 4)) % 4);
    return Uint8Array.from(atob(pad), (c) => c.charCodeAt(0));
  },
};

async function aesKey(env: Env): Promise<CryptoKey | null> {
  const hex = String(env.MATRIX_TOKEN_KEY ?? '').trim();
  if (hex.length !== 64) return null;
  const raw = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) raw[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** `v1.<iv>.<密文>` */
export async function encryptToken(env: Env, plain: string): Promise<string | null> {
  const key = await aesKey(env);
  if (!key) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  return `v1.${B64.enc(iv)}.${B64.enc(ct)}`;
}

export async function decryptToken(env: Env, stored: string): Promise<string | null> {
  const key = await aesKey(env);
  if (!key) return null;
  const parts = stored.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  try {
    const iv = B64.dec(parts[1]!);
    const ct = B64.dec(parts[2]!);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

/** 共用访客号：优先 `MATRIX_GUEST_TOKEN`，没配就沿用 `MATRIX_TOKEN`（切换期的兼容） */
export function guestToken(env: Env): string {
  return String(env.MATRIX_GUEST_TOKEN ?? '').trim() || String(env.MATRIX_TOKEN ?? '').trim();
}

/**
 * 给某个用户签一个设备令牌（走 admin 接口，不碰密码）。
 *
 * 走 `SYNAPSE_HS`（回环），不走 `ACCOUNT_MATRIX_HS`（公网域名）——
 * worker 访问自己的公网域名会 `Network connection lost`（NAT 回环）。
 */
async function mintToken(env: Env, userId: string): Promise<string | null> {
  const hs = String(env.SYNAPSE_HS ?? '').trim().replace(/\/+$/, '');
  const admin = String(env.SYNAPSE_ADMIN_TOKEN ?? '').trim();
  if (!hs || !admin) return null;
  try {
    const res = await fetch(`${hs}/_synapse/admin/v1/users/${encodeURIComponent(userId)}/login`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
      body: JSON.stringify({ initial_device_display_name: 'qingwu-bridge' }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.warn(`[sender] 签 token 失败 ${res.status}（${userId}）`);
      return null;
    }
    const data = (await res.json().catch(() => ({}))) as { access_token?: string };
    return data.access_token || null;
  } catch (err) {
    console.warn('[sender] 签 token 异常：', err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * 确保这个人已经在大厅里 —— 用户第一次发言时自动补这一步。
 *
 * 房间是邀请制：光有 token 不够，`/send` 会 403
 * （`User @xxx:matrix.qingwu.ink not in room`）。
 * 我们自己就是房间管理员（PL 100），所以：**用管理员身份发邀请 → 用户自己 join**。
 * 任何一步失败都不抛错，调用方退回共用访客号，不让消息丢掉。
 */
async function ensureJoined(env: Env, userToken: string, userId: string): Promise<boolean> {
  const hs = String(env.SYNAPSE_HS ?? '').trim().replace(/\/+$/, '');
  const room = String(env.MATRIX_ROOM ?? '').trim();
  if (!hs || !room) return false;
  const enc = encodeURIComponent;

  try {
    const res = await fetch(`${hs}/_matrix/client/v3/rooms/${enc(room)}/state/m.room.member/${enc(userId)}`, {
      headers: { authorization: `Bearer ${userToken}` },
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const body = (await res.json().catch(() => ({}))) as { membership?: string };
      if (body.membership === 'join') return true;
    }

    // 还不是成员：先用房间管理员把他邀进来（bot 的 PL 不够，用站长的号）
    const inviter = String(env.MATRIX_INVITE_TOKEN ?? '').trim() || String(env.SYNAPSE_ADMIN_TOKEN ?? '').trim();
    if (!inviter) return false;
    const inv = await fetch(`${hs}/_matrix/client/v3/rooms/${enc(room)}/invite`, {
      method: 'POST',
      headers: { authorization: `Bearer ${inviter}`, 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: userId }),
      signal: AbortSignal.timeout(5000),
    });
    if (!inv.ok && inv.status !== 403) {
      // 403 常常是「已经是成员 / 被邀请过」，继续往下试 join
      console.warn(`[sender] 邀请失败 ${inv.status}（${userId}）`);
    }

    const join = await fetch(`${hs}/_matrix/client/v3/rooms/${enc(room)}/join`, {
      method: 'POST',
      headers: { authorization: `Bearer ${userToken}`, 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(8000),
    });
    if (join.ok) return true;
    console.warn(`[sender] 加入大厅失败 ${join.status}（${userId}）`);
    return false;
  } catch (err) {
    console.warn('[sender] 入厅检查异常：', err instanceof Error ? err.message : err);
    return false;
  }
}

/** 已经确认在厅里的人（进程内缓存）：who 每 30 秒刷一次，不该每次都打一次 state 接口 */
const joined = new Set<string>();

/**
 * 「登录 / 进长亭就自动入厅」。
 *
 * 房间是邀请制，我们自己又是房间管理员，所以完全可以替用户把这一步走掉：
 * 拿他的 token → 不是成员就用管理员发邀请 → 他自己 join。
 *
 * 只在**已经建好号**（`matrix_status='active'`）时有效；没建号的等建号那次调用。
 * 全部 best-effort：失败只记日志，不发愁 —— 真正发言时 `senderFor()` 还会再试一次。
 */
export async function ensureHallMembership(env: Env, accountId: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT role, matrix_status, matrix_user_id, matrix_token FROM accounts WHERE id = ?`,
  )
    .bind(accountId)
    .first<AccRow>()
    .catch(() => null);
  if (!row || !row.matrix_user_id || row.matrix_status !== 'active') return false;

  const key = `${env.SYNAPSE_HS ?? ''}|${row.matrix_user_id}`;
  if (joined.has(key)) return true;

  const token = await tokenOf(env, accountId, row);
  if (!token) return false;
  const ok = await ensureJoined(env, token, row.matrix_user_id);
  if (ok) joined.add(key);
  return ok;
}

/** 某账号的 token：本地有就用本地的，没有就签一个并加密存下来 */
async function tokenOf(env: Env, accountId: number, row: AccRow): Promise<string | null> {
  if (row.matrix_token) {
    const t = await decryptToken(env, row.matrix_token);
    if (t) return t;
  }
  const userId = row.matrix_user_id;
  if (!userId) return null;
  const fresh = await mintToken(env, userId);
  if (!fresh) return null;
  const enc = await encryptToken(env, fresh);
  if (enc) {
    await env.DB.prepare('UPDATE accounts SET matrix_token = ? WHERE id = ?')
      .bind(enc, accountId)
      .run()
      .catch(() => {});
  }
  return fresh;
}

/**
 * 某账号自己的 Matrix 设备令牌（没有就现签一个并加密存下来）。
 *
 * 只给「已建好自己 Matrix 号」的登录用户 —— 访客与未开通账号返回 null，
 * 调用方别拿它去设 presence（共用号是另一条路径）。
 */
export async function matrixTokenFor(env: Env, accountId: number): Promise<string | null> {
  if (!accountId) return null;
  const row = await env.DB.prepare(
    `SELECT role, matrix_status, matrix_user_id, matrix_token FROM accounts WHERE id = ?`,
  )
    .bind(accountId)
    .first<AccRow>()
    .catch(() => null);
  if (!row || row.role === 'chat_guest') return null;
  if (row.matrix_status !== 'active' || !row.matrix_user_id) return null;
  return tokenOf(env, accountId, row);
}

/**
 * 长亭新数据层（2027-01-02）用：博客会话换 Matrix token 时拿某账号的 token。
 *
 * 和 matrixTokenFor 的差别只有一个：**访客也算**。
 * 旧桥接里访客一律走共用 @guest；现在每个访客有自己的 @guest_<id> 号，
 * 会话接口按账号签发，才能收发、撤回都对得上本人。
 */
export async function chatTokenFor(
  env: Env,
  accountId: number,
): Promise<{ userId: string; token: string } | null> {
  if (!accountId) return null;
  const row = await env.DB.prepare(
    `SELECT role, matrix_status, matrix_user_id, matrix_token FROM accounts WHERE id = ?`,
  )
    .bind(accountId)
    .first<AccRow>()
    .catch(() => null);
  if (!row || row.matrix_status !== 'active' || !row.matrix_user_id) return null;
  const token = await tokenOf(env, accountId, row);
  if (!token) return null;
  return { userId: row.matrix_user_id, token };
}

/** 这条消息该用谁的身份发 */
export async function senderFor(env: Env, accountId: number): Promise<Sender> {
  const fallback: Sender = { token: guestToken(env), withHeaders: true, userId: null };
  if (!accountId) return fallback;

  const row = await env.DB.prepare(
    `SELECT role, matrix_status, matrix_user_id, matrix_token FROM accounts WHERE id = ?`,
  )
    .bind(accountId)
    .first<AccRow>()
    .catch(() => null);

  if (!row) return fallback;
  // 访客永远走共用号
  if (row.role === 'chat_guest') return fallback;
  if (row.matrix_status !== 'active' || !row.matrix_user_id) return fallback;

  const token = await tokenOf(env, accountId, row);
  if (!token) return fallback;

  // 第一次发言时把人拉进大厅；进不去就退回共用号，别让这条消息卡死在 403 上
  if (!(await ensureJoined(env, token, row.matrix_user_id))) return fallback;

  return { token, withHeaders: false, userId: row.matrix_user_id };
}

/**
 * 撤回时用哪个 token —— 必须是**当初发那条消息的账号**。
 * 用别人的 token 去 redact 会 403（Synapse 只允许撤自己的事件）。
 */
export async function tokenForSender(env: Env, matrixSender: string | null | undefined): Promise<string> {
  const uid = String(matrixSender ?? '').trim();
  if (!uid) return guestToken(env);

  const row = await env.DB.prepare(
    `SELECT id, role, matrix_status, matrix_user_id, matrix_token FROM accounts WHERE matrix_user_id = ?`,
  )
    .bind(uid)
    .first<AccRow & { id: number }>()
    .catch(() => null);
  if (!row) return guestToken(env);

  const token = await tokenOf(env, row.id, row);
  return token || guestToken(env);
}
