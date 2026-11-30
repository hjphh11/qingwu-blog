// 清吾 · 后台文章管理
//
// ⚠️ 这里的边界跟友链那条注释是一个道理，但更进一步：
//   文章是 `src/content/blog/*.md`，**构建期静态导入**，而 Worker 跑在 workerd 里，
//   **没有文件系统**，根本写不了这些文件。
//
//   所以真正落盘的是本机一个 sidecar（`/data/qingwu-editor/editor.py`，只监听 127.0.0.1:8792）：
//   它负责写文件、git 提交推送、再 `systemctl start qingwu-build.service` 重建。
//   这个模块只做「鉴权 + 转发 + 参数校验」，一行文件都不碰。
//
//   为什么要绕这一圈而不是直接写 D1：前台是 Astro 静态构建，文章列表、sitemap、RSS
//   都是构建期算出来的。存 D1 只能让「后台看着有」，前台不认 —— 那就是假的。

import type { Env } from '../types';
import { json } from '../util';
import type { Admin } from './auth';
import { putPublicObject } from '../chat/media';

const TIMEOUT_MS = 30_000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;

function cfg(env: Env): { base: string; token: string } | null {
  const base = String(env.ADMIN_EDITOR_URL ?? '').trim().replace(/\/+$/, '');
  const token = String(env.ADMIN_EDITOR_TOKEN ?? '').trim();
  if (!base || !token) return null;
  return { base, token };
}

async function call(
  env: Env,
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const c = cfg(env);
  if (!c) return { ok: false, status: 503, data: { message: '编辑器服务未配置（ADMIN_EDITOR_URL）' } };
  try {
    const res = await fetch(c.base + path, {
      method: init?.method ?? 'GET',
      headers: {
        authorization: `Bearer ${c.token}`,
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      data: { message: `编辑器连不上：${err instanceof Error ? err.message : '未知错误'}` },
    };
  }
}

/** GET /admin/posts —— 文章清单（标题/日期/分类/草稿/置顶） */
export async function getPostList(_request: Request, env: Env, _admin: Admin): Promise<Response> {
  const r = await call(env, '/posts');
  if (!r.ok) return json({ ok: false, message: r.data.message ?? '读取失败' }, r.status === 503 ? 503 : 502);
  return json({ ok: true, posts: r.data.posts ?? [] });
}

/** GET /admin/posts/item?slug= —— 单篇原文（含 frontmatter） */
export async function getPostItem(request: Request, env: Env, _admin: Admin): Promise<Response> {
  const slug = new URL(request.url).searchParams.get('slug') ?? '';
  if (!SLUG.test(slug)) return json({ ok: false, message: 'slug 不合法' }, 400);
  const r = await call(env, `/post?slug=${encodeURIComponent(slug)}`);
  if (!r.ok) return json({ ok: false, message: r.data.message ?? '读取失败' }, r.status === 404 ? 404 : 502);
  return json({ ok: true, slug: r.data.slug, raw: r.data.raw, updatedAt: r.data.updatedAt });
}

/** POST /admin/posts/save {slug, raw} —— 落盘 + 提交 + 重建 */
export async function savePost(request: Request, env: Env, admin: Admin): Promise<Response> {
  let body: { slug?: unknown; raw?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, message: '请求格式不对' }, 400);
  }
  const slug = String(body.slug ?? '').trim();
  const raw = typeof body.raw === 'string' ? body.raw : '';
  if (!SLUG.test(slug)) return json({ ok: false, message: 'slug 只能用小写字母、数字和连字符' }, 400);
  if (!raw.startsWith('---')) return json({ ok: false, message: '正文必须从 frontmatter（---）开始' }, 400);
  if (raw.length > 400_000) return json({ ok: false, message: '文章太长了' }, 413);

  const r = await call(env, '/post', { method: 'POST', body: { slug, raw } });
  if (!r.ok) return json({ ok: false, message: r.data.message ?? '保存失败' }, r.status === 400 ? 400 : 502);
  console.log(`[admin] 文章已保存 ${slug}（by ${admin.username}）pushed=${r.data.pushed} build=${r.data.building}`);
  return json({
    ok: true,
    slug: r.data.slug,
    pushed: Boolean(r.data.pushed),
    building: Boolean(r.data.building),
  });
}

/** POST /admin/posts/delete {slug} —— 移到 .trash + 重建 */
export async function deletePost(request: Request, env: Env, admin: Admin): Promise<Response> {
  let body: { slug?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, message: '请求格式不对' }, 400);
  }
  const slug = String(body.slug ?? '').trim();
  if (!SLUG.test(slug)) return json({ ok: false, message: 'slug 不合法' }, 400);

  const r = await call(env, '/delete', { method: 'POST', body: { slug } });
  if (!r.ok) return json({ ok: false, message: r.data.message ?? '删除失败' }, r.status === 404 ? 404 : 502);
  console.log(`[admin] 文章已删除 ${slug}（by ${admin.username}）`);
  return json({ ok: true, building: Boolean(r.data.building) });
}

/** POST /admin/posts/build —— 只重建一次 */
export async function rebuildPosts(_request: Request, env: Env, _admin: Admin): Promise<Response> {
  const r = await call(env, '/build', { method: 'POST', body: {} });
  if (!r.ok) return json({ ok: false, message: r.data.message ?? '没能触发生成' }, 502);
  return json({ ok: true, building: Boolean(r.data.building) });
}


/**
 * POST /admin/posts/upload —— 文章配图上传到 R2，返回可直接写进 Markdown 的 URL。
 *
 * 为什么不在 sidecar 里传：sidecar 只碰文件系统与 git，不持有 R2 凭据；
 * 而 Worker 本来就有（聊天媒体在用）。分工清楚，凭据也只散在一处。
 *
 * 限制：只收 `image/*`、单张 ≤ 8MB。key 走 `blog/<yyyymm>/<随机>.<ext>`，
 * 和聊天图（`chat/`）前缀分开 —— 同一只桶，互不干扰。
 */
export async function uploadPostImage(request: Request, env: Env, admin: Admin): Promise<Response> {
  let form: FormData | null = null;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, message: '请求格式不对（需要 multipart/form-data）' }, 400);
  }
  const file = form.get('file');
  if (!(file instanceof File)) return json({ ok: false, message: '没有收到文件' }, 400);
  if (!file.type.startsWith('image/')) return json({ ok: false, message: '只收图片' }, 400);
  if (file.size > 8 * 1024 * 1024) return json({ ok: false, message: '图片不能超过 8MB' }, 413);

  const ext =
    { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' }[
      file.type
    ] ?? 'bin';
  const bytes = new Uint8Array(await file.arrayBuffer());
  const d = new Date();
  const ym = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
  const rand = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const key = `blog/${ym}/${rand}.${ext}`;

  const url = await putPublicObject(env, key, bytes, file.type);
  if (!url) {
    return json({ ok: false, message: 'R2 没配好或上传失败，可以先把图放到 /public 再填路径' }, 502);
  }
  console.log(`[admin] 文章配图 ${key}（${Math.round(file.size / 1024)}KB，by ${admin.username}）`);
  return json({ ok: true, url, key, name: file.name });
}


/** GET /admin/categories —— 分类表（读 src/data/categories.json） */
export async function getCategories(_request: Request, env: Env, _admin: Admin): Promise<Response> {
  const r = await call(env, '/categories');
  if (!r.ok) return json({ ok: false, message: r.data.message ?? '读取失败' }, 502);
  return json({ ok: true, data: r.data.data ?? { categories: [] } });
}

/** POST /admin/categories {categories:[...]} —— 写回分类表 + 重建 */
export async function saveCategories(request: Request, env: Env, admin: Admin): Promise<Response> {
  let body: { categories?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, message: '请求格式不对' }, 400);
  }
  const cats = body.categories;
  if (!Array.isArray(cats) || cats.length === 0) return json({ ok: false, message: '分类表不能为空' }, 400);

  const r = await call(env, '/categories', { method: 'POST', body: { categories: cats } });
  if (!r.ok) return json({ ok: false, message: r.data.message ?? '保存失败' }, r.status === 400 ? 400 : 502);
  console.log(`[admin] 分类表更新为 ${r.data.count} 条（by ${admin.username}）`);
  return json({ ok: true, count: r.data.count, building: Boolean(r.data.building) });
}
