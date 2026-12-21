import { WORKER_BASE as BASE } from './workerBase';

/**
 * 长亭 · 数据层
 *
 * 接口在 `/api/chat/*`（nginx 的 /api/ 去前缀转给 Worker）。同源、cookie 自动带，
 * 所以这里和 `postComments.ts` 一样不手动读 `q_sess`。
 *
 * 和评论数据层最大的不同：**这里是「流」，不是「楼」**。
 *   · history 取一页，poll 取增量
 *   · poll 除了新消息，还要带 `recalled`（被别人撤回/删掉的 id）——
 *     只推增量的话，一条消息被撤回后前端永远不知道，会一直挂在屏幕上
 */

/**
 * 一条消息上的表情回应汇总。
 *
 * 大厅那边点的也算进来（`remote`），但两边的 key 未必是同一套：
 * 本地是 `:key`（我们三套表情包的 key），Matrix 那边可能是 Unicode（🔥）
 * 也可能是对方站的自定义 token。前端遇到不认识的 key 直接显示字符本身。
 */
export interface Reaction {
  /** 表情 key，或 Matrix 那边的原始 key（可能是 Unicode） */
  emoji: string;
  n: number;
  /** 我自己点没点 */
  mine: boolean;
  /** 只有大厅那边点过（本地没人点）—— 不能在我们的面板里取消 */
  remote?: boolean;
}

/** 被引用的那条（只带摘要，不带全文） */
export interface Quote {
  id: number;
  name: string;
  excerpt: string;
}

/** 图片 / 视频的元信息 */
export interface ChatMedia {
  id: number;
  /** audio = 语音消息（录音上传），duration 是秒数 */
  kind: 'image' | 'video' | 'file' | 'audio';
  width: number | null;
  height: number | null;
  duration: number | null;
  /** 非空 = 图在 R2（走 CDN 一年缓存）；空 = 早期存在库里的，走 `/api/chat/media/:id` */
  url: string | null;
  /** 只有 kind='file' 才有：原始文件名，下载卡片显示它 */
  filename?: string | null;
  /** 字节数（文件卡片显示大小）；老数据可能没有 */
  bytes?: number | null;
}

/** 库里老数据的地址（R2 的图不走这里） */
export function mediaUrl(id: number): string {
  return `${BASE}/chat/media/${id}`;
}

/** 取真正该用的地址：优先 R2，兜底走 worker */
export function mediaSrc(m: ChatMedia): string {
  return m.url || mediaUrl(m.id);
}

/** 链接预览（服务端抓的 OG，抓不到就是 null） */
export interface LinkPreview {
  url: string;
  title: string;
  description: string;
  image: string;
  /** 站点名（og:site_name，缺省是域名） */
  site: string;
}

export interface ChatMessage {
  id: number;
  /**
   * 作者账号 id（跨站消息是 0）。
   *
   * 前端「当场屏蔽」要靠它把这个人已经加载的消息立刻滤掉；按名字匹配会误伤重名，
   * 而且对方一改名就对不上了。
   */
  authorId: number;
  name: string;
  avatar: string;
  /** 站点地址（本地的取账号档案，跨站的取来源站） */
  site: string;
  /** 站长标 */
  admin: boolean;
  body: string;
  /** ISO 字符串 */
  at: string;
  /**
   * pending  = 审核中，只有自己看得见
   * recalled = 作者自己撤回，留一行提示
   * deleted  = 站长在后台收走，留一行提示
   * removed  = AI 判定违规自动收起来（不是删），留一行提示，后台可恢复
   */
  status: 'visible' | 'pending' | 'recalled' | 'deleted' | 'removed';
  mine: boolean;
  origin: 'local' | 'remote';
  reactions: Reaction[];
  /** 这条在回哪一条（null = 不是回复） */
  quote: Quote | null;
  /** 这条 @ 了我 */
  mentionedMe: boolean;
  /** 最后一次编辑时间（ISO）；null = 没改过 */
  editedAt: string | null;
  /** 图片 / 视频 / 语音（null = 纯文字） */
  media: ChatMedia | null;
  /** 正文里第一个链接的预览卡片（null = 没有链接，或没抓到） */
  link: LinkPreview | null;
}

export interface ChatPage {
  messages: ChatMessage[];
  hasMore: boolean;
  nextBefore: number;
  /** 我上次读到哪条（0 = 没读过） */
  lastRead: number;
  online: number;
  signedIn: boolean;
  /** 当前置顶 */
  pin: PinInfo | null;
}

export interface PollResult {
  messages: ChatMessage[];
  /** 作者撤回 / 站长收走的 id（前端摘成占位） */
  recalled: number[];
  /** AI 判定后收起来的 id（和 recalled 分开：占位文案不一样） */
  removed: number[];
  online: number;
  signedIn: boolean;
  /** 正在打字的人的名字（不含自己） */
  typing: string[];
  /** 我最新一条消息被多少人读到了；null = 我还没发过言 */
  reads: { id: number; n: number; names: string[] } | null;
  /** 当前置顶（每次 poll 都带，站长一改所有人两秒内看见） */
  pin: PinInfo | null;
}

/** 置顶条（没有就是 null） */
export interface PinInfo {
  id: number;
  name: string;
  excerpt: string;
  at: string;
}

const TIMEOUT_POLL = 10_000;
const TIMEOUT_SEND = 15_000;

/** 置顶体解析：字段缺一个就当没有，别让半截数据把横幅画坏 */
function asPin(raw: unknown): PinInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = Number(r.id);
  if (!Number.isFinite(id) || id <= 0) return null;
  return {
    id,
    name: String(r.name ?? ''),
    excerpt: String(r.excerpt ?? ''),
    at: String(r.at ?? ''),
  };
}

function asMessage(raw: unknown): ChatMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = Number(r.id);
  if (!Number.isFinite(id) || id <= 0) return null;
  /**
   * 状态映射。
   *
   * ⚠️ `deleted` 与 `removed` 都必须单独认出来：后端把 status 改掉之后，
   * 这里若不认就会落进 'visible' —— 删了个寂寞，正文照常显示
   * （deleted = 站长收走，removed = AI 判违规自动收起）。
   */
  const status =
    r.status === 'pending'
      ? 'pending'
      : r.status === 'recalled'
        ? 'recalled'
        : r.status === 'deleted'
          ? 'deleted'
          : r.status === 'removed'
            ? 'removed'
            : 'visible';
  return {
    id,
    /** 作者账号 id；跨站消息是 0（屏蔽只对本站账号生效） */
    authorId: Number(r.authorId) || 0,
    name: String(r.name ?? ''),
    avatar: String(r.avatar ?? ''),
    site: String(r.site ?? ''),
    admin: Boolean(r.admin),
    body: String(r.body ?? ''),
    at: String(r.at ?? ''),
    status,
    mine: Boolean(r.mine),
    origin: r.origin === 'remote' ? 'remote' : 'local',
    reactions: Array.isArray(r.reactions)
      ? (r.reactions as Array<Record<string, unknown>>)
          .map((x) => ({
            emoji: String(x.emoji ?? ''),
            n: Number(x.n) || 0,
            mine: Boolean(x.mine),
            // 大厅那边点的：只展示、不可点（服务端在 loadReactions 里标的）
            remote: Boolean(x.remote),
          }))
          .filter((x) => x.emoji && x.n > 0)
      : [],
    quote:
      r.quote && typeof r.quote === 'object'
        ? {
            id: Number((r.quote as Record<string, unknown>).id) || 0,
            name: String((r.quote as Record<string, unknown>).name ?? ''),
            excerpt: String((r.quote as Record<string, unknown>).excerpt ?? ''),
          }
        : null,
    mentionedMe: Boolean(r.mentionedMe),
    editedAt: typeof r.editedAt === 'string' && r.editedAt ? r.editedAt : null,
    link:
      r.link && typeof r.link === 'object'
        ? (() => {
            const ll = r.link as Record<string, unknown>;
            const url = typeof ll.url === 'string' ? ll.url : '';
            if (!url) return null;
            return {
              url,
              title: String(ll.title ?? ''),
              description: String(ll.description ?? ''),
              image: String(ll.image ?? ''),
              site: String(ll.site ?? ''),
            };
          })()
        : null,
    media:
      r.media && typeof r.media === 'object'
        ? (() => {
            const mm = r.media as Record<string, unknown>;
            const id = Number(mm.id);
            if (!id) return null;
            return {
              id,
              /**
               * 四种 kind 都要显式认。兜底成 image 是最像的默认值（图最多），
               * 但它会把新加的语音也吃进去 —— 一条语音会渲染成一张指向音频的 `<img>`。
               */
              kind:
                mm.kind === 'video'
                  ? ('video' as const)
                  : mm.kind === 'audio'
                    ? ('audio' as const)
                    : mm.kind === 'file'
                      ? ('file' as const)
                      : ('image' as const),
              width: Number(mm.width) || null,
              height: Number(mm.height) || null,
              duration: Number(mm.duration) || null,
              url: typeof mm.url === 'string' && mm.url ? mm.url : null,
              filename: typeof mm.filename === 'string' && mm.filename ? mm.filename : null,
              bytes: Number(mm.bytes) || null,
            };
          })()
        : null,
  };
}

export async function loadHistory(opts: { before?: number; limit?: number } = {}): Promise<ChatPage> {
  const qs = new URLSearchParams();
  if (opts.before) qs.set('before', String(opts.before));
  if (opts.limit) qs.set('limit', String(opts.limit));

  const res = await fetch(`${BASE}/chat/history?${qs}`, {
    headers: { accept: 'application/json' },
    credentials: 'include',
    signal: AbortSignal.timeout(TIMEOUT_POLL),
  });
  if (!res.ok) throw new Error(`history ${res.status}`);

  const data = (await res.json()) as {
    messages?: unknown[];
    hasMore?: boolean;
    nextBefore?: number;
    lastRead?: number;
    online?: number;
    pin?: unknown;
    auth?: { signedIn?: boolean };
  };

  return {
    messages: (Array.isArray(data.messages) ? data.messages : [])
      .map(asMessage)
      .filter((m): m is ChatMessage => Boolean(m)),
    hasMore: Boolean(data.hasMore),
    nextBefore: Number(data.nextBefore) || 0,
    lastRead: Number(data.lastRead) || 0,
    online: Number(data.online) || 0,
    signedIn: Boolean(data.auth?.signedIn),
    pin: asPin(data.pin),
  };
}

export async function poll(after: number): Promise<PollResult> {
  const res = await fetch(`${BASE}/chat/poll?after=${after}`, {
    headers: { accept: 'application/json' },
    credentials: 'include',
    signal: AbortSignal.timeout(TIMEOUT_POLL),
  });
  if (!res.ok) throw new Error(`poll ${res.status}`);

  const data = (await res.json()) as {
    messages?: unknown[];
    recalled?: unknown[];
    removed?: unknown[];
    online?: number;
    typing?: unknown[];
    reads?: { id?: unknown; n?: unknown; names?: unknown[] } | null;
    pin?: unknown;
    auth?: { signedIn?: boolean };
  };

  return {
    messages: (Array.isArray(data.messages) ? data.messages : [])
      .map(asMessage)
      .filter((m): m is ChatMessage => Boolean(m)),
    recalled: (Array.isArray(data.recalled) ? data.recalled : [])
      .map((x) => Number(x))
      .filter((n) => Number.isFinite(n) && n > 0),
    removed: (Array.isArray(data.removed) ? data.removed : [])
      .map((x) => Number(x))
      .filter((n) => Number.isFinite(n) && n > 0)
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n > 0),
    online: Number(data.online) || 0,
    signedIn: Boolean(data.auth?.signedIn),
    pin: asPin(data.pin),
    typing: (Array.isArray(data.typing) ? data.typing : [])
      .map((s) => String(s ?? ''))
      .filter(Boolean)
      .slice(0, 5),
    reads:
      data.reads && Number(data.reads.id) > 0
        ? {
            id: Number(data.reads.id),
            n: Number(data.reads.n) || 0,
            names: (Array.isArray(data.reads.names) ? data.reads.names : [])
              .map((s2) => String(s2 ?? ''))
              .filter(Boolean)
              .slice(0, 5),
          }
        : null,
  };
}

export type SendResult =
  | { ok: true; message: ChatMessage; screened: boolean }
  | { ok: false; reason: 'login' | 'limited' | 'screened' | 'banned' | 'error'; message: string };

export async function send(
  body: string,
  opts: { replyTo?: number; mentions?: number[]; mediaId?: number } = {},
): Promise<SendResult> {
  try {
    const res = await fetch(`${BASE}/chat/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body,
        replyTo: opts.replyTo ?? 0,
        mentions: opts.mentions ?? [],
        mediaId: opts.mediaId ?? 0,
      }),
      credentials: 'include',
      // 带图的消息要先把图传完才发，给足时间
      signal: AbortSignal.timeout(opts.mediaId ? 30_000 : TIMEOUT_SEND),
    });
    const data = (await res.json().catch(() => ({}))) as {
      message?: unknown;
      screened?: boolean;
      reason?: string;
      // 两种形状：成功时 message 是对象，失败时 message 是字符串
      error?: string;
    };

    if (res.ok) {
      const m = asMessage(data.message);
      if (m) return { ok: true, message: m, screened: Boolean(data.screened) };
      return { ok: false, reason: 'error', message: '这条没能发出去，稍后再试' };
    }

    const text =
      typeof data.message === 'string'
        ? data.message
        : typeof data.error === 'string'
          ? data.error
          : '这条没能发出去，稍后再试';

    if (res.status === 401) return { ok: false, reason: 'login', message: text };
    if (res.status === 429) return { ok: false, reason: 'limited', message: text };
    // 被封了：后端 403 + reason:'banned'，文案里带剩余分钟
    if (res.status === 403 && data.reason === 'banned') return { ok: false, reason: 'banned', message: text };
    // 200 + ok:false + reason:'screened' 走的是上面分支；这里兜的是 400 的 too_long 等
    if (data.reason === 'screened') return { ok: false, reason: 'screened', message: text };
    return { ok: false, reason: 'error', message: text };
  } catch {
    return { ok: false, reason: 'error', message: '网络好像不太顺，稍后再试一次' };
  }
}

export async function recall(id: number): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const res = await fetch(`${BASE}/chat/${id}/recall`, {
      method: 'POST',
      credentials: 'include',
      signal: AbortSignal.timeout(TIMEOUT_POLL),
    });
    if (res.ok) return { ok: true };
    const data = (await res.json().catch(() => ({}))) as { message?: string };
    return { ok: false, message: data.message || '没能撤回，稍后再试' };
  } catch {
    return { ok: false, message: '网络好像不太顺，稍后再试一次' };
  }
}

export type UploadResult = { ok: true; media: ChatMedia } | { ok: false; message: string };

/**
 * 上传图片 / 视频。
 *
 * 走 data URL 而不是 multipart：前端本来就要用 canvas 压图（压完拿到 data URL），
 * 再转一次 Blob 纯属绕路。服务端会自己校验 mime 和大小 —— 客户端的限制永远可绕过。
 */
/**
 * data URL 里的 mime 收敛成「容器类型」。
 *
 * MediaRecorder 产出的 Blob 类型带编码参数（`audio/webm;codecs=opus`），
 * 原样塞进 data URL 后，后端的白名单和扩展名映射都认不出它。
 * 编码参数不影响播放（容器里自带），剥掉只有好处。
 */
function normalizeMime(dataUrl: string): string {
  return dataUrl.replace(/^data:([^;,]+)((?:;[^;,]+)*);base64,/i, (_all, mime: string) => `data:${mime};base64,`);
}

export async function uploadMedia(
  dataUrl: string,
  meta: { width?: number; height?: number; duration?: number; filename?: string } = {},
): Promise<UploadResult> {
  try {
    const res = await fetch(`${BASE}/chat/media`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        data: normalizeMime(dataUrl),
        width: meta.width,
        height: meta.height,
        duration: meta.duration,
        filename: meta.filename,
      }),
      credentials: 'include',
      // 5MB 的视频在慢网络上要传一会儿
      signal: AbortSignal.timeout(120_000),
    });
    const data = (await res.json().catch(() => ({}))) as { media?: ChatMedia; message?: string };
    if (res.ok && data.media) return { ok: true, media: data.media };
    return { ok: false, message: data.message || '没能传上去，稍后再试' };
  } catch {
    return { ok: false, message: '网络好像不太顺，稍后再试一次' };
  }
}

/** 报告「正在输入」。失败无声 —— 这个信息可有可无，不该弹任何东西 */
export async function typing(): Promise<void> {
  try {
    await fetch(`${BASE}/chat/typing`, {
      method: 'POST',
      credentials: 'include',
      signal: AbortSignal.timeout(4000),
      keepalive: true,
    });
  } catch {
    /* 静默 */
  }
}

export interface SearchHit {
  id: number;
  /** 作者账号 id（跨站消息是 0） */
  authorId: number;
  name: string;
  avatar: string;
  body: string;
  at: string;
  recalled: boolean;
  mine: boolean;
}

/** 搜聊天记录。至少两个字符，服务端也再判一次 */
export async function search(q: string): Promise<SearchHit[]> {
  const query = q.trim();
  if (query.length < 2) return [];
  const res = await fetch(`${BASE}/chat/search?q=${encodeURIComponent(query)}`, {
    headers: { accept: 'application/json' },
    credentials: 'include',
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`chat search ${res.status}`);
  const data = (await res.json()) as { messages?: SearchHit[] };
  return Array.isArray(data.messages) ? data.messages : [];
}

/**
 * 表情回应（再点一次取消）。
 *
 * 服务端回的是这条消息的**最新汇总**，前端直接替换，不用自己加减 ——
 * 两个人同时点的时候，本地算的数和真实值会分叉。
 */
export async function react(
  id: number,
  emoji: string,
): Promise<{ ok: true; reactions: Reaction[] } | { ok: false; message: string }> {
  try {
    const res = await fetch(`${BASE}/chat/${id}/react`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ emoji }),
      credentials: 'include',
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      reactions?: Array<Record<string, unknown>>;
      message?: string;
    };
    if (res.ok && Array.isArray(data.reactions)) {
      return {
        ok: true,
        reactions: data.reactions
          .map((x) => ({
            emoji: String(x.emoji ?? ''),
            n: Number(x.n) || 0,
            mine: Boolean(x.mine),
          }))
          .filter((x) => x.emoji && x.n > 0),
      };
    }
    return { ok: false, message: data.message || '没能回应，稍后再试' };
  } catch {
    return { ok: false, message: '网络好像不太顺，稍后再试一次' };
  }
}

/** 更新阅读游标。失败无所谓 —— 下次进来顶多是未读线位置偏一点 */
export async function markRead(lastId: number): Promise<void> {
  if (lastId <= 0) return;
  try {
    await fetch(`${BASE}/chat/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lastId }),
      credentials: 'include',
      signal: AbortSignal.timeout(5000),
      keepalive: true,
    });
  } catch {
    /* 静默 */
  }
}

// ——————————————————————————————————————————————————————————
// 在线的人
// ——————————————————————————————————————————————————————————

export interface ChatMember {
  id: number;
  name: string;
  avatar: string;
  site: string;
  /** 自己写的一句简介；空串 = 没写 */
  bio?: string;
  /** 绑定的 Matrix 账号（没建号为空）；合并本站/大厅在线名单时用来去重 */
  mxid?: string;
  admin: boolean;
  online: boolean;
  /** 最后一次在场的时间戳（毫秒）；只有「来过的人」这份名单带 */
  seen?: number;
  /** 在这间屋子里说过多少句；同上，只有 people 带 */
  posts?: number;
  /** 第一句 / 最后一句的时间戳（毫秒）；同上 */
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

/** 成员在线状态：在线 / 离开（Matrix unavailable）/ 离线 */
export type PresenceStatus = 'online' | 'away' | 'offline';

/** 大厅（Matrix 房间）里的一个人；和本站 ChatMember 不是一个体系（没有本地账号 id） */
export interface LobbyUser {
  mxid: string;
  name: string;
  avatar: string;
  /** 站点显示名（名册站名；查不到是 homeserver） */
  site: string;
  presence: PresenceStatus;
}

export interface WhoRemote {
  /** 大厅成员总数（joined_members，不是在线数） */
  members: number;
  /** 大厅此刻在线人数（presence === 'online'） */
  online: number;
  /** 仅在线（老字段，兼容缓存页面） */
  people: LobbyUser[];
  /** 全部大厅成员（含 离开/离线） */
  all: LobbyUser[];
}

/** 左栏「在线成员」的一行：本站成员 + 大厅成员合并后的统一形状 */
export interface MemberPresence {
  key: string;
  kind: 'local' | 'remote';
  name: string;
  avatar: string;
  /** 站点显示名：本站是「清吾长亭」，外站是名册站名 / homeserver */
  site: string;
  admin: boolean;
  status: PresenceStatus;
  /** 本站成员才有（大厅的人点不开本站人卡） */
  member?: ChatMember;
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
    const data = await res.json();
    return res.ok && data.ok ? '' : data.message || '操作失败，请再试一次。';
  } catch {
    return '连接失败，请稍后重试。';
  }
}

/** 侧栏 / 空间详情要的两份名单：本站在线的人 + 所有来过的人 + 大厅在线 */
export interface WhoResult {
  guest?: ChatGuest | null;
  members: ChatMember[];
  people: ChatMember[];
  /** 我屏蔽了谁（单向：只有我看不见他们） */
  blocks: BlockedUser[];
  /** 大厅（Matrix 房间）的人数与在线名单 */
  remote: WhoRemote;
  /** 互联站点：大厅里实际说过话的站（本站排第一，`home: true`） */
  peers?: ChatPeer[];
}

/**
 * 侧栏「互联站点」的一行。
 *
 * `n` 是「这个站有多少人在大厅说过话」，不是在线数 —— 文案上别写成「N 人在线」。
 */
export interface ChatPeer {
  host: string;
  /** 站名：优先取联邦名册（members.json）的 siteName，老逻辑才去抓对方 <title> */
  name?: string;
  n: number;
  home: boolean;
  /** 名册里对方自己填的图标；没有时前端退回「友链头像 → /favicon.ico」 */
  icon?: string;
  /** 点「去看看」跳哪儿（名册的 siteUrl）；没有就用 https://host */
  url?: string;
  /** 一句话简介，做 title / 提示用 */
  desc?: string;
  /** 对方填的主题色（oklch/hex），前端可选用来染色 */
  color?: string;
}

/** 屏蔽名单里的一行。比 ChatMember 轻：这些人对我而言只剩「取消屏蔽」一个动作 */
export interface BlockedUser {
  id: number;
  name: string;
  avatar: string;
  site: string;
  /** 屏蔽的时刻（毫秒） */
  at: number;
}

/**
 * 在线名单。
 *
 * 和 poll 分开：poll 2.5 秒跑一次，只该拿增量消息；名单 30 秒刷一次就够。
 * 失败了回空数组不抛错 —— 侧栏是锦上添花，不该让聊天室看起来坏了。
 *
 * ⚠️ 这里**没有**「称号 / 经验 / 累计发言」：那一套 2026-11-24 被站长否掉了，
 *    「我是谁」由前端从会话里拿（头像 + 昵称），不必服务端再算一遍。
 */
export async function fetchWho(): Promise<WhoResult> {
  const empty: WhoResult = {
    members: [],
    people: [],
    blocks: [],
    remote: { members: 0, online: 0, people: [], all: [] },
  };
  try {
    const res = await fetch(`${BASE}/chat/who`, {
      headers: { accept: 'application/json' },
      credentials: 'include',
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return empty;
    const data = (await res.json()) as {
      guest?: ChatGuest | null;
      members?: ChatMember[];
      people?: ChatMember[];
      blocks?: BlockedUser[];
      peers?: ChatPeer[];
      remote?: { members?: number; online?: number; people?: unknown[]; all?: unknown[] };
    };
    const members = Array.isArray(data.members) ? data.members : [];
    const parseLobby = (raw: unknown): LobbyUser[] =>
      (Array.isArray(raw) ? raw : [])
        .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object')
        .map((x) => ({
          mxid: String(x.mxid ?? ''),
          name: String(x.name ?? ''),
          avatar: String(x.avatar ?? ''),
          site: String(x.site ?? ''),
          presence:
            x.presence === 'away' ? ('away' as const) : x.presence === 'offline' ? ('offline' as const) : ('online' as const),
        }))
        .filter((x) => x.mxid);
    const lobbyPeople = parseLobby(data.remote?.people);
    const lobbyAll = parseLobby(data.remote?.all);
    const online = Number(data.remote?.online);
    return {
      guest: data.guest,
      members,
      // 服务端没给 people（老版本 worker / 查询失败）时退回在线名单，卡片不至于空着
      people: Array.isArray(data.people) && data.people.length ? data.people : members,
      blocks: Array.isArray(data.blocks) ? data.blocks : [],
      peers: Array.isArray(data.peers) ? data.peers : [],
      remote: {
        members: Number(data.remote?.members ?? 0) || 0,
        // 老版本 worker 不返回 online：退回列表长度，至少不把人数说成 0
        online: Number.isFinite(online) ? online : lobbyPeople.length,
        people: lobbyPeople,
        all: lobbyAll.length ? lobbyAll : lobbyPeople,
      },
    };
  } catch {
    return empty;
  }
}

// ——————————————————————————————————————————————————————————
// 屏蔽
// ——————————————————————————————————————————————————————————

export type BlockResult =
  | { ok: true; blocked: boolean; blocks: BlockedUser[] }
  | { ok: false; reason: string; message: string };

/**
 * 屏蔽 / 取消屏蔽。
 *
 * 服务端把**整份名单**一起回：前端不用再问一次，也不会出现
 * 「成员里已经没他、屏蔽名单里还有他」这种中间态。
 */
export async function setBlock(id: number, on: boolean): Promise<BlockResult> {
  try {
    const res = await fetch(`${BASE}/chat/${id}/block`, {
      method: on ? 'POST' : 'DELETE',
      headers: { accept: 'application/json' },
      credentials: 'include',
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      reason?: string;
      message?: string;
      blocks?: BlockedUser[];
    };
    if (!res.ok || !data.ok) {
      return {
        ok: false,
        reason: data.reason || 'error',
        message: data.message || '没成功，稍后再试',
      };
    }
    return { ok: true, blocked: on, blocks: Array.isArray(data.blocks) ? data.blocks : [] };
  } catch {
    return { ok: false, reason: 'network', message: '网好像断了一下，再试一次' };
  }
}

// ——————————————————————————————————————————————————————————
// 编辑 / 举报 / 置顶
// ——————————————————————————————————————————————————————————

export interface EditResult {
  ok: boolean;
  message?: string;
  body?: string;
  editedAt?: string;
}

/**
 * 改自己的话。服务端限 5 分钟、只认本人 —— 前端的按钮显示条件要和它一致，
 * 否则会出现「按钮在、点了报错」。
 */
export async function edit(id: number, body: string): Promise<EditResult> {
  try {
    const res = await fetch(`${BASE}/chat/${id}/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body }),
      credentials: 'include',
      signal: AbortSignal.timeout(TIMEOUT_SEND),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      message?: string;
      body?: string;
      editedAt?: string;
    };
    if (!res.ok || !data.ok) return { ok: false, message: data.message ?? '没改成，稍后再试' };
    return { ok: true, body: String(data.body ?? body), editedAt: String(data.editedAt ?? '') };
  } catch {
    return { ok: false, message: '网络不稳，再试一次' };
  }
}

export interface ReportResult {
  ok: boolean;
  already?: boolean;
  message?: string;
}

/** 举报一条。理由用和审核同一套五类 + other，服务端会校验 */
export async function report(id: number, reason: string): Promise<ReportResult> {
  try {
    const res = await fetch(`${BASE}/chat/${id}/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason }),
      credentials: 'include',
      signal: AbortSignal.timeout(TIMEOUT_SEND),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      already?: boolean;
      message?: string;
    };
    if (!res.ok || !data.ok) return { ok: false, message: data.message ?? '没报上去' };
    return { ok: true, already: Boolean(data.already), message: data.message };
  } catch {
    return { ok: false, message: '网络不稳，再试一次' };
  }
}

/** 置顶 / 取消置顶（只有站长能用，服务端把关） */
export async function setPin(id: number | null): Promise<{
  ok: boolean;
  pin?: PinInfo | null;
  message?: string;
}> {
  try {
    const res = await fetch(`${BASE}/chat/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageId: id ?? 0 }),
      credentials: 'include',
      signal: AbortSignal.timeout(TIMEOUT_SEND),
    });
    const data = (await res.json()) as { ok?: boolean; pin?: unknown; message?: string };
    if (!res.ok || !data.ok) return { ok: false, message: data.message ?? '没置顶成' };
    return { ok: true, pin: asPin(data.pin) };
  } catch {
    return { ok: false, message: '网络不稳，再试一次' };
  }
}

/* ───────────────────── 离线推送（Web Push） ───────────────────── */

/** base64url → 字节数组（subscribe 的 applicationServerKey 要 Uint8Array） */
function b64uToBytes(input: string): Uint8Array {
  const s = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * 开 / 关离线推送。
 *
 * 和「桌面提醒」是两件事，但用户只该看到一颗开关：
 * · 桌面提醒 —— 页面开着（哪怕在后台标签页）时用 `new Notification()`；
 * · 这个 —— 浏览器关掉也能收到，靠 Service Worker + 推送服务。
 * 所以调用点都在 `toggleNotify` 里，一起开、一起关。
 *
 * 失败一律返回 false，不抛：浏览器不支持 / 用户拦了通知 / 推送服务不给订阅，
 * 都不该让人在长亭里看到一串红字。
 */
export async function setPushSubscription(on: boolean): Promise<boolean> {
  if (typeof navigator === 'undefined') return false;
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return false;

  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const existing = await reg.pushManager.getSubscription();

    if (!on) {
      if (existing) {
        const endpoint = existing.endpoint;
        await existing.unsubscribe().catch(() => undefined);
        await fetch(`${BASE}/chat/push/unsubscribe`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint }),
        }).catch(() => undefined);
      }
      return true;
    }

    const cfg = await fetch(`${BASE}/chat/push/key`, { credentials: 'same-origin' })
      .then((r) => r.json() as Promise<{ enabled?: boolean; key?: string }>)
      .catch(() => null);
    if (!cfg?.enabled || typeof cfg.key !== 'string' || !cfg.key) return false;

    const sub =
      existing ??
      (await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64uToBytes(cfg.key) as unknown as BufferSource,
      }));

    const json = sub.toJSON();
    const res = await fetch(`${BASE}/chat/push/subscribe`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
