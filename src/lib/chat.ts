/**
 * 长亭 · 数据层（2027-01-02 起：matrix-js-sdk 直连 Synapse）
 *
 * 旧的实现是「同源 REST + 2.5 秒轮询 + 本地 SQLite 主库」。现在底层换成了
 * Matrix：Synapse 是唯一事实来源，浏览器里用现成的 matrix-js-sdk 直接 /sync、
 * 收发事件；worker 只保留两件杂活：
 *   · POST /api/chat/session —— 博客会话（q_sess / q_chat_guest）换 Matrix access_token
 *   · GET  /api/chat/roster  —— 本站成员名册 + 互联站点（不读 chat_* 表）
 *
 * 对界面保持**同样的导出类型与函数签名**（ChatRoom.tsx 不用改逻辑）：
 *   · 消息 id 仍是数字：用事件时间戳（毫秒）映射，保证可排序、可当游标
 *   · poll(after) 变成读内存缓存里的增量（事件监听累积 dirty），不再打网络
 *   · 审核 / 置顶 / 举报 / 编辑 / 撤回 / 回应 都落到 Matrix 原生能力上
 *   · 媒体走认证媒体接口（MSC3916）取回 blob URL；头像仍走 worker 的公开代理
 *
 * 不启用 E2EE（公共大厅不需要）—— 不初始化 Rust crypto，包也小一截。
 */

import { WORKER_BASE as BASE } from './workerBase';
import { EMOJI_MAP } from './emojis';
import type { MatrixEvent } from 'matrix-js-sdk';

/* ───────────────────────────── 导出类型（与旧数据层保持一致） ───────────────────────────── */

export interface Reaction {
  emoji: string;
  n: number;
  mine: boolean;
  remote?: boolean;
}

export interface Quote {
  id: number;
  name: string;
  excerpt: string;
}

export interface ChatMedia {
  id: number;
  kind: 'image' | 'video' | 'file' | 'audio';
  /** 来自 m.sticker（贴纸事件，没有 msgtype；界面按小尺寸贴纸渲染） */
  sticker?: boolean;
  width: number | null;
  height: number | null;
  duration: number | null;
  url: string | null;
  filename?: string | null;
  bytes?: number | null;
}

/** 旧数据的兜底地址（Matrix 消息的 url 都是 blob URL，不会走到这里） */
export function mediaUrl(id: number): string {
  return `${BASE}/chat/media/${id}`;
}

export function mediaSrc(m: ChatMedia): string {
  return m.url || mediaUrl(m.id);
}

export interface LinkPreview {
  url: string;
  title: string;
  description: string;
  image: string;
  site: string;
}

export interface PollOption {
  id: string;
  text: string;
  votes: number;
  mine: boolean;
}

/** Matrix 投票（MSC3381：m.poll.start / poll.response / poll.end，兼容稳定/不稳定前缀） */
export interface PollInfo {
  question: string;
  options: PollOption[];
  /** 参与人数（一人一份） */
  total: number;
  maxSelections: number;
  ended: boolean;
  myVotes: string[];
  /** 自己发起或站长：可以结束投票 */
  canEnd: boolean;
}

export interface ChatMessage {
  id: number;
  authorId: number;
  name: string;
  avatar: string;
  site: string;
  admin: boolean;
  body: string;
  at: string;
  status: 'visible' | 'pending' | 'recalled' | 'deleted' | 'removed';
  mine: boolean;
  origin: 'local' | 'remote';
  reactions: Reaction[];
  quote: Quote | null;
  mentionedMe: boolean;
  editedAt: string | null;
  media: ChatMedia | null;
  link: LinkPreview | null;
  /** 这条是投票（MSC3381 poll.start）时带投票内容与实时统计 */
  poll?: PollInfo | null;
}

export interface ChatPage {
  messages: ChatMessage[];
  hasMore: boolean;
  nextBefore: number;
  lastRead: number;
  online: number;
  signedIn: boolean;
  pin: PinInfo | null;
  /** 全部置顶（大厅 m.room.pinned_events，多站共用，可能有多条） */
  pins: PinInfo[];
}

export interface PollResult {
  messages: ChatMessage[];
  recalled: number[];
  removed: number[];
  online: number;
  signedIn: boolean;
  typing: string[];
  reads: { id: number; n: number; names: string[] } | null;
  pin: PinInfo | null;
  pins: PinInfo[];
}

export interface PinInfo {
  id: number;
  name: string;
  excerpt: string;
  at: string;
  /** 置顶卡片里展开显示用的完整正文（文本消息；媒体消息是 [图片] 等标记） */
  body?: string;
  avatar?: string;
  site?: string;
}

export type SendResult =
  | { ok: true; message: ChatMessage; screened: boolean }
  | { ok: false; reason: 'login' | 'limited' | 'screened' | 'banned' | 'error'; message: string };

export interface SearchHit {
  id: number;
  authorId: number;
  name: string;
  avatar: string;
  body: string;
  at: string;
  recalled: boolean;
  mine: boolean;
}

export interface ChatMember {
  id: number;
  name: string;
  avatar: string;
  site: string;
  bio?: string;
  mxid?: string;
  admin: boolean;
  online: boolean;
  seen?: number;
  posts?: number;
  firstPost?: number;
  lastPost?: number;
}

export interface ChatGuest {
  role: 'chat_guest';
  id: number;
  name: string;
  avatar: string;
  avatarCustom: false;
  emailHash: string;
  site: string;
}

export type PresenceStatus = 'online' | 'away' | 'offline';

export interface LobbyUser {
  /** 数字 id：本站账号 = accounts.id；远端成员 = mxid 的稳定哈希（idForMxid） */
  id: number;
  mxid: string;
  name: string;
  avatar: string;
  site: string;
  presence: PresenceStatus;
}

export interface WhoRemote {
  members: number;
  online: number;
  people: LobbyUser[];
  all: LobbyUser[];
}

export interface MemberPresence {
  key: string;
  kind: 'local' | 'remote';
  name: string;
  avatar: string;
  site: string;
  admin: boolean;
  status: PresenceStatus;
  member?: ChatMember;
}

export interface WhoResult {
  guest?: ChatGuest | null;
  members: ChatMember[];
  people: ChatMember[];
  blocks: BlockedUser[];
  remote: WhoRemote;
  peers?: ChatPeer[];
}

export interface ChatPeer {
  host: string;
  name?: string;
  n: number;
  home: boolean;
  icon?: string;
  url?: string;
  desc?: string;
  color?: string;
  /** 对方的 homeserver（前端按 mxid 的 server 映射站名用） */
  hs?: string;
}

export interface BlockedUser {
  id: number;
  name: string;
  avatar: string;
  site: string;
  at: number;
}

export type BlockResult =
  | { ok: true; blocked: boolean; blocks: BlockedUser[] }
  | { ok: false; reason: string; message: string };

export interface EditResult {
  ok: boolean;
  message?: string;
  body?: string;
  editedAt?: string;
}

export interface ReportResult {
  ok: boolean;
  already?: boolean;
  message?: string;
}

export interface UploadResultOk {
  ok: true;
  media: ChatMedia;
}
export type UploadResult = UploadResultOk | { ok: false; message: string };

/* ───────────────────────────── 内部：会话与缓存 ───────────────────────────── */

interface RosterAccount {
  id: number;
  username: string;
  name: string;
  avatar: string;
  bio: string;
  site: string;
  admin: boolean;
  mxid: string;
}

interface PendingMedia {
  id: number;
  mxc: string;
  mime: string;
  filename: string;
  kind: ChatMedia['kind'];
  width: number | null;
  height: number | null;
  duration: number | null;
  bytes: number;
  preview: string;
}

interface Session {
  sdk: any;
  client: any;
  room: any;
  baseUrl: string;
  userId: string;
  token: string;
  roomId: string;
  serverHost: string;
  me: { id: number; name: string; avatar: string; admin: boolean; role: string; mxid: string };
  guest: ChatGuest | null;
  ready: boolean;
  accounts: RosterAccount[];
  accountsAt: number;
  peers: ChatPeer[];
  ignored: Set<string>;
  evToId: Map<string, number>;
  idToEv: Map<number, string>;
  evById: Map<number, MatrixEvent>;
  idToMxid: Map<number, string>;
  reactions: Map<string, Map<string, Map<string, string>>>;
  edited: Map<string, { body: string; ts: number }>;
  redacted: Set<string>;
  dirty: Set<number>;
  lastReadId: number;
  sentReadFor: string;
  lastMineEventId: string;
  pin: PinInfo | null;
  /** 已解析的置顶消息列表（与 s.pins 的 event id 顺序一致，无效事件已跳过） */
  pinList: PinInfo[];
  /** 孤立编辑（m.replace 的目标不在时间线里）以独立消息显示的：记下目标事件 id，
      等以后翻到原消息时跳过原消息，避免同一句话出现两次 */
  orphanEdits: Set<string>;
  /** 投票：poll event id → (投票人 mxid → 选了哪些 option id) */
  pollResponses: Map<string, Map<string, string[]>>;
  /** 已结束的投票 poll event id */
  pollsEnded: Set<string>;
  /** 解析过的投票定义（poll event id → 题干/选项），发起的瞬间 ev 还没入库时投票要用 */
  pollDefs: Map<string, ParsedPoll>;
  pins: string[];
  onlineCount: number;
  pendingMedia: Map<number, PendingMedia>;
  nextPendingId: number;
  blobCache: Map<string, string>;
  blobPending: Map<string, Promise<string | null>>;
  quoteCache: Map<string, { name: string; body: string }>;
  eventCache: Map<string, MatrixEvent>;
  /** 已构建好的消息缓存：翻页只构建新出现的事件，不把整条时间线重建一遍 */
  msgCache: Map<number, ChatMessage>;
  /** 取过但 404 的事件 id（友站置顶里可能有已删事件，缓存后别再每次 poll 都打一遍） */
  eventMiss: Set<string>;
  /** 忽略列表上次拉取时间（TTL 内不重复请求） */
  ignoredAt: number;
  lastMineAt: number;
}

let S: Session | null = null;
let bootP: Promise<Session | null> | null = null;
let sessionGen = 0;
let bootReason = '';
/** 最近一次建会话失败的时间（失败后短时间别重试，见 ensureSession） */
let bootFailedAt = 0;

/** 最近一次建会话失败的原因（登录后重试会清掉） */
export function chatSessionReason(): string {
  return bootReason;
}

/** 退出登录 / 切换身份 / 访客换人时调用：停掉旧客户端、清空缓存 */
export function resetChatSession(): void {
  sessionGen += 1;
  const old = S;
  S = null;
  bootP = null;
  bootReason = '';
  bootFailedAt = 0;
  if (old) {
    try {
      old.client.stopClient();
    } catch {
      /* 已经停了 */
    }
    for (const u of old.blobCache.values()) {
      try {
        URL.revokeObjectURL(u);
      } catch {
        /* 忽略 */
      }
    }
  }
}

interface SessionBoot {
  ok: boolean;
  baseUrl: string;
  userId: string;
  accessToken: string;
  roomId: string;
  guest?: ChatGuest | null;
  me: {
    id: number;
    name: string;
    avatar: string;
    admin: boolean;
    role: string;
    mxid: string;
  };
  message?: string;
}

async function waitSynced(s: Session): Promise<void> {
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(to);
      resolve();
    };
    const onSync = (state: string) => {
      if (state === 'PREPARED' || state === 'SYNCING') {
        if (s.client.getRoom(s.roomId)) finish();
        else window.setTimeout(finish, 1200);
      } else if (state === 'ERROR') {
        finish();
      }
    };
    s.client.on('sync', onSync);
    const to = window.setTimeout(finish, 15000);
  });
}

async function bootSession(): Promise<Session | null> {
  if (typeof window === 'undefined') return null;
  // SDK 的包（约 1MB）和解会话请求并行拉，别串着等
  const sdkP: Promise<any> = import('matrix-js-sdk').catch(() => null);
  let res: Response;
  const win = window as unknown as { __qwChatSessionP?: Promise<Response | null> };
  const pre = win.__qwChatSessionP;
  win.__qwChatSessionP = undefined;
  try {
    // 页面内联脚本可能已经把这个请求发出去了（见 chat/index.astro）；只消费一次。
    // 预取那个 fetch 不走 AbortSignal，这里给它兜一个 16 秒上限，免得请求挂住时
    // 首屏一直停在「正在推开长亭的门…」
    const r = pre
      ? await Promise.race<Response | null>([
          pre,
          new Promise<null>((resolve) => {
            window.setTimeout(() => resolve(null), 16000);
          }),
        ])
      : await fetch(`${BASE}/chat/session`, {
          method: 'POST',
          credentials: 'include',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(15000),
        });
    if (!r) {
      bootReason = '网络好像不太顺，稍后再试一次';
      return null;
    }
    res = r;
  } catch {
    bootReason = '网络好像不太顺，稍后再试一次';
    return null;
  }
  let data: SessionBoot | null = null;
  try {
    data = (await res.json()) as SessionBoot;
  } catch {
    data = null;
  }
  if (!res.ok || !data || !data.ok) {
    bootReason = (data && data.message) || '';
    return null;
  }

  let sdk: any = await sdkP;
  if (!sdk || typeof sdk.createClient !== 'function') {
    /**
     * 典型场景：页面 HTML 是旧版本（浏览器缓存 / 残留的旧 Service Worker）指着
     * 已经被新构建删掉的 _astro 分包，动态 import 直接 404。刷新一次就能拿到新 HTML；
     * 用 sessionStorage 防抖（20 秒内只自动刷一次），别无限刷新。
     */
    try {
      const key = 'qw_chat_sdk_reload';
      const last = Number(window.sessionStorage.getItem(key) || '0');
      if (Date.now() - last > 20_000) {
        window.sessionStorage.setItem(key, String(Date.now()));
        window.location.reload();
      }
    } catch {
      /* 隐私模式存不了，交给用户手动刷新 */
    }
    bootReason = '聊天组件没加载出来，刷新一下试试';
    return null;
  }
  try {
    window.sessionStorage.removeItem('qw_chat_sdk_reload');
  } catch {
    /* 忽略 */
  }

  const client: any = sdk.createClient({
    baseUrl: data.baseUrl,
    accessToken: data.accessToken,
    userId: data.userId,
    timelineSupport: true,
  });

  let serverHost = '';
  try {
    serverHost = new URL(data.baseUrl).host;
  } catch {
    serverHost = '';
  }

  const me = data.me;
  const s: Session = {
    sdk,
    client,
    room: null,
    baseUrl: data.baseUrl,
    userId: data.userId,
    token: data.accessToken,
    roomId: data.roomId,
    serverHost,
    me: { ...me, mxid: me.mxid || data.userId },
    guest: data.guest ?? null,
    ready: false,
    accounts: [],
    accountsAt: 0,
    peers: [],
    ignored: new Set(),
    evToId: new Map(),
    idToEv: new Map(),
    evById: new Map(),
    idToMxid: new Map(),
    reactions: new Map(),
    edited: new Map(),
    redacted: new Set(),
    dirty: new Set(),
    lastReadId: 0,
    sentReadFor: '',
    lastMineEventId: '',
    pin: null,
    pinList: [],
    orphanEdits: new Set(),
    pollResponses: new Map(),
    pollsEnded: new Set(),
    pollDefs: new Map(),
    pins: [],
    onlineCount: 0,
    pendingMedia: new Map(),
    nextPendingId: 1,
    blobCache: new Map(),
    blobPending: new Map(),
    quoteCache: new Map(),
    eventCache: new Map(),
    msgCache: new Map(),
    eventMiss: new Set(),
    ignoredAt: 0,
    lastMineAt: 0,
  };

  // 事件监听要在 startClient 之前挂上（首轮 /sync 的 timeline 事件就是从这里来的）
  client.on(
    'Room.timeline',
    (ev: MatrixEvent, room: any, toStartOfTimeline: boolean | undefined) => {
      if (!room || room.roomId !== s.roomId) return;
      handleEvent(s, ev, !toStartOfTimeline);
    },
  );
  client.on('Room.redaction', (ev: MatrixEvent, room: any) => {
    if (!room || room.roomId !== s.roomId) return;
    handleRedactionEvent(s, ev);
  });
  client.on('sync', (state: string) => {
    if (state === 'ERROR') bootReason = '大厅同步断了，等会儿再试';
  });

  // 名册接口只要 token 就能拉，和首轮 /sync 并行（别等同步完再串一次往返）
  const rosterP = fetchRosterApi(s, true);
  try {
    client.startClient({ initialSyncLimit: 30, lazyLoadMembers: true });
    await waitSynced(s);
  } catch {
    /* 下面统一看 room 拿没拿到 */
  }

  let room = client.getRoom(data.roomId);
  if (!room) {
    // 会话接口没把用户拉进大厅成功时（比如管理员 token 过期），这里再试一次 join
    try {
      await client.joinRoom(data.roomId);
      room = client.getRoom(data.roomId);
    } catch {
      /* 邀请制房间没被邀请就会失败 */
    }
  }
  if (!room) {
    bootReason = '大厅还没准备好，稍后再试一次';
    try {
      client.stopClient();
    } catch {
      /* 忽略 */
    }
    return null;
  }
  s.room = room;

  // 151 人的成员表 /members 有一秒多，放后台拉，不挡首屏；
  // fetchWho 最多等它 1.2s，所以侧栏「在线成员」不会因此卡住整个「正在推开长亭的门」
  void room.loadMembersIfNeeded().catch(() => undefined);

  try {
    const ignored = await client.getIgnoredUsers();
    s.ignored = new Set(Array.isArray(ignored) ? ignored : []);
    s.ignoredAt = Date.now();
  } catch {
    /* 忽略列表拿不到就先用空的 */
  }
  await rosterP;
  seedFromRoom(s);
  s.ready = true;
  s.dirty.clear();
  return s;
}

async function ensureSession(): Promise<Session | null> {
  if (S) return S;
  if (bootP) return bootP;
  // 刚失败过：4 秒内先不重试。poll 是 2.5 秒一次，之前一失败就把 /chat/session
  // 打成每 3 秒一次的风暴，日志里能看到连续几十条 POST
  if (bootFailedAt && Date.now() - bootFailedAt < 4000) return null;
  const gen = sessionGen;
  bootP = bootSession()
    .then((s) => {
      if (gen !== sessionGen) {
        if (s) {
          try {
            s.client.stopClient();
          } catch {
            /* 忽略 */
          }
        }
        return null;
      }
      if (s) {
        S = s;
        bootReason = '';
        bootFailedAt = 0;
      } else {
        bootFailedAt = Date.now();
      }
      return s;
    })
    .catch(() => {
      bootFailedAt = Date.now();
      return null;
    })
    .finally(() => {
      if (gen === sessionGen) bootP = null;
    });
  return bootP;
}

/* ───────────────────────────── 内部：名字 / 头像 / 站点 ───────────────────────────── */

function avatarUrlOfMxid(mxid: string, size = 96): string {
  return `/api/chat/avatar/${encodeURIComponent(mxid)}?s=${size}`;
}

function localpartOf(mxid: string): string {
  return mxid.replace(/^@/, '').split(':')[0] || '茶客';
}

function serverOfMxid(mxid: string): string {
  const i = mxid.indexOf(':');
  return i >= 0 ? mxid.slice(i + 1) : '';
}

function bareHost(host: string): string {
  return host.trim().toLowerCase().replace(/^www\./, '').replace(/^matrix\./, '');
}

function siteOfMxid(s: Session, mxid: string): string {
  const server = serverOfMxid(mxid);
  if (!server || server === s.serverHost) return '清吾';
  const key = bareHost(server);
  const hit = s.peers.find((p) => {
    const hs = p.hs ? bareHost(p.hs) : '';
    return hs === key || bareHost(p.host) === key;
  });
  return (hit && hit.name) || server;
}

function hashMxid(mxid: string): number {
  let h = 2166136261;
  for (let i = 0; i < mxid.length; i += 1) {
    h ^= mxid.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 2_000_000_000 + ((h >>> 0) % 1_000_000_000);
}

function idForMxid(s: Session, mxid: string): number {
  const acct = s.accounts.find((a) => a.mxid === mxid);
  if (acct) {
    s.idToMxid.set(acct.id, mxid);
    return acct.id;
  }
  const id = hashMxid(mxid);
  s.idToMxid.set(id, mxid);
  return id;
}

interface Author {
  id: number;
  name: string;
  avatar: string;
  site: string;
  admin: boolean;
}

function authorOf(s: Session, mxid: string): Author {
  const acct = s.accounts.find((a) => a.mxid === mxid);
  const member = s.room ? s.room.getMember(mxid) : null;
  if (acct) {
    return {
      id: acct.id,
      name: member?.name || acct.name,
      avatar: acct.avatar,
      site: acct.site || '清吾长亭',
      admin: acct.admin,
    };
  }
  if (mxid === s.userId) {
    return {
      id: s.me.id,
      name: member?.name || s.me.name,
      avatar: s.me.avatar,
      site: '清吾长亭',
      admin: s.me.admin,
    };
  }
  const id = idForMxid(s, mxid);
  return {
    id,
    name: member?.name || member?.rawDisplayName || localpartOf(mxid),
    avatar: avatarUrlOfMxid(mxid),
    site: siteOfMxid(s, mxid),
    admin: false,
  };
}

/* ───────────────────────────── 内部：事件 → 消息 ───────────────────────────── */

function numIdFor(s: Session, eventId: string, ts: number): number {
  const hit = s.evToId.get(eventId);
  if (hit) return hit;
  let n = Math.max(1, Math.floor(ts || Date.now()));
  while (s.idToEv.has(n) && s.idToEv.get(n) !== eventId) n += 1;
  s.evToId.set(eventId, n);
  s.idToEv.set(n, eventId);
  return n;
}

/**
 * 正式事件 id；本地回声（~! 开头）返回 null。
 *
 * 自己刚发出去的消息在 SDK 里会先有一个临时 id 的 local echo，拿到服务端
 * 响应后才变成正式 id。所有扫描时间线的地方都必须跳过它 ——
 * 否则同一条消息会算两次（伪消息 + 回声），而且撤回会去 redact 那个临时 id。
 */
function realEventId(ev: MatrixEvent): string | null {
  const eid = ev.getId();
  return eid && !eid.startsWith('~') ? eid : null;
}

function idForEvent(s: Session, ev: MatrixEvent): number {
  const eid = realEventId(ev) || '';
  const id = numIdFor(s, eid, ev.getTs() || Date.now());
  s.evById.set(id, ev);
  return id;
}

function markDirtyEvent(s: Session, eventId: string): void {
  if (!s.ready) return;
  const id = s.evToId.get(eventId);
  if (id) {
    s.dirty.add(id);
    s.msgCache.delete(id);
  }
}

function noteReaction(s: Session, ev: MatrixEvent, live: boolean): void {
  const eid = ev.getId();
  if (!eid) return;
  if (ev.isRedacted && ev.isRedacted()) return;
  const content = ev.getContent() || {};
  const rel = content['m.relates_to'];
  if (!rel || rel.rel_type !== 'm.annotation' || !rel.event_id || !rel.key) return;
  const target = String(rel.event_id);
  const key = String(rel.key);
  const sender = ev.getSender() || '';
  let byKey = s.reactions.get(target);
  if (!byKey) {
    byKey = new Map();
    s.reactions.set(target, byKey);
  }
  let bySender = byKey.get(key);
  if (!bySender) {
    bySender = new Map();
    byKey.set(key, bySender);
  }
  bySender.set(sender, eid);
  if (live) markDirtyEvent(s, target);
}

function handleRedactionEvent(s: Session, ev: MatrixEvent): void {
  const content = ev.getContent() || {};
  const target = String(content.redacts || (ev as any).redacts || ev.getRelation()?.event_id || '');
  if (!target) return;
  let hit = false;
  for (const [t, byKey] of s.reactions) {
    for (const [k, bySender] of byKey) {
      for (const [sender, rid] of bySender) {
        if (rid === target) {
          bySender.delete(sender);
          hit = true;
          if (!bySender.size) byKey.delete(k);
          if (!byKey.size) s.reactions.delete(t);
          markDirtyEvent(s, t);
          break;
        }
      }
    }
  }
  if (!hit) {
    s.redacted.add(target);
    markDirtyEvent(s, target);
  }
}

function handleEvent(s: Session, ev: MatrixEvent, live: boolean): void {
  const eid = ev.getId();
  if (!eid || eid.startsWith('~')) return;
  const type = ev.getType();
  const ts = ev.getTs() || Date.now();
  const content = (ev.getContent() || {}) as Record<string, any>;

  if (isPollStartType(type)) {
    const id = idForEvent(s, ev);
    if (live) s.dirty.add(id);
    return;
  }
  if (POLL_RESPONSE_TYPES.has(type)) {
    const rel = content['m.relates_to'];
    const pollId = String((rel && rel.event_id) || '');
    if (!pollId) return;
    const inner =
      content['org.matrix.msc3381.poll.response'] || content['m.poll.response'] || content;
    const answers = Array.isArray(inner && inner.answers)
      ? inner.answers.filter((x: unknown): x is string => typeof x === 'string')
      : [];
    setPollResponse(s, pollId, ev.getSender() || '', answers);
    pollDirty(s, pollId);
    return;
  }
  if (POLL_END_TYPES.has(type)) {
    const rel = content['m.relates_to'];
    const pollId = String((rel && rel.event_id) || '');
    if (pollId) {
      s.pollsEnded.add(pollId);
      pollDirty(s, pollId);
    }
    return;
  }

  if (type === 'm.room.message' || type === 'm.sticker') {
    const rel = content['m.relates_to'];
    if (type === 'm.room.message' && rel && rel.rel_type === 'm.replace') {
      const target = rel.event_id;
      const nc = content['m.new_content'];
      if (typeof target === 'string' && nc && typeof nc.body === 'string') {
        s.edited.set(target, { body: String(nc.body), ts });
        markDirtyEvent(s, target);
      }
      return;
    }
    const id = idForEvent(s, ev);
    if (live) s.dirty.add(id);
    return;
  }
  if (type === 'm.reaction') {
    noteReaction(s, ev, live);
    return;
  }
  if (type === 'm.room.redaction') {
    handleRedactionEvent(s, ev);
  }
}

function seedFromRoom(s: Session): void {
  const events: MatrixEvent[] = s.room.getLiveTimeline().getEvents() || [];
  for (const ev of events) handleEvent(s, ev, false);
  syncPins(s);
  // 阅读标记（m.fully_read）→ 这个数字 id 就是「上次看到这里」
  try {
    const rm = s.room.getEventReadUpTo ? s.room.getEventReadUpTo(s.userId, true) : null;
    if (rm) {
      const ev = events.find((e) => e.getId() === rm);
      if (ev) s.lastReadId = idForEvent(s, ev);
    }
  } catch {
    /* 拿不到就从 0 开始 */
  }
}

function syncPins(s: Session): void {
  try {
    const ev = s.room.currentState.getStateEvents('m.room.pinned_events', '');
    const content = ev?.getContent?.() || {};
    // Matrix 规范字段是 pinned；pinned_events 是旧自研/误写，兼容读一下
    const list = content.pinned ?? content.pinned_events;
    s.pins = Array.isArray(list) ? list.filter((x: unknown): x is string => typeof x === 'string') : [];
  } catch {
    s.pins = [];
  }
}

async function eventById(s: Session, eventId: string): Promise<MatrixEvent | null> {
  const cached = s.evById.get(s.evToId.get(eventId) || 0);
  if (cached && cached.getId() === eventId) return cached;
  const tl = s.room.getLiveTimeline().getEvents() as MatrixEvent[];
  const hit = tl.find((e) => e.getId() === eventId);
  if (hit) return hit;
  const ec = s.eventCache.get(eventId);
  if (ec) return ec;
  if (s.eventMiss.has(eventId)) return null;
  try {
    const raw = await s.client.fetchRoomEvent(s.roomId, eventId);
    const ev = new s.sdk.MatrixEvent(raw);
    s.eventCache.set(eventId, ev);
    return ev;
  } catch {
    s.eventMiss.add(eventId);
    return null;
  }
}

function excerptOf(text: string, max = 48): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function stripReplyFallback(body: string): string {
  // Element 等客户端回复时会带 "> <@user> 原文" 的 fallback 行，显示前剥掉
  const lines = body.split('\n');
  let i = 0;
  while (i < lines.length && lines[i]!.startsWith('>')) i += 1;
  if (i > 0 && i < lines.length && lines[i]!.trim() === '') i += 1;
  return i > 0 ? lines.slice(i).join('\n') : body;
}

/**
 * 旧协议头：`[ID:昵称];[URL:头像]`。
 *
 * 别的站还在用旧的共享转发账号桥接，正文开头会带这串东西，可能写成一行
 * `[ID:x];[URL:y]`，也可能一行一个（截图里就是两行）。直接显示成气泡就是一串乱码。
 * 这里把开头连续出现的 `[ID:…]` / `[URL:…]` 标记（连同分号/换行）剥掉，
 * 昵称和头像拿来补到作者信息上，剩下的才是正文。
 */
function parseLegacyHeader(raw: string): { has: boolean; name: string; avatar: string; body: string } {
  let rest = raw;
  let name = '';
  let avatar = '';
  let has = false;
  for (let i = 0; i < 4; i += 1) {
    const m = /^[ \t]*\[(ID|URL):([^\]]*)\][ \t]*;?[ \t]*(?:\r?\n)?/.exec(rest);
    if (!m) break;
    has = true;
    const key = m[1];
    const val = (m[2] || '').trim();
    if (key === 'ID' && !name) name = val;
    if (key === 'URL' && !avatar && /^https?:\/\//i.test(val)) avatar = val;
    rest = rest.slice(m[0].length);
  }
  return {
    has,
    name,
    avatar,
    body: has ? rest.replace(/^[ \t]*\r?\n/, '') : raw,
  };
}

async function quoteOf(s: Session, eventId: string): Promise<Quote | null> {
  const cached = s.quoteCache.get(eventId);
  if (cached) {
    const ev = await eventById(s, eventId);
    const id = ev ? idForEvent(s, ev) : s.evToId.get(eventId) || 0;
    if (!id) return null;
    return { id, name: cached.name, excerpt: cached.body };
  }
  const ev = await eventById(s, eventId);
  if (!ev) return null;
  const sender = ev.getSender() || '';
  const auth = authorOf(s, sender);
  const content = (ev.getContent() || {}) as Record<string, any>;
  let body = parseLegacyHeader(String(content.body || '')).body;
  // 引用被回复的是图片/贴纸：显示「[图片]」而不是文件名 image.png
  const evt = ev.getType();
  if (isPollStartType(evt)) {
    s.quoteCache.set(eventId, { name: auth.name, body: '[投票]' });
    return { id: idForEvent(s, ev), name: auth.name, excerpt: '[投票]' };
  }
  const qt = evt === 'm.sticker' ? 'm.image' : String(content.msgtype || 'm.text');
  if (qt !== 'm.text' && (!body.trim() || looksLikeFilename(body))) body = mediaPlaceholder(qt);
  s.quoteCache.set(eventId, { name: auth.name, body: excerptOf(body) });
  return { id: idForEvent(s, ev), name: auth.name, excerpt: excerptOf(body) };
}

function reactionsOf(s: Session, eventId: string): Reaction[] {
  const byKey = s.reactions.get(eventId);
  if (!byKey) return [];
  const out: Reaction[] = [];
  for (const [emoji, bySender] of byKey) {
    const n = bySender.size;
    if (!n) continue;
    out.push({ emoji, n, mine: bySender.has(s.userId) });
  }
  out.sort((a, b) => b.n - a.n);
  return out;
}

async function blobUrlForMxc(s: Session, mxc: string, thumb = false): Promise<string | null> {
  const key = thumb ? `${mxc}|thumb` : mxc;
  const cached = s.blobCache.get(key);
  if (cached) return cached;
  const pending = s.blobPending.get(key);
  if (pending) return pending;
  const p = (async () => {
    try {
      // 聊天里显示的图片用 960 的缩略图就够，原图整张下下来慢得多；
      // 视频 / 语音 / 文件必须完整下载
      // 气泡里图片最大 20rem（320px），640 的缩略图在 2x 屏上够清晰，体积只有 960 的 ~45%
      const url = thumb
        ? s.client.mxcUrlToHttp(mxc, 640, 640, 'scale', false, false, true)
        : s.client.mxcUrlToHttp(mxc, undefined, undefined, undefined, false, false, true);
      if (!url) return null;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${s.token}` } });
      if (!res.ok) return null;
      const blob = await res.blob();
      const obj = URL.createObjectURL(blob);
      s.blobCache.set(key, obj);
      return obj;
    } catch {
      return null;
    }
  })();
  s.blobPending.set(key, p);
  const got = await p;
  s.blobPending.delete(key);
  return got;
}

/* ───────────────────────────── Matrix 投票（MSC3381） ───────────────────────────── */

const POLL_START_TYPES = new Set(['org.matrix.msc3381.poll.start', 'm.poll.start']);
const POLL_RESPONSE_TYPES = new Set(['org.matrix.msc3381.poll.response', 'm.poll.response']);
const POLL_END_TYPES = new Set(['org.matrix.msc3381.poll.end', 'm.poll.end']);

interface ParsedPoll {
  question: string;
  options: { id: string; text: string }[];
  maxSelections: number;
}

function isPollStartType(t: string): boolean {
  return POLL_START_TYPES.has(t);
}

/** 从 poll.start 事件 content 里取出题干/选项/最多选几项 */
function parsePollStart(content: Record<string, any>): ParsedPoll | null {
  if (!content || typeof content !== 'object') return null;
  const p =
    content['org.matrix.msc3381.poll.start'] ||
    content['m.poll.start'] ||
    content;
  if (!p || typeof p !== 'object') return null;
  const qObj = p.question;
  const question =
    typeof qObj === 'string' ? qObj : qObj && typeof qObj.body === 'string' ? qObj.body : '';
  const rawAnswers = Array.isArray(p.answers) ? p.answers : [];
  const options: { id: string; text: string }[] = [];
  rawAnswers.forEach((a: any, i: number) => {
    const id = String((a && a.id) || `opt${i + 1}`);
    const inner =
      (a && a['org.matrix.msc3381.poll.answer']) ||
      (a && a['m.poll.answer']) ||
      a;
    const text = typeof inner === 'string' ? inner : String((inner && inner.body) || '');
    if (id && text.trim()) options.push({ id, text: text.trim() });
  });
  if (!question.trim() || options.length < 1) return null;
  const rawMax = Number(p.max_selections);
  const maxSelections = Number.isFinite(rawMax) && rawMax > 1 ? Math.min(options.length, Math.floor(rawMax)) : 1;
  return { question: question.trim(), options, maxSelections };
}

function setPollResponse(s: Session, pollId: string, userId: string, answers: string[]): void {
  if (!pollId || !userId) return;
  let map = s.pollResponses.get(pollId);
  if (!map) {
    map = new Map();
    s.pollResponses.set(pollId, map);
  }
  const clean = Array.from(new Set(answers.filter((x) => typeof x === 'string' && x)));
  if (!clean.length) map.delete(userId);
  else map.set(userId, clean);
}

function pollDirty(s: Session, pollId: string): void {
  const id = s.evToId.get(pollId);
  if (!id) return;
  s.msgCache.delete(id);
  if (s.ready) s.dirty.add(id);
}

/** 统计一份投票的实时结果 */
function buildPollInfo(s: Session, pollId: string, parsed: ParsedPoll, canEnd: boolean): PollInfo {
  const responses = s.pollResponses.get(pollId) || new Map<string, string[]>();
  const valid = new Set(parsed.options.map((o) => o.id));
  const counts = new Map<string, number>();
  let total = 0;
  let mine: string[] = [];
  for (const [uid, answers] of responses) {
    const uniq = Array.from(new Set(answers.filter((a) => valid.has(a)))).slice(0, parsed.maxSelections);
    if (!uniq.length) continue;
    total += 1;
    for (const a of uniq) counts.set(a, (counts.get(a) || 0) + 1);
    if (uid === s.userId) mine = uniq;
  }
  return {
    question: parsed.question,
    total,
    maxSelections: parsed.maxSelections,
    ended: s.pollsEnded.has(pollId),
    myVotes: mine,
    canEnd,
    options: parsed.options.map((o) => ({
      id: o.id,
      text: o.text,
      votes: counts.get(o.id) || 0,
      mine: mine.includes(o.id),
    })),
  };
}

/** 整条消息只有一个表情 token 时取出 key（`:emis_yes` / `:[emis_yes]`），未知 token 返回空 */
function singleEmojiKey(text: string): string {
  const hit = /^:\[?([a-z0-9_]{1,32})\]?$/.exec(text.trim());
  if (!hit) return '';
  const key = hit[1]!.toLowerCase();
  return EMOJI_MAP[key] ? key : '';
}

/** 消息类型的媒体占位（纯媒体消息在引用/置顶/通知里用的简写） */
function mediaPlaceholder(msgtype: string): string {
  if (msgtype === 'm.image') return '[图片]';
  if (msgtype === 'm.video') return '[视频]';
  if (msgtype === 'm.audio') return '[语音]';
  if (msgtype === 'm.file') return '[文件]';
  return '';
}

/** 媒体消息的 body 通常是文件名（Matrix 规范），不是给人看的正文；判断它像不像文件名 */
function looksLikeFilename(body: string): boolean {
  const b = body.trim();
  if (!b) return false;
  if (b.length > 160 || b.includes('\n')) return false;
  return /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico|mp4|webm|mov|mkv|avi|mp3|ogg|opus|wav|m4a|flac|pdf|zip|rar|7z|txt|md|json|docx?|xlsx?|pptx?)$/i.test(b) &&
    !/\s/.test(b);
}

async function mediaOf(
  s: Session,
  id: number,
  msgtype: string,
  content: Record<string, any>,
  sticker = false,
): Promise<ChatMedia | null> {
  const url = String(content.url || '');
  if (!url.startsWith('mxc://')) return null;
  const info = (content.info || {}) as Record<string, any>;
  const kind: ChatMedia['kind'] =
    msgtype === 'm.image' ? 'image' : msgtype === 'm.video' ? 'video' : msgtype === 'm.audio' ? 'audio' : 'file';
  const blob = await blobUrlForMxc(s, url, kind === 'image');
  if (!blob) return null;
  const dur = Number(info.duration);
  return {
    id,
    kind,
    sticker: sticker || undefined,
    width: Number(info.w) || null,
    height: Number(info.h) || null,
    duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur / 1000) : null,
    url: blob,
    filename:
      (typeof content.filename === 'string' && content.filename) ||
      (typeof info.name === 'string' && info.name) ||
      (typeof content.body === 'string' && content.body) ||
      null,
    bytes: Number(info.size) || null,
  };
}

/** 某个事件 id 是否就是时间线里已加载的真实事件（不是「孤立编辑」临时登记的目标） */
function targetKnown(s: Session, target: string): boolean {
  if (!target) return false;
  const nid = s.evToId.get(target);
  if (!nid) return false;
  const ev = s.evById.get(nid);
  return Boolean(ev && ev.getId() === target);
}

async function buildMessage(s: Session, ev: MatrixEvent): Promise<ChatMessage | null> {
  const evType = ev.getType();
  const isPoll = isPollStartType(evType);
  if (evType !== 'm.room.message' && evType !== 'm.sticker' && !isPoll) return null;
  const isSticker = evType === 'm.sticker';
  const eid = ev.getId();
  if (!eid) return null;
  let content = (ev.getContent() || {}) as Record<string, any>;
  let rel = content['m.relates_to'];
  if (rel && rel.rel_type === 'm.replace') {
    /**
     * 编辑事件（m.replace）。正常情况目标事件还在时间线里，正文由 s.edited 贴回原消息，
     * 这里返回 null 不重复画。
     *
     * 但有些桥接（Detached 新桥接 2027-01-02 起）只把「编辑」事件联邦过来，
     * 目标事件在别的服务器上、从没到达我们这里 —— 17 条消息全是这种孤立编辑，
     * 旧逻辑一律当编辑丢掉，时间线里就「只剩几条 / 空了」。目标取不到时，
     * 把 m.new_content 当一条独立消息显示（正文取 new_content.body，别带恢复前缀 `* `）。
     */
    const target = String(rel.event_id || '');
    if (targetKnown(s, target)) return null;
    // 目标不在已加载时间线：不额外发 fetchRoomEvent（一批 30 条能打出几十个 404，拖慢首屏）
    const nc = (content['m.new_content'] || {}) as Record<string, any>;
    if (!nc || typeof nc !== 'object') return null;
    if (target) s.orphanEdits.add(target);
    const outerMentions = content['m.mentions'];
    content = { ...nc };
    if (!content.msgtype) content.msgtype = 'm.text';
    if (!content['m.mentions'] && outerMentions) content['m.mentions'] = outerMentions;
    rel = undefined;
  }

  const id = idForEvent(s, ev);
  // 以后翻到原消息时：如果它早就以「孤立编辑」的独立消息显示过，跳过原消息免得重复
  if (s.orphanEdits.has(eid)) return null;
  const sender = ev.getSender() || '';
  if (s.ignored.has(sender)) return null;
  // 翻页/增量都走这里：已经建好的消息直接复用（编辑/回应/撤回会 markDirtyEvent 清掉缓存）
  if (!s.dirty.has(id)) {
    const cached = s.msgCache.get(id);
    if (cached) return cached;
  }

  const author = authorOf(s, sender);
  const redacted = s.redacted.has(eid) || Boolean(ev.isRedacted && ev.isRedacted());
  const edit = s.edited.get(eid);
  let body = typeof content.body === 'string' ? content.body : '';
  if (rel && rel['m.in_reply_to']) body = stripReplyFallback(body);
  // 旧站桥接的正文协议头：剥掉，昵称/头像拿来补到作者上
  const legacy = parseLegacyHeader(body);
  if (legacy.has) {
    if (legacy.name) author.name = legacy.name;
    if (legacy.avatar) author.avatar = legacy.avatar;
    body = legacy.body;
  }
  if (edit) body = edit.body;

  let poll: PollInfo | null = null;
  if (isPoll) {
    const parsed = parsePollStart(content);
    if (!parsed) return null;
    s.pollDefs.set(eid, parsed);
    poll = buildPollInfo(s, eid, parsed, sender === s.userId || Boolean(s.me.admin));
    body = '';
  }

  const rawMsgtype = String(content.msgtype || (isSticker ? 'm.image' : 'm.text'));
  const msgtype = rawMsgtype;
  const hasMedia = msgtype === 'm.image' || msgtype === 'm.video' || msgtype === 'm.audio' || msgtype === 'm.file';
  // 自己站内点表情发出的图（m.image + org.qingwu.emoji）按贴纸样式渲染，也不画文件名气泡
  const emojiHint = typeof content['org.qingwu.emoji'] === 'string' && content['org.qingwu.emoji'];
  const media = hasMedia ? await mediaOf(s, id, msgtype, content, isSticker || Boolean(emojiHint)) : null;
  if (hasMedia) {
    /**
     * 媒体消息的 body 在 Matrix 里是「文件名」（image.png、Snipaste_…jpg），不是正文。
     * 图/视频/文件本身就显示出来了，再把文件名当气泡重复画一遍很难看 ——
     * 清掉；只有用户确实写了说明文字（不像文件名）才保留成气泡。
     * 贴纸（m.sticker）一律不带正文。
     */
    const declared = String(content.filename || content.info?.name || '').trim();
    const b = body.trim();
    if (isSticker || emojiHint || !b || (declared && b === declared) || looksLikeFilename(b)) body = '';
  }

  const replyTo = rel && rel['m.in_reply_to'] ? String(rel['m.in_reply_to'].event_id || '') : '';
  const quote = replyTo ? await quoteOf(s, replyTo) : null;

  const mentions = content['m.mentions'];
  const mentionedMe = Boolean(
    mentions && Array.isArray(mentions.user_ids) && mentions.user_ids.includes(s.userId),
  );

  const ts = ev.getTs() || Date.now();
  if (sender === s.userId && !redacted && ts >= s.lastMineAt) {
    s.lastMineAt = ts;
    s.lastMineEventId = eid;
  }

  const msg: ChatMessage = {
    id,
    authorId: author.id,
    name: author.name,
    avatar: author.avatar,
    site: author.site,
    admin: author.admin,
    body: redacted ? '' : body,
    at: new Date(ts).toISOString(),
    status: redacted ? 'recalled' : 'visible',
    mine: sender === s.userId,
    origin: serverOfMxid(sender) === s.serverHost ? 'local' : 'remote',
    reactions: reactionsOf(s, eid),
    quote,
    mentionedMe,
    editedAt: edit ? new Date(edit.ts).toISOString() : null,
    media,
    link: null,
    poll,
  };
  s.msgCache.set(id, msg);
  return msg;
}

async function buildMessagesFromTimeline(s: Session): Promise<ChatMessage[]> {
  const events: MatrixEvent[] = s.room.getLiveTimeline().getEvents() || [];
  const picked: { id: number; ev: MatrixEvent }[] = [];
  const seen = new Set<number>();
  for (const ev of events) {
    const t = ev.getType();
    if (t !== 'm.room.message' && t !== 'm.sticker' && !isPollStartType(t)) continue;
    if (!realEventId(ev)) continue;
    const id = idForEvent(s, ev);
    if (seen.has(id)) continue;
    seen.add(id);
    picked.push({ id, ev });
  }
  // 并行构建：图片/语音的认证媒体下载、被引用消息的 fetchRoomEvent 都走网络，
  // 串行 await 会让 10 条带图消息排成一长队（首屏实测能多等三四秒）
  const built = await Promise.all(
    picked.map(({ ev }) => buildMessage(s, ev).catch(() => null)),
  );
  const out: ChatMessage[] = [];
  for (const m of built) if (m) out.push(m);
  out.sort((a, b) => a.id - b.id);
  return out;
}

/* ───────────────────────────── 内部：名册 / 成员 / 屏蔽 ───────────────────────────── */

async function fetchRosterApi(s: Session, force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - s.accountsAt < 60_000 && s.accounts.length) return;
  try {
    const res = await fetch(`${BASE}/chat/roster`, {
      credentials: 'include',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const data = (await res.json()) as { accounts?: RosterAccount[]; peers?: ChatPeer[] };
      if (Array.isArray(data.accounts)) {
        s.accounts = data.accounts;
        for (const a of data.accounts) if (a.mxid) s.idToMxid.set(a.id, a.mxid);
      }
      if (Array.isArray(data.peers)) s.peers = data.peers;
      s.accountsAt = now;
    }
  } catch {
    /* 名册挂了不影响消息 */
  }
}

async function refreshRoster(s: Session, force = false): Promise<void> {
  await fetchRosterApi(s, force);
  const now = Date.now();
  // 忽略列表也按 60s 缓存：以前每次 loadHistory（含每次翻页）都额外打一次
  // getIgnoredUsers 的往返，翻页要等它回来才能开始 scrollback
  if (!force && s.ignoredAt && now - s.ignoredAt < 60_000) return;
  try {
    const ignored = await s.client.getIgnoredUsers();
    const next = new Set<string>(Array.isArray(ignored) ? ignored : []);
    const changed = next.size !== s.ignored.size || Array.from(next).some((x) => !s.ignored.has(x));
    s.ignored = next;
    s.ignoredAt = now;
    if (changed) s.msgCache.clear();
  } catch {
    /* 忽略列表拿不到就沿用上一次的 */
  }
}

function presenceOf(s: Session, mxid: string): PresenceStatus {
  if (mxid === s.userId) return 'online';
  try {
    const u = s.client.getUser(mxid);
    const p = u?.presence;
    if (p === 'online') return 'online';
    if (p === 'unavailable') return 'away';
  } catch {
    /* 忽略 */
  }
  return 'offline';
}

function accountToMember(s: Session, a: RosterAccount): ChatMember {
  const presence = presenceOf(s, a.mxid);
  const member = s.room ? s.room.getMember(a.mxid) : null;
  return {
    id: a.id,
    name: member?.name || a.name,
    avatar: a.avatar,
    site: a.site || '清吾长亭',
    bio: a.bio || '',
    mxid: a.mxid,
    admin: a.admin,
    online: presence === 'online',
    seen: 0,
    posts: 0,
    firstPost: 0,
    lastPost: 0,
  };
}

function blocksOf(s: Session): BlockedUser[] {
  const out: BlockedUser[] = [];
  for (const mxid of s.ignored) {
    const a = authorOf(s, mxid);
    out.push({ id: a.id, name: a.name, avatar: a.avatar, site: a.site, at: 0 });
  }
  return out;
}

async function resolvePins(s: Session): Promise<PinInfo[]> {
  syncPins(s);
  const eids = s.pins.slice(0, 8);
  if (!eids.length) {
    s.pinList = [];
    s.pin = null;
    return [];
  }
  // 置顶是多站共用的状态事件（友站置顶的不一定在本地时间线里）：逐条 fetchRoomEvent，并行拉
  const built = await Promise.all(
    eids.map(async (eid) => {
      const ev = await eventById(s, eid).catch(() => null);
      if (!ev) return null;
      const ptype = ev.getType();
      if (ptype !== 'm.room.message' && ptype !== 'm.sticker') return null;
      if (ev.isRedacted && ev.isRedacted()) return null;
      const id = idForEvent(s, ev);
      const author = authorOf(s, ev.getSender() || '');
      const content = (ev.getContent() || {}) as Record<string, any>;
      const raw = String(content.body || '');
      let body = parseLegacyHeader(raw).body || raw;
      const rel = content['m.relates_to'];
      if (rel && rel['m.in_reply_to']) body = stripReplyFallback(body);
      const msgtype = ptype === 'm.sticker' ? 'm.image' : String(content.msgtype || 'm.text');
      // 媒体/贴纸的 body 是文件名，置顶卡片里给个占位标签
      if (msgtype !== 'm.text' && (!body.trim() || looksLikeFilename(body))) body = mediaPlaceholder(msgtype);
      const excerpt = excerptOf(body);
      if (!excerpt) return null;
      return {
        id,
        name: author.name,
        excerpt,
        body,
        avatar: author.avatar,
        site: author.site,
        at: new Date(ev.getTs() || Date.now()).toISOString(),
      } as PinInfo;
    }),
  );
  const out = built.filter((x): x is PinInfo => Boolean(x));
  s.pinList = out;
  s.pin = out[0] ?? null;
  return out;
}

/* ───────────────────────────── 公开：历史 / 增量 ───────────────────────────── */

const EMPTY_PAGE: ChatPage = {
  messages: [],
  hasMore: false,
  nextBefore: 0,
  lastRead: 0,
  online: 0,
  signedIn: false,
  pin: null,
  pins: [],
};

/**
 * 还有没有更早的消息：看时间线向后翻页的 token 是否还在。
 * 不能拿「这次拿到几条」判（时间线里混着成员变更、回应等事件，消息数会少于 limit）。
 */
function hasOlder(s: Session): boolean {
  try {
    const old = s.room.oldState;
    return Boolean(old && old.paginationToken !== null && old.paginationToken !== undefined);
  } catch {
    return true;
  }
}

export async function loadHistory(opts: { before?: number; limit?: number } = {}): Promise<ChatPage> {
  const s = await ensureSession();
  if (!s) return { ...EMPTY_PAGE };
  const limit = opts.limit || 30;
  try {
    if (opts.before) {
      /**
       * 翻更早：
       *  - 不刷名册/忽略列表（每次翻页多一次 getIgnoredUsers 往返，之前「正在翻…」慢就慢在这）；
       *  - 一次向后多翻一些事件（时间线里混着回应/编辑/成员事件，按消息数正好 30 常常不够一页）；
       *  - buildMessagesFromTimeline 有 msgCache，已渲染的消息直接复用，只下载/构建新出现的那一批。
       */
      let older: ChatMessage[] = [];
      for (let round = 0; round < 2; round += 1) {
        try {
          await s.client.scrollback(s.room, Math.min(140, limit * 2 + 10));
        } catch {
          /* 到头了 */
        }
        const all = await buildMessagesFromTimeline(s);
        older = all.filter((m) => m.id < opts.before!);
        if (older.length >= limit || !hasOlder(s)) break;
      }
      const page = older.slice(-limit);
      return {
        messages: page,
        hasMore: page.length > 0 && hasOlder(s),
        nextBefore: page[0]?.id ?? 0,
        lastRead: s.lastReadId,
        online: s.onlineCount,
        signedIn: true,
        pin: s.pin,
        pins: s.pinList,
      };
    }
    await refreshRoster(s);
    let all = await buildMessagesFromTimeline(s);
    /**
     * 时间线里混着成员进/退、编辑、回应等事件 —— 首轮 30 个事件可能只含几条甚至 0 条消息
     * （2027-01-02 夜里 Detached 桥接刷了一堆编辑/成员事件，首屏直接「长亭还空着」）。
     * 消息不够一页就往前翻几轮补足（msgCache 复用已构建的，只构建新补进来的）。
     */
    // 只有真的稀到不成样子（连十来条都凑不齐）才补翻，正常情况别多等网络往返
    const floor = Math.min(limit, 12);
    for (let round = 0; round < 2 && all.length < floor && hasOlder(s); round += 1) {
      try {
        await s.client.scrollback(s.room, 80);
      } catch {
        break;
      }
      all = await buildMessagesFromTimeline(s);
    }
    const page = all.slice(-limit);
    s.dirty.clear();
    // 置顶可能是很久以前的一条（要 fetchRoomEvent），别让它挡住首屏；
    // 先返回已有值，下一轮 poll（≤2.5s）就会带上解析好的置顶
    void resolvePins(s);
    return {
      messages: page,
      hasMore: hasOlder(s) || all.length >= limit,
      nextBefore: page[0]?.id ?? 0,
      lastRead: s.lastReadId,
      online: s.onlineCount,
      signedIn: true,
      pin: s.pin,
      pins: s.pinList,
    };
  } catch {
    return { ...EMPTY_PAGE, signedIn: true };
  }
}

function computeReads(s: Session): PollResult['reads'] {
  const eid = s.lastMineEventId;
  if (!eid || !s.room) return null;
  const ev = s.evById.get(s.evToId.get(eid) || 0);
  if (!ev) return null;
  const id = s.evToId.get(eid) || 0;
  if (!id) return null;
  try {
    const receipts = s.room.getReceiptsForEvent ? s.room.getReceiptsForEvent(ev) : [];
    const names: string[] = [];
    for (const r of receipts || []) {
      if (r.type && r.type !== 'm.read') continue;
      if (r.userId === s.userId) continue;
      if (s.ignored.has(r.userId)) continue;
      const member = s.room.getMember(r.userId);
      names.push(member?.name || localpartOf(r.userId));
    }
    if (!names.length) return null;
    return { id, n: names.length, names: Array.from(new Set(names)).slice(0, 5) };
  } catch {
    return null;
  }
}

export async function poll(after: number): Promise<PollResult> {
  const s = await ensureSession();
  if (!s) {
    return {
      messages: [],
      recalled: [],
      removed: [],
      online: 0,
      signedIn: false,
      typing: [],
      reads: null,
      pin: null,
      pins: [],
    };
  }
  const dirty = new Set(s.dirty);
  s.dirty.clear();
  const candidates = new Set<number>(dirty);
  const events: MatrixEvent[] = s.room.getLiveTimeline().getEvents() || [];
  for (const ev of events) {
    const et = ev.getType();
    if (et !== 'm.room.message' && et !== 'm.sticker' && !isPollStartType(et)) continue;
    if (!realEventId(ev)) continue;
    if (et === 'm.room.message') {
      const r = (ev.getContent() || {})['m.relates_to'];
      // 正常编辑（目标在时间线里）跳过；「孤立编辑」进候选，要当独立消息显示
      if (r && r.rel_type === 'm.replace' && targetKnown(s, String(r.event_id || ''))) continue;
    }
    candidates.add(idForEvent(s, ev));
  }
  for (const id of s.evById.keys()) if (id > after) candidates.add(id);

  const out: ChatMessage[] = [];
  for (const id of candidates) {
    if (id <= after && !dirty.has(id)) continue;
    const ev = s.evById.get(id);
    if (!ev) continue;
    const m = await buildMessage(s, ev);
    if (m) out.push(m);
  }
  out.sort((a, b) => a.id - b.id);

  const typing: string[] = [];
  try {
    for (const m of s.room.getMembers() || []) {
      if (m && m.typing && m.userId !== s.userId && !s.ignored.has(m.userId)) {
        typing.push(m.name || localpartOf(m.userId));
      }
    }
  } catch {
    /* 忽略 */
  }

  const pins = await resolvePins(s);

  return {
    messages: out,
    recalled: [],
    removed: [],
    online: s.onlineCount,
    signedIn: true,
    typing: typing.slice(0, 5),
    reads: computeReads(s),
    pin: pins[0] ?? null,
    pins,
  };
}

/* ───────────────────────────── 公开：发送 / 上传 ───────────────────────────── */

function dataUrlToBlob(dataUrl: string): { blob: Blob; mime: string } | null {
  const m = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.*)$/is.exec(dataUrl);
  if (!m) return null;
  const mime = m[1]!;
  try {
    const bin = atob(m[2]!);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return { blob: new Blob([bytes], { type: mime }), mime };
  } catch {
    return null;
  }
}

export async function uploadMedia(
  dataUrl: string,
  meta: { width?: number; height?: number; duration?: number; filename?: string } = {},
): Promise<UploadResult> {
  const s = await ensureSession();
  if (!s) return { ok: false, message: '先登录或访客加入，再发图。' };
  const parsed = dataUrlToBlob(dataUrl);
  if (!parsed) return { ok: false, message: '这个文件读不出来，换一个试试' };
  const { blob, mime } = parsed;
  const kind: ChatMedia['kind'] = mime.startsWith('image/')
    ? 'image'
    : mime.startsWith('video/')
      ? 'video'
      : mime.startsWith('audio/')
        ? 'audio'
        : 'file';
  const ext = mime.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
  const filename = meta.filename || `${kind}-${Date.now()}.${ext}`;
  try {
    const up = await s.client.uploadContent(blob, { name: filename, type: mime });
    const mxc = String((up && (up.content_uri || up.contentUrl)) || '');
    if (!mxc) return { ok: false, message: '没能传上去，稍后再试' };
    const id = s.nextPendingId;
    s.nextPendingId += 1;
    const preview = URL.createObjectURL(blob);
    s.pendingMedia.set(id, {
      id,
      mxc,
      mime,
      filename,
      kind,
      width: meta.width ?? null,
      height: meta.height ?? null,
      duration: meta.duration ?? null,
      bytes: blob.size,
      preview,
    });
    return {
      ok: true,
      media: {
        id,
        kind,
        width: meta.width ?? null,
        height: meta.height ?? null,
        duration: meta.duration ?? null,
        url: preview,
        filename,
        bytes: blob.size,
      },
    };
  } catch {
    return { ok: false, message: '网络好像不太顺，稍后再试一次' };
  }
}

function mapSendError(e: any): { reason: 'login' | 'limited' | 'banned' | 'error'; message: string } {
  const code = String(e?.errcode || e?.data?.errcode || '');
  const status = Number(e?.httpStatus || e?.status || 0);
  if (code === 'M_UNKNOWN_TOKEN' || status === 401) {
    resetChatSession();
    return { reason: 'login', message: '登录好像过期了，重新登录一下' };
  }
  if (code === 'M_LIMIT_EXCEEDED' || status === 429) {
    return { reason: 'limited', message: '说得太快了，喘口气再说' };
  }
  if (code === 'M_FORBIDDEN' || status === 403) {
    return { reason: 'banned', message: '这条没能发出去：你现在不能在长亭发言' };
  }
  return { reason: 'error', message: '这条没能发出去，稍后再试' };
}

function pseudoMessage(
  s: Session,
  eventId: string,
  content: Record<string, any>,
  ts: number,
  media: ChatMedia | null,
): ChatMessage {
  const id = numIdFor(s, eventId, ts);
  const author = authorOf(s, s.userId);
  const rel = content['m.relates_to'];
  // 和 buildMessage 同一规则：媒体消息 body 是文件名时不画正文气泡（只有用户写的说明才留）
  let pbody = String(content.body || '');
  if (media) {
    const b = pbody.trim();
    if (!b || (media.filename && b === media.filename) || looksLikeFilename(b)) pbody = '';
  }
  return {
    id,
    authorId: author.id,
    name: author.name,
    avatar: author.avatar,
    site: author.site,
    admin: author.admin,
    body: pbody,
    at: new Date(ts).toISOString(),
    status: 'visible',
    mine: true,
    origin: 'local',
    reactions: [],
    quote: null,
    mentionedMe: false,
    editedAt: null,
    media,
    link: null,
  };
}

export async function send(
  body: string,
  opts: { replyTo?: number; mentions?: number[]; mediaId?: number } = {},
): Promise<SendResult> {
  const s = await ensureSession();
  if (!s) return { ok: false, reason: 'login', message: '先登录或访客加入，再说话。' };

  let content: Record<string, any> = { msgtype: 'm.text', body };
  let mediaPreview: ChatMedia | null = null;
  let pending: PendingMedia | undefined;

  if (opts.mediaId) {
    pending = s.pendingMedia.get(opts.mediaId);
    if (!pending) return { ok: false, reason: 'error', message: '附件失效了，重新选一次' };
    const info: Record<string, any> = {};
    if (pending.width) info.w = pending.width;
    if (pending.height) info.h = pending.height;
    info.size = pending.bytes;
    info.mimetype = pending.mime;
    if (pending.kind === 'audio' && pending.duration) info.duration = pending.duration * 1000;
    const msgtype =
      pending.kind === 'image'
        ? 'm.image'
        : pending.kind === 'video'
          ? 'm.video'
          : pending.kind === 'audio'
            ? 'm.audio'
            : 'm.file';
    content = {
      msgtype,
      body: body || pending.filename,
      url: pending.mxc,
      info,
    };
    if (pending.kind === 'file') content.filename = pending.filename;
    mediaPreview = {
      id: pending.id,
      kind: pending.kind,
      width: pending.width,
      height: pending.height,
      duration: pending.duration,
      url: pending.preview,
      filename: pending.filename,
      bytes: pending.bytes,
    };
  } else {
    if (!body.trim()) return { ok: false, reason: 'error', message: '说点什么吧' };
    const emojiKey = singleEmojiKey(body);
    let sentAsImage = false;
    if (emojiKey) {
      /**
       * 整条消息只有一个站内表情：真发一张图出去（m.image），别把 `:emis_yes` 文本发给别的站
       * —— 别人不认识这个 token，气泡里就是一行 `:emis_yes`；自己站内也要显示成贴纸，
       * 不是 1.35em 的行内小图。上传失败再退回文本 token，不挡发送。
       */
      try {
        const src = EMOJI_MAP[emojiKey]!.src;
        const r = await fetch(src);
        if (r.ok) {
          const blob = await r.blob();
          const mime = blob.type || 'image/png';
          const fname = src.split('/').pop() || `${emojiKey}.png`;
          const up = await s.client.uploadContent(blob, { name: fname, type: mime });
          const mxc = String((up && (up.content_uri || up.contentUrl)) || '');
          if (mxc) {
            let w = 256;
            let h = 256;
            try {
              const bmp = await createImageBitmap(blob);
              w = bmp.width || 256;
              h = bmp.height || 256;
              if (typeof bmp.close === 'function') bmp.close();
            } catch {
              /* 取不到尺寸就按 256 方图 */
            }
            content = {
              msgtype: 'm.image',
              body: fname,
              url: mxc,
              info: { w, h, mimetype: mime, size: blob.size },
              'org.qingwu.emoji': emojiKey,
            };
            mediaPreview = {
              id: 0,
              kind: 'image',
              sticker: true,
              width: w,
              height: h,
              duration: null,
              url: URL.createObjectURL(blob),
              filename: fname,
              bytes: blob.size,
            };
            sentAsImage = true;
          }
        }
      } catch {
        /* 退回文本 token */
      }
    }
    if (!sentAsImage) content = { msgtype: 'm.text', body };
  }

  if (opts.replyTo) {
    const target = s.idToEv.get(opts.replyTo);
    if (target) content.relates_to = { 'm.in_reply_to': { event_id: target } };
  }
  if (opts.mentions && opts.mentions.length) {
    // 本站在册账号走 idToMxid；远端成员（友站的人）没有 accounts 行，
    // 用 mxid 哈希反查大厅成员，补进映射表（idForMxid 同一套算法）
    const mxids: string[] = [];
    for (const id of opts.mentions) {
      let mxid = s.idToMxid.get(id) || '';
      if (!mxid) {
        for (const m of s.room.getMembers() || []) {
          const uid = m && m.userId ? String(m.userId) : '';
          if (uid && hashMxid(uid) === id) {
            mxid = uid;
            s.idToMxid.set(id, uid);
            break;
          }
        }
      }
      if (mxid) mxids.push(mxid);
    }
    if (mxids.length) content['m.mentions'] = { user_ids: Array.from(new Set(mxids)) };
  }

  try {
    const res = await s.client.sendEvent(s.roomId, 'm.room.message', content);
    const eventId = String(res?.event_id || '');
    if (!eventId) return { ok: false, reason: 'error', message: '这条没能发出去，稍后再试' };
    const ts = Date.now();
    if (opts.mediaId && pending) s.pendingMedia.delete(opts.mediaId);
    const msg = pseudoMessage(s, eventId, content, ts, mediaPreview);
    // 让下一轮 poll 拿到服务端的正式事件（同 event_id、同数字 id，合并时覆盖）
    s.evToId.set(eventId, msg.id);
    s.idToEv.set(msg.id, eventId);
    s.dirty.add(msg.id);
    return { ok: true, message: msg, screened: false };
  } catch (e) {
    const m = mapSendError(e);
    return { ok: false, reason: m.reason, message: m.message };
  }
}

/* ───────────────────────────── 公开：投票（MSC3381） ───────────────────────────── */

/**
 * 发起投票。用 MSC3381 的不稳定前缀（Element 等客户端目前认这个；读的时候稳定/不稳定都认）。
 * 返回的伪消息直接进消息流，不用等下一轮同步。
 */
export async function createPoll(
  question: string,
  options: string[],
  multi = false,
): Promise<{ ok: true; message: ChatMessage } | { ok: false; message: string }> {
  const s = await ensureSession();
  if (!s) return { ok: false, message: '先登录或访客加入' };
  const q = question.trim().slice(0, 200);
  const opts = options.map((x) => x.trim()).filter(Boolean).slice(0, 10);
  if (!q) return { ok: false, message: '写个投票问题吧' };
  if (opts.length < 2) return { ok: false, message: '至少要有两个选项' };
  const payload = {
    question: { msgtype: 'm.text', body: q },
    kind: 'org.matrix.msc3381.poll.disclosed',
    max_selections: multi ? Math.min(opts.length, 10) : 1,
    answers: opts.map((text, i) => ({
      id: `opt${i + 1}`,
      'org.matrix.msc3381.poll.answer': { msgtype: 'm.text', body: text },
    })),
  };
  try {
    const res = await s.client.sendEvent(s.roomId, 'org.matrix.msc3381.poll.start', {
      'org.matrix.msc3381.poll.start': payload,
    });
    const eventId = String(res?.event_id || '');
    if (!eventId) return { ok: false, message: '投票没发出去，稍后再试' };
    const ts = Date.now();
    const parsed: ParsedPoll = {
      question: q,
      options: opts.map((text, i) => ({ id: `opt${i + 1}`, text })),
      maxSelections: payload.max_selections,
    };
    s.pollDefs.set(eventId, parsed);
    const msg = pseudoMessage(s, eventId, { msgtype: 'm.text', body: '' }, ts, null);
    msg.poll = buildPollInfo(s, eventId, parsed, true);
    s.dirty.add(msg.id);
    return { ok: true, message: msg };
  } catch (e: any) {
    const m = mapSendError(e);
    return { ok: false, message: m.message };
  }
}

/** 投票 / 改票 / 取消投票（传空数组）；返回最新统计 */
export async function votePoll(
  id: number,
  optionIds: string[],
): Promise<{ ok: true; poll: PollInfo } | { ok: false; message: string }> {
  const s = await ensureSession();
  if (!s) return { ok: false, message: '先登录或访客加入' };
  const eid = s.idToEv.get(id);
  if (!eid) return { ok: false, message: '找不到这个投票了' };
  const ev = s.evById.get(id);
  const parsed = s.pollDefs.get(eid) || (ev ? parsePollStart(ev.getContent() || {}) : null);
  if (!parsed) return { ok: false, message: '这个投票读不出来了' };
  if (s.pollsEnded.has(eid)) return { ok: false, message: '投票已经结束了' };
  const valid = new Set(parsed.options.map((o) => o.id));
  const answers = Array.from(new Set(optionIds.filter((x) => valid.has(x)))).slice(0, parsed.maxSelections);
  try {
    await s.client.sendEvent(s.roomId, 'org.matrix.msc3381.poll.response', {
      'org.matrix.msc3381.poll.response': { answers },
      'm.relates_to': { rel_type: 'm.reference', event_id: eid },
    });
    setPollResponse(s, eid, s.userId, answers);
    s.msgCache.delete(id);
    s.dirty.add(id);
    const canEnd = ev ? ev.getSender() === s.userId || Boolean(s.me.admin) : true;
    return { ok: true, poll: buildPollInfo(s, eid, parsed, canEnd) };
  } catch (e: any) {
    const m = mapSendError(e);
    return { ok: false, message: m.message };
  }
}

/** 结束投票（发起人或站长；Matrix 侧不校验权限，前端按钮也只给他们看） */
export async function endPoll(id: number): Promise<{ ok: true; poll: PollInfo } | { ok: false; message: string }> {
  const s = await ensureSession();
  if (!s) return { ok: false, message: '先登录或访客加入' };
  const eid = s.idToEv.get(id);
  if (!eid) return { ok: false, message: '找不到这个投票了' };
  const ev = s.evById.get(id);
  const parsed = s.pollDefs.get(eid) || (ev ? parsePollStart(ev.getContent() || {}) : null);
  if (!parsed) return { ok: false, message: '这个投票读不出来了' };
  try {
    await s.client.sendEvent(s.roomId, 'org.matrix.msc3381.poll.end', {
      'org.matrix.msc3381.poll.end': {},
      'm.relates_to': { rel_type: 'm.reference', event_id: eid },
    });
    s.pollsEnded.add(eid);
    s.msgCache.delete(id);
    s.dirty.add(id);
    return { ok: true, poll: buildPollInfo(s, eid, parsed, true) };
  } catch (e: any) {
    const m = mapSendError(e);
    return { ok: false, message: m.message };
  }
}

/* ───────────────────────────── 公开：编辑 / 撤回 / 回应 / 举报 / 置顶 ───────────────────────────── */

export async function edit(id: number, body: string): Promise<EditResult> {
  const s = await ensureSession();
  if (!s) return { ok: false, message: '先登录或访客加入' };
  const eid = s.idToEv.get(id);
  if (!eid) return { ok: false, message: '找不到这条消息了' };
  const text = body.trim();
  if (!text) return { ok: false, message: '改完不能是空的' };
  const content = {
    msgtype: 'm.text',
    body: `* ${text}`,
    'm.new_content': { msgtype: 'm.text', body: text },
    'm.relates_to': { rel_type: 'm.replace', event_id: eid },
  };
  try {
    await s.client.sendEvent(s.roomId, 'm.room.message', content);
    const ts = Date.now();
    s.edited.set(eid, { body: text, ts });
    s.dirty.add(id);
    return { ok: true, body: text, editedAt: new Date(ts).toISOString() };
  } catch (e) {
    const m = mapSendError(e);
    return { ok: false, message: m.message };
  }
}

export async function recall(id: number): Promise<{ ok: true } | { ok: false; message: string }> {
  const s = await ensureSession();
  if (!s) return { ok: false, message: '先登录或访客加入' };
  const eid = s.idToEv.get(id);
  if (!eid) return { ok: false, message: '找不到这条消息了' };
  try {
    await s.client.redactEvent(s.roomId, eid);
    s.redacted.add(eid);
    s.dirty.add(id);
    return { ok: true };
  } catch (e) {
    const m = mapSendError(e);
    return { ok: false, message: m.message || '没能撤回，稍后再试' };
  }
}

export async function react(
  id: number,
  emoji: string,
): Promise<{ ok: true; reactions: Reaction[] } | { ok: false; message: string }> {
  const s = await ensureSession();
  if (!s) return { ok: false, message: '先登录或访客加入' };
  const eid = s.idToEv.get(id);
  if (!eid) return { ok: false, message: '找不到这条消息了' };
  const mine = s.reactions.get(eid)?.get(emoji)?.get(s.userId);
  try {
    if (mine) {
      await s.client.redactEvent(s.roomId, mine);
      const byKey = s.reactions.get(eid);
      const bySender = byKey?.get(emoji);
      if (bySender) bySender.delete(s.userId);
      if (byKey && bySender && !bySender.size) byKey.delete(emoji);
      if (byKey && !byKey.size) s.reactions.delete(eid);
    } else {
      const res = await s.client.sendEvent(s.roomId, 'm.reaction', {
        'm.relates_to': { rel_type: 'm.annotation', event_id: eid, key: emoji },
        body: emoji,
      });
      const rid = String(res?.event_id || '');
      if (rid) {
        let byKey = s.reactions.get(eid);
        if (!byKey) {
          byKey = new Map();
          s.reactions.set(eid, byKey);
        }
        let bySender = byKey.get(emoji);
        if (!bySender) {
          bySender = new Map();
          byKey.set(emoji, bySender);
        }
        bySender.set(s.userId, rid);
      }
    }
    s.dirty.add(id);
    return { ok: true, reactions: reactionsOf(s, eid) };
  } catch (e) {
    const m = mapSendError(e);
    return { ok: false, message: m.message || '没能回应，稍后再试' };
  }
}

const REPORT_LABELS: Record<string, string> = {
  spam: '广告 / 刷屏',
  abuse: '骂人 / 攻击',
  porn: '色情低俗',
  illegal: '违法内容',
  privacy: '泄露隐私',
  other: '其他',
};

export async function report(id: number, reason: string): Promise<ReportResult> {
  const s = await ensureSession();
  if (!s) return { ok: false, message: '先登录或访客加入' };
  const eid = s.idToEv.get(id);
  if (!eid) return { ok: false, message: '找不到这条消息了' };
  const label = REPORT_LABELS[reason] || reason || '其他';
  try {
    const res = await fetch(
      `${s.baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(s.roomId)}/report/${encodeURIComponent(eid)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: `长亭举报：${label}`, score: -100 }),
      },
    );
    if (!res.ok) return { ok: false, message: '没报上去，稍后再试' };
    return { ok: true, message: '交到站长那儿了，谢谢你把这件事说出来' };
  } catch {
    return { ok: false, message: '网络不稳，再试一次' };
  }
}

export async function setPin(
  id: number | null,
  on?: boolean,
): Promise<{ ok: boolean; pin?: PinInfo | null; pins?: PinInfo[]; message?: string }> {
  const s = await ensureSession();
  if (!s) return { ok: false, message: '先登录或访客加入' };
  syncPins(s);
  let eid: string | null = null;
  if (id !== null) {
    eid = s.idToEv.get(id) || null;
    if (!eid) return { ok: false, message: '找不到这条消息了' };
  }
  // 大厅的置顶列表是多站共用的：置顶 = 追加一条，取消 = 只删这一条，别把友站置顶刷掉
  const cur = [...s.pins];
  let next: string[];
  if (id === null) {
    next = [];
  } else {
    const has = cur.includes(eid!);
    const wantOn = on ?? !has;
    if (wantOn && !has) next = [eid!, ...cur].slice(0, 8);
    else if (!wantOn) next = cur.filter((x) => x !== eid);
    else next = cur;
  }
  try {
    await s.client.sendStateEvent(s.roomId, 'm.room.pinned_events', { pinned: next }, '');
    s.pins = next;
    const pins = await resolvePins(s);
    return { ok: true, pin: pins[0] ?? null, pins };
  } catch (e: any) {
    const code = String(e?.errcode || e?.data?.errcode || '');
    if (code === 'M_FORBIDDEN') return { ok: false, message: '只有管理员可以置顶' };
    return { ok: false, message: '没置顶成，稍后再试' };
  }
}

/* ───────────────────────────── 公开：输入中 / 已读 / 搜索 ───────────────────────────── */

export async function typing(): Promise<void> {
  const s = await ensureSession();
  if (!s) return;
  try {
    await s.client.sendTyping(s.roomId, true, 6000);
  } catch {
    /* 静默 */
  }
}

export async function markRead(lastId: number): Promise<void> {
  if (lastId <= 0) return;
  const s = await ensureSession();
  if (!s) return;
  const eid = s.idToEv.get(lastId);
  if (!eid || eid === s.sentReadFor) return;
  s.sentReadFor = eid;
  s.lastReadId = Math.max(s.lastReadId, lastId);
  try {
    await s.client.setRoomReadMarkers(s.roomId, eid);
  } catch {
    /* 下次有新消息再试 */
    s.sentReadFor = '';
  }
}

export async function search(q: string): Promise<SearchHit[]> {
  const query = q.trim();
  if (query.length < 2) return [];
  const s = await ensureSession();
  if (!s) return [];

  const hits: SearchHit[] = [];
  const seen = new Set<number>();
  const add = (h: SearchHit) => {
    if (seen.has(h.id)) return;
    seen.add(h.id);
    hits.push(h);
  };

  // ① Synapse 服务端搜索：英文 / 空格分词的关键词能搜到全部历史；
  //    Synapse 的 Postgres 全文检索不分词中文，所以中文长句里搜子串它是搜不到的。
  try {
    const res = await fetch(`${s.baseUrl}/_matrix/client/v3/search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        search_categories: {
          room_events: {
            search_term: query,
            filter: { rooms: [s.roomId] },
          },
        },
      }),
    });
    if (res.ok) {
      const data = (await res.json()) as any;
      const raw = data?.search_categories?.room_events?.results || [];
      for (const r of raw) {
        const ev = r?.result;
        if (!ev || ev.type !== 'm.room.message') continue;
        const c = ev.content || {};
        const rel = c['m.relates_to'];
        if (rel && rel.rel_type === 'm.replace') continue;
        if (typeof c.body !== 'string' || !c.body.trim()) continue;
        const eventId = String(ev.event_id || '');
        const ts = Number(ev.origin_server_ts) || Date.now();
        const id = numIdFor(s, eventId, ts);
        const sender = String(ev.sender || '');
        const author = authorOf(s, sender);
        const legacyHit = parseLegacyHeader(c.body);
        if (legacyHit.name) author.name = legacyHit.name;
        add({
          id,
          authorId: author.id,
          name: author.name,
          avatar: author.avatar,
          body: legacyHit.body,
          at: new Date(ts).toISOString(),
          recalled: false,
          mine: sender === s.userId,
        });
      }
    }
  } catch {
    /* 服务端搜索挂了还有下面的本地搜索 */
  }

  // ② 本地已加载的时间线做子串匹配 —— 中文搜索靠它；也可以原文命中
  try {
    await s.room.loadMembersIfNeeded().catch(() => undefined);
    const all = await buildMessagesFromTimeline(s);
    const low = query.toLowerCase();
    for (const m of all) {
      if (m.status !== 'visible') continue;
      if (!m.body.toLowerCase().includes(low)) continue;
      add({
        id: m.id,
        authorId: m.authorId,
        name: m.name,
        avatar: m.avatar,
        body: m.body,
        at: m.at,
        recalled: false,
        mine: m.mine,
      });
    }
  } catch {
    /* 忽略 */
  }

  // 时间新的靠前
  hits.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  return hits.slice(0, 40);
}

/* ───────────────────────────── 公开：名册 / 在线 / 屏蔽 / 访客 ───────────────────────────── */

export async function fetchWho(): Promise<WhoResult> {
  const empty: WhoResult = {
    members: [],
    people: [],
    blocks: [],
    remote: { members: 0, online: 0, people: [], all: [] },
  };
  const s = await ensureSession();
  if (!s) return empty;
  await refreshRoster(s);
  try {
    // 成员表可能还在后台拉：最多等 1.2 秒就先画（先显示已有/部分名单，下次刷新补齐），
    // 不为了 151 个人的头像把整页拖在骨架屏里
    await Promise.race([
      s.room.loadMembersIfNeeded(),
      new Promise((resolve) => window.setTimeout(resolve, 1200)),
    ]);
  } catch {
    /* 忽略 */
  }

  const accounts = s.accounts;
  const people: ChatMember[] = accounts.map((a) => accountToMember(s, a));
  const members: ChatMember[] = people.filter((m) => m.online);
  if (!members.some((m) => m.id === s.me.id) && accounts.some((a) => a.mxid === s.userId)) {
    // ensureSession 保证自己已被 sync 标记在线，这里兜一层
    const self = people.find((m) => m.mxid === s.userId);
    if (self && !members.some((m) => m.id === self.id)) {
      self.online = true;
      members.unshift(self);
    }
  }

  const joined: any[] = (s.room.getMembers() || []).filter((m: any) => m && m.membership === 'join');
  const all: LobbyUser[] = joined.map((m: any) => {
    const mxid = String(m.userId || '');
    const acct = accounts.find((a) => a.mxid === mxid);
    return {
      // 顺手把 id→mxid 记进 idToMxid：@ 提及远端成员时 send() 要用它拼 m.mentions
      id: idForMxid(s, mxid),
      mxid,
      name: (acct && acct.name) || m.name || m.rawDisplayName || localpartOf(mxid),
      avatar: acct ? acct.avatar : avatarUrlOfMxid(mxid),
      site: siteOfMxid(s, mxid),
      presence: presenceOf(s, mxid),
    };
  });
  const rank: Record<PresenceStatus, number> = { online: 0, away: 1, offline: 2 };
  all.sort((a, b) => rank[a.presence] - rank[b.presence] || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  const online = all.filter((u) => u.presence === 'online');
  s.onlineCount = online.length;

  return {
    guest: s.guest,
    members,
    people,
    blocks: blocksOf(s),
    peers: s.peers,
    remote: {
      members: s.room.getJoinedMemberCount ? s.room.getJoinedMemberCount() || all.length : all.length,
      online: online.length,
      people: online,
      all,
    },
  };
}

export async function changeGuestSession(input?: { name: string; email: string }): Promise<string> {
  try {
    const res = await fetch(BASE + '/chat/guest', {
      method: input ? 'POST' : 'DELETE',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: input && JSON.stringify(input),
      signal: AbortSignal.timeout(12000),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
    if (res.ok && data.ok) {
      resetChatSession();
      return '';
    }
    return data.message || '操作失败，请再试一次。';
  } catch {
    return '连接失败，请稍后重试。';
  }
}

export async function setBlock(id: number, on: boolean): Promise<BlockResult> {
  const s = await ensureSession();
  if (!s) return { ok: false, reason: 'login', message: '先登录或访客加入' };
  let mxid = s.idToMxid.get(id) || '';
  if (!mxid) {
    const acct = s.accounts.find((a) => a.id === id);
    if (acct) mxid = acct.mxid;
  }
  if (!mxid) return { ok: false, reason: 'not_found', message: '找不到这个人了' };
  try {
    const cur = new Set<string>(await s.client.getIgnoredUsers());
    if (on) cur.add(mxid);
    else cur.delete(mxid);
    await s.client.setIgnoredUsers(Array.from(cur));
    s.ignored = cur;
    s.msgCache.clear();
    s.ignoredAt = Date.now();
    return { ok: true, blocked: on, blocks: blocksOf(s) };
  } catch {
    return { ok: false, reason: 'network', message: '网好像断了一下，再试一次' };
  }
}

/**
 * 离线推送（Web Push）。
 *
 * 旧实现走自研的 sw.js + VAPID + chat_push_subs；底层换成 Matrix 之后，
 * 页面关掉还能收推送需要推网关（Sygnal）—— 目前没上，所以这里直接返回 false，
 * 界面会提示「桌面提醒已开启，离线推送未开通，请保留长亭页面」。页面开着时的
 * 桌面通知仍由 ChatRoom 的 fireNotify 负责，照常可用。
 */
export async function setPushSubscription(_on: boolean): Promise<boolean> {
  return false;
}

/**
 * 导出当前已加载的消息为 CSV（data URL）。
 *
 * 旧版是从 worker 的 /api/chat/export 下载整段历史；换成 Matrix 之后，
 * 数据在 Synapse 里、前端只持有已加载的时间线，所以这里导出当前屏幕能看到的
 * 这段（含自己与别人），够用且诚实。
 */
export function exportCsvDataUrl(messages: ChatMessage[]): string {
  const esc = (v: string) => `"${v.replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
  const lines = ['时间,昵称,内容'];
  for (const m of messages) {
    if (m.status !== 'visible') continue;
    const time = new Date(m.at).toISOString().replace('T', ' ').slice(0, 19);
    lines.push([esc(time), esc(m.name), esc(m.body || (m.media ? `[${m.media.kind}]` : ''))].join(','));
  }
  return `data:text/csv;charset=utf-8,\uFEFF${encodeURIComponent(lines.join('\n'))}`;
}

/** 兼容旧导出（部分组件可能引用类型） */
export type { MatrixEvent };
