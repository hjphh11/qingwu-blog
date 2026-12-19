// 清吾 · 评论图片上传（文章评论区）
//
//   POST /post-comments/media   上传一张图（JSON：data URL + 尺寸）
//
// 存到 R2 的 `comments/` 前缀（公共域 https://img.qingwu.ink ），评论正文里
// 记一行 `![图片](url)` —— 复用 richText.ts 现成的图片渲染，不新增表/字段。
//
// 为什么和长亭的 `/chat/media` 分开：
//   ① 长亭的孤儿清理（purgeOrphanMedia）按 `chat_messages.image_id` 判断引用，
//      评论图放进去 7 天后会被当成「没人引用」删掉；
//   ② 上传权限不同 —— 长亭有访客身份，评论图只让登录账号传。
//
// ⚠️ 这里**只存 R2**，不落 SQLite 兜底：评论图是公开外链，写进本地库别处看不见。
//    没配 R2 凭据（本地开发）时返回 503，前端提示「图片存储暂时不可用」。
// ⚠️ 前缀用 `comments/`，和聊天图的 `chat/`、画市的 `gallery/`、文章配图的 `blog/` 分开。

import type { Env } from './types';
import { json, originAllowed, parseOrigins } from './util';
import { sessionUser } from './auth/store';
import { putPublicObject } from './chat/media';

/** 只收浏览器能直接显示的位图（svg 能在本站域名下执行脚本，不收） */
const IMAGE_EXT: Record<string, string> = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
};

/** 单张上限（解码后）。前端会先压到几百 KB，这档是给绕过前端/大 GIF 留的硬顶 */
const MAX_BYTES = 4 * 1024 * 1024;

/** 每个账号的上传额度：10 分钟 30 张。进程内计数，重启清零 —— 只是软闸，够挡住连点刷图 */
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 30;
const recentUploads = new Map<number, number[]>();

function overUploadRate(accountId: number, now: number): boolean {
  const list = (recentUploads.get(accountId) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX) {
    recentUploads.set(accountId, list);
    return true;
  }
  list.push(now);
  recentUploads.set(accountId, list);
  // 别让 Map 无限长：顺手把到期的清掉
  if (recentUploads.size > 500) {
    for (const [id, stamps] of recentUploads) {
      if (!stamps.length || now - stamps[stamps.length - 1]! > RATE_WINDOW_MS) recentUploads.delete(id);
    }
  }
  return false;
}

function withCors(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('origin') || '';
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (origin && originAllowed(origin, parseOrigins(env.ALLOWED_ORIGINS))) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-credentials'] = 'true';
  }
  return headers;
}

function base64Bytes(b64: string): number {
  const clean = b64.replace(/\s+/g, '');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - pad;
}

export async function uploadCommentImage(request: Request, env: Env): Promise<Response> {
  const headers = withCors(request, env);

  let account: { id: number } | null = null;
  try {
    account = (await sessionUser(request, env))?.account ?? null;
  } catch {
    account = null;
  }
  if (!account) {
    return json({ ok: false, reason: 'login', message: '登录之后才能发图' }, 401, headers);
  }

  let payload: { data?: unknown; width?: unknown; height?: unknown };
  try {
    payload = (await request.json()) as typeof payload;
  } catch {
    return json({ ok: false, reason: 'bad_request', message: '请求格式不对' }, 400, headers);
  }

  const raw = String(payload.data ?? '').trim();
  const m = /^data:([a-z0-9/+.-]+)(?:;[a-z0-9=._-]+)*;base64,(.+)$/i.exec(raw);
  if (!m) {
    return json({ ok: false, reason: 'bad_format', message: '只能上传图片' }, 400, headers);
  }

  const mime = m[1]!.toLowerCase();
  const ext = IMAGE_EXT[mime];
  if (!ext) {
    return json(
      { ok: false, reason: 'bad_type', message: '这个图片格式不支持，换 jpg / png / webp / gif 试试' },
      400,
      headers,
    );
  }

  const b64 = m[2]!.replace(/\s+/g, '');
  const bytes = base64Bytes(b64);
  if (bytes <= 0) return json({ ok: false, reason: 'bad_format', message: '这张图是空的' }, 400, headers);
  if (bytes > MAX_BYTES) {
    return json({ ok: false, reason: 'too_large', message: '图片不能超过 4 MB，先压一下再传' }, 413, headers);
  }

  const now = Date.now();
  if (overUploadRate(account.id, now)) {
    return json({ ok: false, reason: 'limited', message: '传得有点快，先歇一会儿再来 ~' }, 429, headers);
  }

  let bin: Uint8Array;
  try {
    bin = new Uint8Array(bytes);
    let offset = 0;
    for (let i = 0; i < b64.length; i += 65536) {
      const chunk = atob(b64.slice(i, i + 65536));
      for (let j = 0; j < chunk.length; j++) bin[offset++] = chunk.charCodeAt(j);
    }
    if (offset !== bytes) {
      return json({ ok: false, reason: 'bad_format', message: '图片数据不完整' }, 400, headers);
    }
  } catch {
    return json({ ok: false, reason: 'bad_format', message: '图片编码无效' }, 400, headers);
  }

  const rand = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const key = `comments/${now}-${rand}.${ext}`;

  const url = await putPublicObject(env, key, bin, mime);
  if (!url) {
    return json(
      { ok: false, reason: 'storage', message: '图片存储暂时不可用，稍后再试' },
      503,
      headers,
    );
  }

  const num = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  };

  return json(
    { ok: true, url, width: num(payload.width), height: num(payload.height) },
    200,
    headers,
  );
}
