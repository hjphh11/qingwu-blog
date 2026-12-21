/**
 * 茶室互联 · 入站（matrix.rainzt.cn 的「大厅」 → 清吾长亭）
 *
 * 方案 §46.5 第 3 步。出站见 `bridge.ts`，这里只管把**别人的新消息**拉回来。
 *
 * ## 三条硬约束（对方提的，也是我们自己的要求）
 *
 * 1. **旧历史不回灌**：第一次 sync 只记游标（`next_batch`），一条都不入库。
 *    否则一接上就往长亭里倒几百条大厅旧话，看着像清吾被灌了。
 * 2. **去重靠 `matrix_event_id`**（0026 建了唯一索引）：/sync 的游标抖动、
 *    重试、多实例抢跑都可能让同一个事件来两次，插入冲突就当已处理。
 * 3. **自己的回声要丢掉**：我们 PUT 出去的事件 Synapse 也会 /sync 回来，
 *    那些在本地本来就是 `origin='local'` 的消息，再插一条 remote 就重复了。
 *    判据是 `unsigned.transaction_id` 的 `qingwu-` 前缀（出站 txn 的命名规则）。
 *
 * ## 另一半：社交信息
 *
 * - **头像与昵称**：多数站的 body 不带 `[ID:];[URL:]` 协议头，只能靠 Matrix 成员资料补。
 *   按 sender 缓存 24h（`chat_remote_profiles`），头像走本 worker 的 `/chat/avatar/:sender`
 *   代理 —— 对方启用了 MSC3916 的认证媒体，`<img>` 带不了 Authorization 头。
 * - **已读**：我们出站的每条都存了 `matrix_event_id`；/sync 的 ephemeral 里有 `m.receipt`，
 *   把直接指到这条消息的 `m.read` 人数写进 `chat_messages.remote_reads`（只增不减）。
 * - **人数**：`joined_members` 的数量存进 `chat_sync.remote_members`，侧栏显示「大厅 N 人」。
 */
import type { Env } from '../types';
import { bridgeOf, pathSeg, type BridgeCfg } from './bridge';
import { bridgePaused } from './pause';
import { guestToken, matrixTokenFor } from './sender';

/** 投递一次最多入库多少条 —— 大厅很热闹，一轮灌太多会顶到 D1 的写上限 */
const MAX_INSERT = 30;

/** 抢锁时长：防止 cron 与手动触发撞在一起，同一批事件插两次 */
const LOCK_MS = 45_000;

/** 资料缓存多久过期（对方改昵称/头像后，一天内会跟上） */
const PROFILE_TTL = 24 * 60 * 60 * 1000;

/**
 * 「站内有人」的判定窗口。
 *
 * 必须和 `messages.ts` 的 `ONLINE_WINDOW`（5 分钟）一致 —— 侧栏「此刻在长亭 N 人」
 * 就是按它算的。这里如果用更短的窗口，就会出现「侧栏说有人、大厅里我们却显示离线」
 * 这种自相矛盾的画面。
 */
const LOCAL_ONLINE_WINDOW = 5 * 60 * 1000;

/**
 * 「有人真的在看」的窗口 —— 给已读回执用，比在线判定短。
 *
 * 为什么不用同一个 5 分钟：已读的语义是「有人看到了这条」，说久了就是撒谎。
 * 心跳有 20 秒节流，2 分钟足够容忍一次后台标签页的延迟；
 * 而 presence 用 5 分钟是为了侧栏人数不跳，两者目的不同。
 */
const READ_RECEIPT_WINDOW = 2 * 60 * 1000;

/**
 * 站内此刻有没有人。
 *
 * 和侧栏同源（`chat_presence`），不是看「有没有人在轮询」——
 * 后者会把访客也算上，而且 cron 那条路径根本没人轮询。
 *
 * 查不出来时按「有人」处理：宁可让转发账号显示在线，也别把一个正热闹的屋子标成离线。
 */
export async function hasLocalVisitors(
  env: Env,
  now: number,
  windowMs = LOCAL_ONLINE_WINDOW,
): Promise<boolean> {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM chat_presence WHERE last_seen > ?`)
    .bind(now - windowMs)
    .first<{ n: number }>()
    .catch(() => null);
  return r ? Number(r.n) > 0 : true;
}

/**
 * 站内此刻有没有**访客**（`role='chat_guest'`）在线。
 *
 * 共用号 `@guest` 的 presence 只跟这个走：登录用户在线不该让它看起来像
 * 「长亭访客在线」。查不出来按「没有」处理 —— 宁可少亮一个共用号，
 * 也不要让一个并不在场的人看起来在线。
 */
export async function hasLocalGuests(
  env: Env,
  now: number,
  windowMs = LOCAL_ONLINE_WINDOW,
): Promise<boolean> {
  const r = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM chat_presence p JOIN accounts a ON a.id = p.account_id
      WHERE p.last_seen > ? AND a.role = 'chat_guest'`,
  )
    .bind(now - windowMs)
    .first<{ n: number }>()
    .catch(() => null);
  return r ? Number(r.n) > 0 : false;
}

type SyncEvent = {
  type?: string;
  event_id?: string;
  sender?: string;
  origin_server_ts?: number;
  unsigned?: { transaction_id?: string };
  content?: Record<string, unknown>;
};

/**
 * /sync 的过滤：只要目标房间，但**要 presence**。
 *
 * 2026-12-21 起把 `presence: { not_types: ['*'] }` 换成 `types: ['m.presence']`：
 * 大厅里其它站的在线状态只从这条流里来，过滤掉就再也拿不到
 * （`/_matrix/client/v3/presence/...` 只能一个个查，一百多人每分钟查不动）。
 */
function filterOf(room: string): string {
  return JSON.stringify({
    room: { rooms: [room], timeline: { limit: 50 }, ephemeral: { limit: 50 } },
    presence: { types: ['m.presence'], limit: 200 },
    account_data: { not_types: ['*'] },
  });
}

/** 全量 presence 快照的过滤：不要房间消息/状态，只取当前在线状态 */
function presenceSnapshotFilterOf(room: string): string {
  return JSON.stringify({
    room: {
      rooms: [room],
      timeline: { not_types: ['*'] },
      state: { not_types: ['*'] },
      ephemeral: { not_types: ['*'] },
      account_data: { not_types: ['*'] },
    },
    presence: { types: ['m.presence'], limit: 200 },
    account_data: { not_types: ['*'] },
  });
}

type PresenceState = 'online' | 'unavailable' | 'offline';

type PresenceEvent = {
  type?: string;
  sender?: string;
  content?: {
    presence?: string;
    currently_active?: boolean;
    last_active_ago?: number;
    displayname?: string;
  };
};

type PresenceWrite = {
  mxid: string;
  presence: PresenceState;
  active: number;
  activeAt: number;
  nick: string;
};

/**
 * 把 `/sync` 的 presence 事件整理成要落库的行（纯函数，好单测）。
 *
 * - 同一批里同一个人出现多次只留最后一条（事件顺序按流来的，后者更新）；
 * - 只收大厅成员（`joined` 有值时过滤掉其它房间的人 —— `/sync` 的 presence
 *   是「所有共同房间」的用户合集，管理员房间的人不该跑到长亭的在线名单里）；
 * - 同步账号 `@qingwu-bot` 跳过：它只负责后台拉消息，不该在名单里闪。
 */
export function normalizePresenceEvents(
  events: PresenceEvent[],
  now: number,
  joined?: Map<string, { name: string }>,
): PresenceWrite[] {
  const byMxid = new Map<string, PresenceWrite>();
  for (const ev of events) {
    if (ev.type && ev.type !== 'm.presence') continue;
    const mxid = typeof ev.sender === 'string' ? ev.sender.trim() : '';
    if (!mxid.startsWith('@')) continue;
    if (mxid.slice(1).split(':')[0] === 'qingwu-bot') continue;
    if (joined && joined.size > 0 && !joined.has(mxid)) continue;

    const c = ev.content ?? {};
    const rawState = c.presence;
    const presence: PresenceState =
      rawState === 'online' || rawState === 'unavailable' || rawState === 'offline'
        ? rawState
        : 'offline';
    const active = c.currently_active === true ? 1 : 0;
    let activeAt = 0;
    if (active) activeAt = now;
    else if (typeof c.last_active_ago === 'number' && Number.isFinite(c.last_active_ago)) {
      activeAt = now - Math.max(0, c.last_active_ago);
    }
    const joinedName = joined?.get(mxid)?.name ?? '';
    const nick =
      (typeof c.displayname === 'string' && c.displayname.trim()) || joinedName || '';
    byMxid.set(mxid, { mxid, presence, active, activeAt, nick });
  }
  return [...byMxid.values()];
}

/**
 * 懒建表：线上发布脚本不跑迁移（要手工 apply），这里在第一次用到时补建一次。
 * 与 `migrations/0048_chat_remote_presence.sql` 同一份 schema（IF NOT EXISTS，幂等）；
 * 失败会清掉缓存的 Promise，下一轮再试。
 */
let presenceSchema: Promise<void> | null = null;
export function ensureRemotePresenceSchema(env: Env): Promise<void> {
  if (!presenceSchema) {
    presenceSchema = (async () => {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS chat_remote_presence (
           mxid       TEXT PRIMARY KEY,
           presence   TEXT NOT NULL DEFAULT 'offline',
           active     INTEGER NOT NULL DEFAULT 0,
           active_at  INTEGER NOT NULL DEFAULT 0,
           nick       TEXT,
           updated_at INTEGER NOT NULL
         )`,
      ).run();
      await env.DB.prepare(
        `CREATE INDEX IF NOT EXISTS idx_chat_remote_presence_state
           ON chat_remote_presence(presence, active DESC, active_at DESC)`,
      ).run();
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS chat_remote_presence_meta (
           id        INTEGER PRIMARY KEY CHECK (id = 1),
           synced_at INTEGER NOT NULL DEFAULT 0
         )`,
      ).run();
    })().catch((err) => {
      presenceSchema = null;
      throw err;
    });
  }
  return presenceSchema;
}

/** 批量写 presence（D1 batch）；表还没建时由调用方兜住 */
async function writePresenceRows(env: Env, rows: PresenceWrite[], now: number): Promise<number> {
  if (!rows.length) return 0;
  const stmts = rows.slice(0, 400).map((r) =>
    env.DB.prepare(
      `INSERT INTO chat_remote_presence (mxid, presence, active, active_at, nick, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(mxid) DO UPDATE SET
         presence = excluded.presence,
         active = excluded.active,
         active_at = excluded.active_at,
         nick = COALESCE(NULLIF(excluded.nick, ''), chat_remote_presence.nick),
         updated_at = excluded.updated_at`,
    ).bind(r.mxid, r.presence, r.active, r.activeAt, r.nick || null, now),
  );
  await env.DB.batch(stmts);
  return stmts.length;
}

/** 增量同步里顺手写 presence：0048 迁移没跑时只告警，不影响消息入站 */
let presenceWarnAt = 0;
async function applyPresenceEvents(
  env: Env,
  events: PresenceEvent[],
  now: number,
  joined?: Map<string, { name: string }>,
): Promise<number> {
  const rows = normalizePresenceEvents(events, now, joined);
  if (!rows.length) return 0;
  try {
    await ensureRemotePresenceSchema(env);
    return await writePresenceRows(env, rows, now);
  } catch (err) {
    // poll 2.5 秒一次，迁移没跑时别把日志刷爆（10 分钟最多一条）
    if (now - presenceWarnAt > 10 * 60 * 1000) {
      presenceWarnAt = now;
      console.warn(
        '[bridge] 写入大厅在线状态失败（0048 迁移跑了吗？）:',
        err instanceof Error ? err.message : err,
      );
    }
    return 0;
  }
}

/** `[ID:qingwu-u12];[URL:https://…]` 这种协议头，返回两段 */
export function parseHead(line: string): { id: string; avatar: string } {
  const id = /\[ID:([^\]]*)\]/.exec(line)?.[1] ?? '';
  const avatar = /\[URL:([^\]]*)\]/.exec(line)?.[1] ?? '';
  return { id: id.trim(), avatar: avatar.trim() };
}

export type RemoteParsed = {
  body: string;
  nick: string;
  avatar: string;
  sender: string;
  site: string;
  /** 完整 Matrix 用户 ID —— 补资料、代理头像都要它（`sender` 可能是对方的站内身份键） */
  mxid: string;
  eventId: string;
  ts: number;
  /** text | image | video | audio | file */
  kind: 'text' | 'image' | 'video' | 'audio' | 'file';
  /** 媒体的 `mxc://…`（text 为空） */
  mxc?: string;
  mime?: string;
  w?: number | null;
  h?: number | null;
  size?: number | null;
  /** 视频/语音秒数（Matrix 的 `info.duration` 是毫秒，这里已换算成秒） */
  duration?: number | null;
  /** 文件名（`m.file` 才有意义） */
  filename?: string;
  /**
   * 这条消息回复（引用）了哪条 Matrix 事件。
   *
   * 入站一直没接这个：大厅里别人「引用回复」时，我们这边只剩一句孤零零的正文，
   * 读起来像凭空插话。落库时按 event_id 换成我们的 `chat_messages.id` 存进
   * `reply_to_id`，前端那套引用块（本站消息一直在用）就自动生效了。
   */
  replyEventId?: string;
};

/**
 * 把一个 Matrix 事件解析成我们要存的样子（纯函数，好单测）。
 *
 * 优先读结构化的 `org.tea-room.bridge`（rainzt 用这个）；读不到就退回 body：
 * 首行是协议头就剥掉，那时头像也只能从首行拿 —— 结构化里没有头像字段。
 * 两样都没有时，头像/昵称由 `resolveProfile()` 去 Matrix 成员资料里补。
 */
/**
 * Element 那一类客户端发「富回复」时，会把被引用的原文塞进 body 开头：
 *
 *   > <@qiumonster:chat.gbk.in> 嗯嗯，不做点歌台也可以正常播放的
 *   你的那个项目倒是可以和mineradio结合。
 *
 * 那是引用不是正文，原样收下来我们这边会多出一段「> <@…>」的怪东西。
 * 引用关系本来就在 `m.relates_to` 里，所以这段整块剥掉（全剥完没正文时保留原样）。
 */
function stripReplyPrefix(raw: string): string {
  const ls = raw.split('\n');
  if (!/^>\s*<@[^>]+>/.test(ls[0] ?? '')) return raw;
  let i = 0;
  while (i < ls.length && /^>/.test(ls[i]!)) i += 1;
  if (i < ls.length && !ls[i]!.trim()) i += 1;
  const rest = ls.slice(i).join('\n').trim();
  return rest || raw.trim();
}

export function parseRemoteEvent(ev: SyncEvent): RemoteParsed | null {
  if (!ev.event_id || !ev.sender) return null;

  /**
   * 除了 `m.room.message`，还要收 **`m.sticker`**。
   *
   * Matrix 把贴纸单独定义成一个事件类型（不是 `m.room.message` + msgtype），
   * 听雨那边的表情包走的就是它 —— 只在 `m.room.message` 上做判断的话，
   * 大厅里所有表情在长亭里都会凭空消失（站长报的就是这个）。
   * 结构上它和 `m.image` 一样：`body` + `url` + `info`。
   */
  const isSticker = ev.type === 'm.sticker';
  if (ev.type !== 'm.room.message' && !isSticker) return null;

  const c = (ev.content ?? {}) as Record<string, unknown>;

  /**
   * 认四种媒体 + 文字。
   *
   * 2026-12-01 补齐：原来只认 image / text，别人在大厅发的视频、语音、文件
   * 到我们这边直接消失（不是显示成附件，是**整条不见**）。
   */
  const mt = typeof c.msgtype === 'string' ? c.msgtype : '';
  const kind: RemoteParsed['kind'] | null =
    isSticker || mt === 'm.image'
      ? 'image'
      : mt === 'm.video'
        ? 'video'
        : mt === 'm.audio'
          ? 'audio'
          : mt === 'm.file'
            ? 'file'
            : mt === 'm.text'
              ? 'text'
              : null;
  if (!kind) return null;

  const isImage = kind === 'image';
  const isMedia = kind !== 'text';

  const bf = (c['org.tea-room.bridge'] ?? {}) as {
    actor?: { id?: string; nick?: string };
    site?: string;
    text?: string;
  };

  const rawBody = stripReplyPrefix(typeof c.body === 'string' ? c.body : '');
  const lines = rawBody.split('\n');
  const head = lines.length > 1 ? parseHead(lines[0]!) : { id: '', avatar: '' };
  // 首行是协议头就剥掉；不是就当正文的一部分
  const looksLikeHead =
    lines.length > 1 && (/\[ID:[^\]]*\]/.test(lines[0]!) || /\[URL:[^\]]*\]/.test(lines[0]!));
  const bodyFromRaw = looksLikeHead ? lines.slice(1).join('\n') : rawBody;

  let body = (typeof bf.text === 'string' && bf.text.trim() ? bf.text : bodyFromRaw).trim();
  // 媒体的 body 是文件名/说明，可能整条为空 —— 不能因此丢掉一条附件
  if (!body && isMedia) {
    body = kind === 'image' ? '图片' : kind === 'video' ? '视频' : kind === 'audio' ? '语音' : '文件';
  }
  if (!body) return null;
  // 对方的表情 token（`:[miku_漂浮]:`）或裸文件名挂在图下面只会是一行乱码 —— 不显示
  if (isImage && (/^:\[?[^\]\s]{1,40}\]?:$/.test(body) || /\.(webp|png|jpe?g|gif)$/i.test(body))) {
    body = '';
  }
  // 贴纸的 body 是贴纸名（「听雨茶室表情」这类），对读者没意义 —— 纯图更好看
  if (isSticker) body = '';

  // 媒体只认 `mxc://`：对方若发的是 https 直链，多半是自家 CDN，我们代理不了也没必要伪造
  const mxc = isMedia && typeof c.url === 'string' ? c.url.trim() : '';
  if (isMedia && !/^mxc:\/\//.test(mxc)) return null;
  const info = (c.info ?? {}) as {
    mimetype?: string;
    w?: number;
    h?: number;
    size?: number;
    /** Matrix 规定是**毫秒** */
    duration?: number;
  };

  // 昵称：结构化优先，其次 `@nick:server` 的 localpart（资料补全会再盖一层）
  const nick =
    (typeof bf.actor?.nick === 'string' && bf.actor.nick.trim()) ||
    ev.sender.replace(/^@/, '').split(':')[0] ||
    '远方的茶客';

  // 站点：结构化优先；没有就退到「发信人所在服务器的域名」—— 比空着强
  const site =
    (typeof bf.site === 'string' && bf.site.trim()) ||
    (ev.sender.includes(':') ? `https://${ev.sender.split(':')[1]}` : '');

  /**
   * 回复关系，两种写法都认：
   * · v1.1 起是 `content['m.relates_to']['m.in_reply_to'].event_id`（现在的客户端都用这个）
   * · 更早的是顶层 `content['m.in_reply_to'].event_id`
   */
  const rel = (c['m.relates_to'] ?? {}) as { 'm.in_reply_to'?: { event_id?: string } };
  const legacyRel = (c['m.in_reply_to'] ?? {}) as { event_id?: string };
  const replyEventId =
    (typeof rel['m.in_reply_to']?.event_id === 'string' ? rel['m.in_reply_to']!.event_id!.trim() : '') ||
    (typeof legacyRel.event_id === 'string' ? legacyRel.event_id.trim() : '');

  return {
    // 结构化里的 actor.id 是对方站内的身份键（如 rainzt 的 uuid），比完整 mxid 更有用
    sender: (typeof bf.actor?.id === 'string' && bf.actor.id.trim()) || ev.sender,
    mxid: ev.sender,
    nick,
    avatar: head.avatar,
    site,
    body,
    eventId: ev.event_id,
    ts: Number(ev.origin_server_ts) || Date.now(),
    kind,
    mxc: mxc || undefined,
    mime: typeof info.mimetype === 'string' ? info.mimetype : undefined,
    w: typeof info.w === 'number' ? info.w : null,
    h: typeof info.h === 'number' ? info.h : null,
    size: typeof info.size === 'number' ? info.size : null,
    duration:
      kind === 'video' || kind === 'audio'
        ? Math.round((Number(info.duration) || 0) / 1000) || null
        : null,
    filename:
      kind === 'file'
        ? String((c as { filename?: unknown }).filename ?? c.body ?? '').slice(0, 160) || undefined
        : undefined,
    replyEventId: replyEventId || undefined,
  };
}

/** 自己的出站回声：txn 是我们 `qingwu-<消息id>-<随机>` 的命名 */
function isOwnEcho(ev: SyncEvent): boolean {
  const txn = ev.unsigned?.transaction_id;
  return typeof txn === 'string' && txn.startsWith('qingwu-');
}

/**
 * 处理大厅里的撤回（`m.room.redaction`）。
 *
 * 两种写法都要认：v1–v10 把 `redacts` 放在事件顶层，v11 起挪进了 `content.redacts`。
 * 我们自己撤的那条也会 sync 回来（txn 是 `qingwu-r-…`），跳过 —— 本地状态早就是 recalled 了。
 */
async function applyRedactions(env: Env, events: SyncEvent[]): Promise<number> {
  let n = 0;
  for (const ev of events) {
    if (ev.type !== 'm.room.redaction') continue;
    if (isOwnEcho(ev)) continue;

    const top = (ev as { redacts?: unknown }).redacts;
    const inner = (ev.content as { redacts?: unknown } | undefined)?.redacts;
    const target = typeof top === 'string' ? top : typeof inner === 'string' ? inner : '';
    if (!target) continue;

    const res = await env.DB.prepare(
      `UPDATE chat_messages SET status = 'recalled', updated_at = ?
        WHERE matrix_event_id = ? AND origin = 'remote' AND status IN ('visible', 'pending')`,
    )
      .bind(Date.now(), target)
      .run();
    if (Number(res.meta?.changes ?? 0) > 0) n += 1;
  }
  return n;
}

/**
 * 处理大厅里的表情回应（`m.reaction`）。
 *
 * 结构是 `m.relates_to = { rel_type: 'm.annotation', event_id: 原消息, key: '🔥' }`。
 * 先按 `event_id` 反查本地消息 —— 不是每条都能对上（可能我们没收到那条），对不上就跳过。
 *
 * 不回写 `chat_reactions`：那张表用我们的 account_id 当身份，大厅来的人没有 id，
 * 塞 0 会让「甲点过」变成「乙也点过」。单独一张 `chat_remote_reactions`（0039）。
 */
async function applyReactions(env: Env, events: SyncEvent[]): Promise<number> {
  let n = 0;
  for (const ev of events) {
    if (ev.type !== 'm.reaction') continue;
    const rel = (ev.content as { 'm.relates_to'?: Record<string, unknown> } | undefined)?.[
      'm.relates_to'
    ] as { rel_type?: string; event_id?: string; key?: unknown } | undefined;
    if (!rel || rel.rel_type !== 'm.annotation') continue;

    const target = typeof rel.event_id === 'string' ? rel.event_id : '';
    const key = typeof rel.key === 'string' ? rel.key.trim() : '';
    if (!target || !key || !ev.sender) continue;

    const row = await env.DB.prepare(
      `SELECT id FROM chat_messages WHERE matrix_event_id = ?`,
    )
      .bind(target)
      .first<{ id: number }>();
    if (!row) continue;

    const res = await env.DB.prepare(
      `INSERT OR IGNORE INTO chat_remote_reactions (message_id, sender, emoji, ts) VALUES (?, ?, ?, ?)`,
    )
      .bind(row.id, ev.sender, key.slice(0, 32), Number(ev.origin_server_ts) || Date.now())
      .run();
    if (Number(res.meta?.changes ?? 0) > 0) n += 1;
  }
  return n;
}

/**
 * 头像代理地址（前端 `<img>` 直接用）。
 *
 * ⚠️ 必须带 `/api` 前缀：worker 内部路由是 `/chat/avatar/:sender`，但对外一律走
 * `/api/*`（nginx 剥掉前缀再转给 8787）。少了这两个字母，浏览器会去请求 nginx 的静态
 * 目录，拿回一个 404 —— 表现就是头像全是灰块。
 */
export function avatarUrlOf(sender: string, size = 96): string {
  return `/api/chat/avatar/${encodeURIComponent(sender)}?s=${size}`;
}

/**
 * 拿某个 Matrix 用户的昵称与头像（带缓存）。
 *
 * 先查 `chat_remote_profiles`；没有就查房间成员状态 `m.room.member`。
 * 头像存的是 `mxc://` 原文，真正取图由 `/chat/avatar/:sender` 代理 —— 之所以不直接把
 * mxc 拼成 http，是因为对方开了 MSC3916 的认证媒体，`<img>` 请求带不了 Authorization。
 */
export async function resolveProfile(
  env: Env,
  cfg: BridgeCfg,
  mxid: string,
): Promise<{ nick: string; mxc: string }> {
  const now = Date.now();
  const cached = await env.DB.prepare(
    `SELECT nick, mxc, fetched_at FROM chat_remote_profiles WHERE sender = ?`,
  )
    .bind(mxid)
    .first<{ nick: string | null; mxc: string | null; fetched_at: number }>();
  if (cached && now - cached.fetched_at < PROFILE_TTL) {
    return { nick: cached.nick || '', mxc: cached.mxc || '' };
  }

  try {
    const res = await fetch(
      `${cfg.hs}/_matrix/client/v3/rooms/${pathSeg(cfg.room)}/state/m.room.member/${pathSeg(mxid)}`,
      { headers: { authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(6000) },
    );
    if (res.ok) {
      const d = (await res.json().catch(() => ({}))) as { displayname?: string; avatar_url?: string };
      const nick = typeof d.displayname === 'string' ? d.displayname.trim() : '';
      const mxc = typeof d.avatar_url === 'string' ? d.avatar_url.trim() : '';
      await env.DB.prepare(
        `INSERT INTO chat_remote_profiles (sender, nick, avatar, mxc, fetched_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sender) DO UPDATE SET nick = excluded.nick, avatar = excluded.avatar,
           mxc = excluded.mxc, fetched_at = excluded.fetched_at`,
      )
        .bind(mxid, nick || null, mxc ? avatarUrlOf(mxid) : null, mxc || null, now)
        .run();
      return { nick, mxc };
    }
  } catch (err) {
    console.error('[bridge] 取成员资料失败:', err instanceof Error ? err.message : err);
  }
  return { nick: '', mxc: '' };
}

/**
 * 头像代理：把 `mxc://server/media` 换成真正能显示的图。
 *
 * 先试 MSC3916 的认证媒体端点（新版 Synapse 只认这个），404/400 再退到旧的
 * `/_matrix/media/v3`。两者都要求 token，所以必须由 worker 中转，不能把 URL 直接丢给前端。
 */
export async function getRemoteAvatar(request: Request, env: Env): Promise<Response> {
  const cfg = bridgeOf(env);
  if (!cfg) return new Response(null, { status: 404 });

  const url = new URL(request.url);
  const mxid = decodeURIComponent(url.pathname.replace(/^\/chat\/avatar\//, ''));
  const size = Math.min(Math.max(Number(url.searchParams.get('s') || 96) || 96, 32), 256);
  if (!mxid) return new Response(null, { status: 404 });

  const { mxc } = await resolveProfile(env, cfg, mxid);
  const m = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxc);
  if (!m) return transparent1px();

  const [, server, media] = m;
  const qs = `width=${size}&height=${size}&method=crop`;
  const tries = [
    `${cfg.hs}/_matrix/client/v1/media/thumbnail/${pathSeg(server!)}/${pathSeg(media!)}?${qs}`,
    `${cfg.hs}/_matrix/media/v3/thumbnail/${pathSeg(server!)}/${pathSeg(media!)}?${qs}`,
  ];

  for (const u of tries) {
    try {
      const res = await fetch(u, {
        headers: { authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) continue;
      return new Response(res.body, {
        status: 200,
        headers: {
          'content-type': res.headers.get('content-type') || 'image/jpeg',
          // 浏览器缓存一天；对方换头像时 profile 缓存过期后会拿到新地址（URL 不变但服务端会重新取）
          'cache-control': 'public, max-age=86400',
        },
      });
    } catch {
      /* 试下一个端点 */
    }
  }
  return transparent1px();
}

/** 拿不到头像时回一张透明图，前端不会出现破图图标 */
function transparent1px(): Response {
  const png = Uint8Array.from(
    atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='),
    (c) => c.charCodeAt(0),
  );
  return new Response(png as unknown as BodyInit, {
    status: 200,
    headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' },
  });
}

/**
 * 入站图片的地址：`/api/chat/mxc/<base64url(mxc://…)>`。
 *
 * 为什么不是直接把 mxc 塞进路径（`/api/chat/mxc/mxc%3A%2F%2F…`）：
 * **nginx 默认 `merge_slashes on`**，会把编码后的 `%2F%2F` 还原成 `//` 再合并，
 * 于是 worker 收到的是 `/chat/mxc/mxc:/matrix…` —— 少一个斜杠，正则匹配不上，
 * 表现就是「所有入站图片都变成 1px 透明图」。base64url 里没有 `/`，稳。
 *
 * 和头像同一个道理的另一半：对方开了认证媒体（MSC3916），`<img>` 带不了
 * Authorization，只能由 worker 取回来转手。
 */
export function remoteMediaUrl(mxc: string): string {
  const b64 = btoa(mxc).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `/api/chat/mxc/${b64}`;
}

function unb64url(s: string): string {
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  } catch {
    return '';
  }
}

/**
 * 把 `mxc://` 转成真正的图。
 *
 * 请求主机**永远是 `cfg.hs`**（我们登录的那台），路径里的 server 是媒体所属的
 * 联邦服务器 —— Synapse 会自己去对方那里取（`/_matrix/media/v3/download/<server>/<id>`）。
 * 所以不能要求 `server === hs`：大厅里别人站的图，mxc 就长在对方域名下
 * （实测 lengxiqwq 的是 `mxc://matrix.lengxiqwq.com/…`）。
 */
export async function getRemoteMedia(request: Request, env: Env): Promise<Response> {
  const cfg = bridgeOf(env);
  if (!cfg) return new Response(null, { status: 404 });

  const url = new URL(request.url);
  const token = url.pathname.replace(/^\/chat\/mxc\//, '').replace(/\/+$/, '');

  // 旧格式（直接 URL 编码的 mxc）兼容一下，免得已入库的几条图打不开
  const raw = /^mxc%3A|^mxc:/.test(token) ? decodeURIComponent(token) : unb64url(token);
  const m = /^mxc:\/\/([^/]+)\/(.+)$/.exec(raw);
  if (!m) return transparent1px();

  const [, server, media] = m;
  if (!server || !media || server.length > 255 || media.length > 512) return transparent1px();

  const tries = [
    `${cfg.hs}/_matrix/client/v1/media/download/${pathSeg(server!)}/${pathSeg(media!)}`,
    `${cfg.hs}/_matrix/media/v3/download/${pathSeg(server!)}/${pathSeg(media!)}`,
  ];

  for (const u of tries) {
    try {
      const res = await fetch(u, {
        headers: { authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      return new Response(res.body, {
        status: 200,
        headers: {
          'content-type': res.headers.get('content-type') || 'application/octet-stream',
          // 图片内容不变，缓存久一点；对方删了图也只会命中旧缓存，无伤
          'cache-control': 'public, max-age=604800',
        },
      });
    } catch {
      /* 试下一个端点 */
    }
  }
  return transparent1px();
}

/**
 * 拉一次 /sync 并入库。由 scheduled 每分钟调用。
 *
 * 返回值里 `first` 表示这是接上来的第一轮（只记游标，不入库）。
 */
/**
 * 上一次「在线催拉」的时间（模块级，单实例够了）。
 *
 * worker 只有一个进程在跑，用它做节流最简单；多实例时最多是几台各自拉一次，
 * 也不会出问题（`/sync` 的游标本来就能被多方读取）。
 */
let lastEagerPull = 0;

/**
 * 有人在线时催一次入站。
 *
 * cron 的最小粒度是一分钟，而「别人一发我们就要收」要秒级 —— 让 `/chat/poll`
 * 顺手带一下：页面开着时每 2.5 秒一次 `/sync`，人关了页面就回到 cron 兜底。
 *
 * 节流是必要的：长亭可能同时开着好几个页面，每个都 2.5 秒 poll 一次，
 * 不节流就是每秒好几次 `/sync`。2.5 秒正好匹配前端轮询间隔。
 */
export async function pullBridgeIfIdle(env: Env, gapMs = 2500): Promise<void> {
  const now = Date.now();
  if (now - lastEagerPull < gapMs) return;
  lastEagerPull = now;
  await pullBridge(env);
}

export async function pullBridge(
  env: Env,
): Promise<{
  added: number;
  skipped: number;
  first: boolean;
  redacted: number;
  reacted: number;
}> {
  const cfg = bridgeOf(env);
  if (!cfg) return { added: 0, skipped: 0, first: false, redacted: 0, reacted: 0 };

  const now = Date.now();
  /** 维护者按了「暂停互联」：入站照常拉、照常推进游标，但**丢弃**事件（不补发） */
  const paused = await bridgePaused(env);

  // 抢锁：先确保有一行，再 CAS 式地拿到锁
  await env.DB.prepare(
    `INSERT INTO chat_sync (id, room_id, since, lock_until, updated_at)
     VALUES (1, ?, NULL, 0, ?)
     ON CONFLICT(id) DO NOTHING`,
  )
    .bind(cfg.room, now)
    .run();

  const lock = await env.DB.prepare(
    `UPDATE chat_sync SET lock_until = ?, updated_at = ? WHERE id = 1 AND lock_until < ?`,
  )
    .bind(now + LOCK_MS, now, now)
    .run();
  if (Number(lock.meta?.changes ?? 0) === 0) return { added: 0, skipped: 0, first: false, redacted: 0, reacted: 0 };

  try {
    const row = await env.DB.prepare(`SELECT since, room_id FROM chat_sync WHERE id = 1`).first<{
      since: string | null;
      room_id: string | null;
    }>();
    // 换了房间就该重新对齐游标，别拿旧房间的 since 去问新房间
    const since = row?.room_id === cfg.room ? row?.since : null;

    // 大厅人数：轻量接口，每分钟一次可接受（只有 user_id 列表）
    const membersInfo = await countMembers(cfg).catch(() => null);
    const members = membersInfo?.count ?? null;

    // 注意：`set_presence` 参数对这台 Synapse **无效**（见文件末尾 setBridgePresence 的注释），
    // 在线状态统一由 cron 在拉完之后单独 PUT，别在这里白试。
    /**
     * `set_presence=offline`：告诉 Synapse 这次 /sync 不要把账号标成 online。
     * 同步账号是 @qingwu-bot，只该在后台拉消息，不该出现在大厅成员列表里亮着。
     * （它不会把已经 online 的账号强制下线，所以 cron 那边还会兜一层 PUT offline。）
     */
    const qs = new URLSearchParams({ timeout: '0', set_presence: 'offline', filter: filterOf(cfg.room) });
    if (since) qs.set('since', since);

    const syncToken = syncTokenOf(env, cfg);
    const res = await fetch(`${cfg.hs}/_matrix/client/v3/sync?${qs.toString()}`, {
      headers: { authorization: `Bearer ${syncToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const t = (await res.text().catch(() => '')).slice(0, 160);
      console.error(`[bridge] /sync ${res.status}: ${t}`);
      return { added: 0, skipped: 0, first: false, redacted: 0, reacted: 0 };
    }

    const data = (await res.json().catch(() => ({}))) as {
      next_batch?: string;
      rooms?: {
        join?: Record<
          string,
          {
            timeline?: { events?: SyncEvent[] };
            ephemeral?: { events?: { type?: string; content?: Record<string, unknown> }[] };
          }
        >;
      };
      presence?: { events?: PresenceEvent[] };
    };

    const nextBatch = data.next_batch;
    const joined = data.rooms?.join?.[cfg.room];
    const events = joined?.timeline?.events ?? [];

    // 已读回执：先处理，跟新增无关（只改 remote_reads）
    await applyReceipts(env, joined?.ephemeral?.events ?? []);

    // 大厅在线状态：放在「首轮只记游标」之前，否则第一次接上时拿不到 presence
    await applyPresenceEvents(env, data.presence?.events ?? [], now, membersInfo?.joined);

    // 第一轮：只记游标，不回灌历史
    if (!since) {
      await env.DB.prepare(
        `UPDATE chat_sync SET room_id = ?, since = ?, lock_until = 0, updated_at = ?,
           remote_members = COALESCE(?, remote_members) WHERE id = 1`,
      )
        .bind(cfg.room, nextBatch ?? null, Date.now(), members)
        .run();
      return { added: 0, skipped: events.length, first: true, redacted: 0, reacted: 0 };
    }

    // 撤回：跟新增分开走 —— 撤回事件本身不是消息，不能被当成「一条空消息」跳过
    const redacted = await applyRedactions(env, events);

    // 表情回应：同样不是消息，单独处理（对不上本地消息的直接跳过）
    const reacted = await applyReactions(env, events);

    let added = 0;
    let skipped = 0;
    let lastEventId = '';

    // 大厅自己的原生用户不该挂「来自 matrix.rainzt.cn」—— 他们本来就是这间屋子的本地人。
    // 只有结构化里明确写了别的站的 site，才算「从别处来」。
    const hsHost = (() => {
      try {
        return new URL(cfg.hs).host;
      } catch {
        return '';
      }
    })();

    // 从旧到新处理；超过 MAX_INSERT 就留到下一轮（游标不前进时会重来）
    // 暂停时整批丢掉：游标在下面照常前进，恢复后不会补进来
    const queue = paused ? [] : events.filter((e) => !isOwnEcho(e)).slice(-MAX_INSERT);

    for (const ev of queue) {
      const p = parseRemoteEvent(ev);
      if (!p) {
        skipped += 1;
        continue;
      }
      if (hsHost && p.site === `https://${hsHost}`) p.site = '';

      // 昵称与头像**分开补**：只缺头像时不能拿 Matrix 成员资料把已有的昵称盖掉。
      // （第一版写成 `!avatar || !nick …` 合在一起，结果协议头里的「朝朝听雨」
      //   被转发账号自己的 displayname 盖成了 `qingwu`。）
      const localpart = p.mxid.replace(/^@/, '').split(':')[0];
      const needNick = !p.nick || p.nick === localpart;
      const needAvatar = !p.avatar;
      if (needNick || needAvatar) {
        const prof = await resolveProfile(env, cfg, p.mxid);
        if (needNick && prof.nick) p.nick = prof.nick;
        if (needAvatar && prof.mxc) p.avatar = avatarUrlOf(p.mxid);
      }

      /**
       * 引用回复：把 Matrix 的 `event_id` 换成本地行号。
       *
       * 被引用的那条一定比这条早出站/入库，所以这一眼基本都能查到；
       * 查不到（引用的是我们没收到的事件，比如对方站内部消息）就留空，
       * 前端退化成一条普通消息，不会出现空引用块。
       */
      let replyToId: number | null = null;
      if (p.replyEventId) {
        const t = await env.DB.prepare(
          `SELECT id FROM chat_messages WHERE matrix_event_id = ? LIMIT 1`,
        )
          .bind(p.replyEventId)
          .first<{ id: number }>();
        if (t?.id) replyToId = t.id;
      }

      // 媒体先落一条 chat_media —— 前端渲染走 `media.url`（我们的 mxc 代理），不存字节
      let mediaId: number | null = null;
      if (p.kind !== 'text' && p.mxc) {
        const m = await env.DB.prepare(
          `INSERT INTO chat_media (kind, mime, bytes, data, width, height, duration, account_id, ts, url, filename)
           VALUES (?, ?, ?, '', ?, ?, ?, 0, ?, ?, ?)`,
        )
          .bind(
            p.kind,
            p.mime || 'application/octet-stream',
            p.size ?? 0,
            p.w ?? null,
            p.h ?? null,
            p.duration ?? null,
            p.ts,
            remoteMediaUrl(p.mxc),
            p.filename ?? null,
          )
          .run();
        mediaId = Number(m.meta?.last_row_id ?? 0) || null;
      }

      // matrix_event_id 有唯一索引：重复插入会抛，用 OR IGNORE 直接当已处理
      const ins = await env.DB.prepare(
        `INSERT OR IGNORE INTO chat_messages
           (account_id, body, kind, status, ts, updated_at, origin,
            remote_sender, remote_nick, remote_avatar, remote_site, matrix_event_id, image_id, reply_to_id)
         VALUES (NULL, ?, ?, 'visible', ?, ?, 'remote', ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          p.body,
          p.kind,
          p.ts,
          Date.now(),
          p.sender,
          p.nick,
          p.avatar,
          p.site,
          p.eventId,
          mediaId,
          replyToId,
        )
        .run();
      if (Number(ins.meta?.changes ?? 0) > 0) added += 1;
      else {
        // 重复事件：刚为它插的那行 media 是孤儿，删掉（否则要等 7 天清理才回收）
        if (mediaId) await env.DB.prepare(`DELETE FROM chat_media WHERE id = ?`).bind(mediaId).run();
        skipped += 1;
      }
      lastEventId = p.eventId;
    }

    /**
     * 回已读回执 —— 但**只在站内真的有人时**。
     *
     * 原来是无条件回的，结果大厅里永远显示「清吾长亭 已读」，哪怕我们这边一个人
     * 都没有（离线也能「读」，很怪，而且会让对方误以为有人在场）。
     * 判定窗口和 presence 用同一个（5 分钟），所以「显示离线」和「不再已读」是同步发生的。
     *
     * ⚠️ 已经发出去的历史回执撤不回来（Matrix 没有删除 receipt 的接口），
     * 这条只影响从今往后。
     */
    if (lastEventId) {
      if (await hasLocalVisitors(env, Date.now(), READ_RECEIPT_WINDOW)) {
        void markRead(cfg, lastEventId, syncToken);
      } else {
        console.log('[bridge] 站内没人，跳过已读回执');
      }
    }

    await env.DB.prepare(
      `UPDATE chat_sync SET room_id = ?, since = ?, lock_until = 0, updated_at = ?,
         remote_members = COALESCE(?, remote_members) WHERE id = 1`,
    )
      .bind(cfg.room, nextBatch ?? since, Date.now(), members)
      .run();

    return { added, skipped, first: false, redacted, reacted };
  } catch (err) {
    console.error('[bridge] 入站失败:', err instanceof Error ? err.message : err);
    return { added: 0, skipped: 0, first: false, redacted: 0, reacted: 0 };
  } finally {
    // 无论成败都放锁，否则要等 LOCK_MS 自然过期
    await env.DB.prepare(`UPDATE chat_sync SET lock_until = 0 WHERE id = 1`).run().catch(() => {});
  }
}

type HallJoined = Map<string, { name: string; avatar: string }>;

/**
 * 房间成员数（大厅有多少人）+ 成员资料表。
 *
 * presence 事件里未必带 displayname（各家 homeserver 不一样），
 * `joined_members` 一次就把 137 个人的 display_name / avatar_url 都给了，
 * 顺手拿来给在线名单补名字（不额外多打接口）。
 */
async function countMembers(
  cfg: BridgeCfg,
): Promise<{ count: number; joined: HallJoined } | null> {
  const res = await fetch(`${cfg.hs}/_matrix/client/v3/rooms/${pathSeg(cfg.room)}/joined_members`, {
    headers: { authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) return null;
  const d = (await res.json().catch(() => ({}))) as {
    joined?: Record<string, { display_name?: unknown; avatar_url?: unknown }>;
  };
  const joined: HallJoined = new Map();
  for (const [mxid, info] of Object.entries(d.joined ?? {})) {
    joined.set(mxid, {
      name: typeof info?.display_name === 'string' ? info.display_name.trim() : '',
      avatar: typeof info?.avatar_url === 'string' ? info.avatar_url.trim() : '',
    });
  }
  const n = joined.size;
  return n > 0 ? { count: n, joined } : null;
}

/** 全量 presence 快照多久补一次：增量流偶尔会漏（worker 重启/事件压缩），定期对齐一次 */
const PRESENCE_SNAPSHOT_TTL = 10 * 60 * 1000;

/**
 * 把 `joined_members` 的名录同步进 `chat_remote_presence`。
 *
 * 在线状态表同时充当「大厅成员花名册」：只有 presence 事件到过的人有行，
 * 没发过 presence 的人（一直离线 / 从没同步过）就没有行 —— 想在左栏列出
 * **全部成员**（在线 / 离开 / 离线）就得先把人补齐成 offline 行。
 * 只写新增和改了昵称的；不动 `presence/active/updated_at`，免得把快照的
 * 「本轮没提到 = 不在线」清理逻辑搅乱。
 */
async function syncRoster(env: Env, joined: HallJoined, now: number): Promise<void> {
  const cur = await env.DB.prepare(`SELECT mxid, nick FROM chat_remote_presence`).all<{
    mxid: string;
    nick: string | null;
  }>();
  const known = new Map((cur.results ?? []).map((r) => [r.mxid, (r.nick ?? '').trim()]));
  const stmts: ReturnType<Env['DB']['prepare']>[] = [];

  for (const [mxid, info] of joined) {
    // 同步账号只在后台拉消息，不该出现在成员名单里
    if (mxid.slice(1).split(':')[0] === 'qingwu-bot') continue;
    const name = (info.name || '').trim();
    if (known.has(mxid)) {
      if (name && known.get(mxid) !== name) {
        stmts.push(env.DB.prepare(`UPDATE chat_remote_presence SET nick = ? WHERE mxid = ?`).bind(name, mxid));
      }
    } else {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO chat_remote_presence (mxid, presence, active, active_at, nick, updated_at)
           VALUES (?, 'offline', 0, 0, ?, ?)
           ON CONFLICT(mxid) DO UPDATE SET
             nick = COALESCE(NULLIF(excluded.nick, ''), chat_remote_presence.nick)`,
        ).bind(mxid, name || null, now),
      );
    }
  }

  // 已经不在大厅的人（退群 / 被踢）从名录里删掉
  for (const mxid of [...known.keys()].filter((m) => !joined.has(m)).slice(0, 200)) {
    stmts.push(env.DB.prepare(`DELETE FROM chat_remote_presence WHERE mxid = ?`).bind(mxid));
  }
  if (stmts.length) await env.DB.batch(stmts);
}

/**
 * 同步大厅成员名录 + 全量 presence 状态（cron 每分钟调用）。
 *
 * ① 每次先按 `joined_members` 补齐成员名录（在线/离开/离线的全量列表靠它）；
 * ② 每 10 分钟做一次无 `since` 的 `/sync` 全量快照：`/sync` 的增量只推
 *    「变化了的人」，worker 重启、库被清、或者某家 homeserver 很久没发更新时，
 *    表里会缺一批人的当前状态。无 `since` 的 `/sync` 会按当前状态回全部共同
 *    房间成员的 `m.presence`，对 137 人的房间只是几十 KB；timeline/state 都不要。
 *
 * 用的是同步账号的 token，所以 `/sync` 可能把它临时标成 online ——
 * cron 里调用方紧接着会 `setBridgePresence('offline')`，顺序别调换。
 */
export async function syncRemotePresence(env: Env, now = Date.now()): Promise<number> {
  const cfg = bridgeOf(env);
  if (!cfg) return 0;

  try {
    await ensureRemotePresenceSchema(env);
  } catch (err) {
    console.warn('[bridge] 大厅在线状态表不可用:', err instanceof Error ? err.message : err);
    return 0;
  }

  // ① 成员名录（每分钟；只写新增/改名/退群，不是每次都把 137 行重写一遍）
  const info = await countMembers(cfg).catch(() => null);
  if (info?.joined) {
    try {
      await syncRoster(env, info.joined, now);
    } catch (err) {
      console.warn('[bridge] 同步大厅成员名录失败:', err instanceof Error ? err.message : err);
    }
  }

  // ② 全量在线状态快照（10 分钟一次）
  let due = false;
  try {
    const meta = await env.DB.prepare(
      `SELECT synced_at FROM chat_remote_presence_meta WHERE id = 1`,
    ).first<{ synced_at: number }>();
    due = !meta || now - Number(meta.synced_at ?? 0) >= PRESENCE_SNAPSHOT_TTL;
  } catch {
    return 0;
  }
  if (!due) return 0;

  const qs = new URLSearchParams({
    timeout: '0',
    set_presence: 'offline',
    filter: presenceSnapshotFilterOf(cfg.room),
  });
  const res = await fetch(`${cfg.hs}/_matrix/client/v3/sync?${qs.toString()}`, {
    headers: { authorization: `Bearer ${syncTokenOf(env, cfg)}` },
    signal: AbortSignal.timeout(10_000),
  }).catch((err) => {
    console.warn('[bridge] 大厅在线快照失败:', err instanceof Error ? err.message : err);
    return null;
  });
  if (!res) return 0;
  if (!res.ok) {
    console.warn(`[bridge] 大厅在线快照 /sync ${res.status}`);
    return 0;
  }

  const data = (await res.json().catch(() => ({}))) as {
    presence?: { events?: PresenceEvent[] };
  };
  // 名录刚在 ① 里拿过；这里再拿一次是在几分钟前，直接用 ① 的结果即可
  const joined = info?.joined;
  const rows = normalizePresenceEvents(data.presence?.events ?? [], now, joined);

  try {
    const n = await writePresenceRows(env, rows, now);
    if (rows.length > 0) {
      // 全量快照没提到的人按「不在线」处理：增量漏掉的离线事件靠这一步兜回来
      // （本轮写到的人 updated_at = now，不会被这条扫到）
      await env.DB.prepare(
        `UPDATE chat_remote_presence
            SET presence = 'offline', active = 0, updated_at = ?
          WHERE updated_at <> ? AND presence <> 'offline'`,
      )
        .bind(now, now)
        .run();
    }
    await env.DB.prepare(
      `INSERT INTO chat_remote_presence_meta (id, synced_at) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET synced_at = excluded.synced_at`,
    )
      .bind(now)
      .run();
    return n;
  } catch (err) {
    console.warn('[bridge] 大厅在线快照写入失败:', err instanceof Error ? err.message : err);
    return 0;
  }
}

/**
 * 把 `m.receipt` 里的 `m.read` 人数写进 remote_reads（只增不减）。
 *
 * 口径说明：这里统计的是**直接指到这条消息**的已读；读了更晚消息的人也读过它，
 * 但 Matrix 的收据只推送「最后读到哪」，要精确统计得自己维护每人读到的事件序号 —— 
 * 那是另一个量级的事。当前口径只会低估、不会虚高。
 */
async function applyReceipts(
  env: Env,
  events: { type?: string; content?: Record<string, unknown> }[],
): Promise<number> {
  let n = 0;
  for (const ev of events) {
    if (ev.type !== 'm.receipt' || !ev.content) continue;
    for (const [eventId, kinds] of Object.entries(ev.content)) {
      const read = (kinds as Record<string, unknown> | undefined)?.['m.read'];
      if (!read || typeof read !== 'object') continue;
      const readers = Object.keys(read as Record<string, unknown>).length;
      if (readers <= 0) continue;
      const res = await env.DB.prepare(
        `UPDATE chat_messages SET remote_reads = MAX(remote_reads, ?)
          WHERE matrix_event_id = ? AND origin = 'local'`,
      )
        .bind(readers, eventId)
        .run();
      if (Number(res.meta?.changes ?? 0) > 0) n += 1;
    }
  }
  return n;
}

/** 给大厅回一个 m.read 收据（失败无所谓，下次还会补） */
async function markRead(cfg: BridgeCfg, eventId: string, token: string): Promise<void> {
  try {
    await fetch(
      `${cfg.hs}/_matrix/client/v3/rooms/${pathSeg(cfg.room)}/receipt/m.read/${pathSeg(eventId)}`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(5000),
      },
    );
  } catch {
    /* 静默 */
  }
}

/* ───────────────────── 在线状态（presence） ───────────────────── */

/**
 * 入站 `/sync` 用的 token。
 *
 * 以前直接用 `MATRIX_TOKEN`（也就是共用访客号 `@guest`），但任何一次 `/sync`
 * 都会把该账号标成 online —— 于是只要长亭里有人，对方站点就永远看到
 * 「长亭访客在线」，登录用户自己的账号反而一直离线。
 * 所以 `/sync` 改走服务账号（`@qingwu-bot`），共用访客号的 presence 单独按
 * 「此刻有没有真访客在线」来设。
 */
function syncTokenOf(env: Env, cfg: BridgeCfg): string {
  return (
    String(env.MATRIX_SYNC_TOKEN ?? '').trim() ||
    String(env.SYNAPSE_ADMIN_TOKEN ?? '').trim() ||
    cfg.token
  );
}

/** token → Matrix 用户 ID（按用途分别缓存：worker 常驻，不必每分钟 whoami） */
const whoamiCache = new Map<string, string>();

async function mxUserIdOf(cfg: BridgeCfg, token: string, slot: string): Promise<string> {
  const cached = whoamiCache.get(slot);
  if (cached) return cached;
  try {
    const res = await fetch(`${cfg.hs}/_matrix/client/v3/account/whoami`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return '';
    const d = (await res.json().catch(() => ({}))) as { user_id?: string };
    const uid = d.user_id ?? '';
    if (uid) whoamiCache.set(slot, uid);
    return uid;
  } catch {
    return '';
  }
}

/**
 * 用某个 token 设某个账号的 presence。
 *
 * client API 只允许设自己的 presence —— 连 Synapse admin token 替别人设
 * 也会 403 `Can only set your own presence state`（2026-12-19 实测），
 * 所以每个登录用户都必须用**他自己的 token**。
 */
async function putPresence(
  cfg: BridgeCfg,
  uid: string,
  token: string,
  presence: 'online' | 'offline',
): Promise<boolean> {
  try {
    const res = await fetch(
      `${cfg.hs}/_matrix/client/v3/presence/${pathSeg(uid)}/status`,
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ presence }),
        signal: AbortSignal.timeout(6000),
      },
    );
    if (!res.ok) console.error(`[bridge] presence ${uid} → ${presence} 失败：${res.status}`);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 设入站同步账号（`@qingwu-bot`）的 presence。
 *
 * **为什么不用 `/sync?set_presence=offline`**（2026-11-26 / 2026-12-19 两处实测）：
 * `/sync` 会把账号标成 online，这个参数会被忽略 —— 停掉 worker 之后
 * `PUT /presence/.../status {"presence":"offline"}` 立刻生效，而一 sync 就变回 online。
 * 所以只能「拉完消息再单独 PUT 一次」。
 */
export async function setBridgePresence(
  env: Env,
  presence: 'online' | 'offline',
): Promise<boolean> {
  const cfg = bridgeOf(env);
  if (!cfg) return false;
  const token = syncTokenOf(env, cfg);
  const uid = await mxUserIdOf(cfg, token, 'sync');
  if (!uid) return false;
  return putPresence(cfg, uid, token, presence);
}

/** 共用访客号 `@guest` 的 presence（必须用访客号自己的 token） */
async function setGuestPresence(
  env: Env,
  cfg: BridgeCfg,
  presence: 'online' | 'offline',
): Promise<boolean> {
  const token = guestToken(env);
  if (!token) return false;
  const uid = await mxUserIdOf(cfg, token, 'guest');
  if (!uid) return false;
  return putPresence(cfg, uid, token, presence);
}

/** 每个账号最近一次 presence 结果：避免重复 PUT，也避免 cron 与轮询同时发请求撞 429 */
type PresState = { want: 'online' | 'offline'; at: number; busy: boolean };
const lastPresence = new Map<string, PresState>();

/**
 * 给某个 key 设 presence。
 *
 * - `busy` 占位保证同一账号同一时刻只有一个 PUT 在飞（Synapse 的 rc_presence 很敏感，
 *   并发两次就是 429，实测踩过）；
 * - 状态没变且不是「在线刷新」时直接跳过，不重复广播；
 * - 在线状态每分钟由 cron 刷一次（`refresh`），防止长时间没有 /sync 被 Synapse 判空闲。
 */
async function applyPresence(
  key: string,
  want: 'online' | 'offline',
  send: () => Promise<boolean>,
  force = false,
): Promise<boolean> {
  const cur = lastPresence.get(key);
  if (cur?.busy) return false;
  if (!force && cur?.want === want) return false;
  lastPresence.set(key, { want, at: cur?.at ?? 0, busy: true });
  const ok = await send();
  if (ok) lastPresence.set(key, { want, at: Date.now(), busy: false });
  else if (cur) lastPresence.set(key, { ...cur, busy: false });
  else lastPresence.delete(key);
  return ok;
}

/**
 * 把长亭里的在线情况同步到 Matrix（cron 每分钟一次，负责上线与掉线两侧）。
 *
 * - 登录用户（`matrix_status='active'`）→ 用**他自己的 token**、以自己的账号亮；
 * - 共用 `@guest` → 只在长亭里真有访客（`role='chat_guest'`）在线时才亮，
 *   登录用户在线不会再把「长亭访客」顶成在线。
 */
export async function syncLocalPresence(
  env: Env,
  now = Date.now(),
): Promise<{ online: number; offline: number }> {
  const cfg = bridgeOf(env);
  if (!cfg) return { online: 0, offline: 0 };
  let online = 0;
  let offline = 0;

  // ① 登录用户自己的 Matrix 账号
  try {
    const rows = await env.DB.prepare(
      `SELECT a.id AS id, a.matrix_user_id AS uid, p.last_seen AS seen
         FROM accounts a LEFT JOIN chat_presence p ON p.account_id = a.id
        WHERE a.matrix_status = 'active' AND a.matrix_user_id IS NOT NULL AND a.matrix_user_id <> ''
          AND a.role <> 'chat_guest'
        LIMIT 100`,
    ).all<{ id: number; uid: string; seen: number | null }>();
    for (const r of rows.results ?? []) {
      const seen = Number(r.seen ?? 0);
      const want: 'online' | 'offline' = seen > now - LOCAL_ONLINE_WINDOW ? 'online' : 'offline';
      const key = `u:${r.id}`;
      const cur = lastPresence.get(key);
      // 从没在长亭露过面、也没设过状态的人不必打扰
      if (!seen && !cur) continue;
      const refresh = cur?.want === want && want === 'online' && now - cur.at > 30_000;
      if (cur?.want === want && !refresh) continue;
      const token = await matrixTokenFor(env, r.id);
      if (!token) continue;
      const ok = await applyPresence(key, want, () => putPresence(cfg, r.uid, token, want), refresh);
      if (ok && want === 'online') online += 1;
      if (ok && want === 'offline') offline += 1;
    }
  } catch (err) {
    console.error('[bridge] 同步用户在线状态失败:', err instanceof Error ? err.message : err);
  }

  // ② 共用访客号
  try {
    const want: 'online' | 'offline' = (await hasLocalGuests(env, now)) ? 'online' : 'offline';
    const cur = lastPresence.get('guest');
    const refresh = cur?.want === want && want === 'online' && now - cur.at > 30_000;
    if (cur?.want !== want || refresh) {
      const ok = await applyPresence('guest', want, () => setGuestPresence(env, cfg, want), refresh);
      if (ok && want === 'online') online += 1;
      if (ok && want === 'offline') offline += 1;
    }
  } catch (err) {
    console.error('[bridge] 同步访客号在线状态失败:', err instanceof Error ? err.message : err);
  }

  return { online, offline };
}

/**
 * 某个登录用户刚在长亭露面（poll）：尽快用他自己的账号设 online，
 * 不用等下一分钟的 cron。节流 60 秒，避免 2.5 秒一轮地 PUT + 刷联邦。
 */
const touchedAt = new Map<number, number>();
const TOUCH_GAP = 60_000;

export async function touchUserPresence(env: Env, accountId: number): Promise<void> {
  const now = Date.now();
  if (now - (touchedAt.get(accountId) ?? 0) < TOUCH_GAP) return;
  touchedAt.set(accountId, now);
  const cfg = bridgeOf(env);
  if (!cfg) return;
  const key = `u:${accountId}`;
  // 已经是 online 就交给 cron 的每分钟刷新，不在这里重复 PUT
  if (lastPresence.get(key)?.want === 'online') return;
  try {
    const row = await env.DB.prepare(
      `SELECT matrix_status, matrix_user_id, role FROM accounts WHERE id = ?`,
    )
      .bind(accountId)
      .first<{ matrix_status: string | null; matrix_user_id: string | null; role: string | null }>();
    if (!row || row.role === 'chat_guest' || row.matrix_status !== 'active' || !row.matrix_user_id) return;
    const uid = row.matrix_user_id;
    const token = await matrixTokenFor(env, accountId);
    if (!token) return;
    await applyPresence(key, 'online', () => putPresence(cfg, uid, token, 'online'));
  } catch (err) {
    console.error('[bridge] 设置用户在线状态失败:', err instanceof Error ? err.message : err);
  }
}
