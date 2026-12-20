// 清吾 · RAG 索引加载（Worker 侧）
//
// 为什么走静态索引而不是塞进 Worker 包：
//   · 文章与 about / projects 等数据都在站点仓库里，`/rag-index.json` 跟着构建自动更新，
//     后台发新文章也不用重打 Worker；
//   · Worker 取自己的公网域名会被 NAT 回环拦掉（Network connection lost），
//     所以走 nginx 只监听回环的 INTERNAL_ORIGIN（127.0.0.1:8099），与表情图同一条路。
//
// 失败策略：拉不到就当没有资料，照常回复（不把回复本身拖挂）。
// 索引在内存里缓存 5 分钟：正常发布时 release.py 会重启 qingwu-api，缓存自然换新；
// TTL 只是兜住「手动构建没重启」的情况。连续失败也会歇 1 分钟再试，避免每条留言都等超时。
import type { Env } from '../types';
import { buildRagBlock, type RagIndex } from './core';

const TTL_MS = 5 * 60_000;
const FAIL_BACKOFF_MS = 60_000;
const WARN_EVERY_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 5000;

let cache: { at: number; index: RagIndex } | null = null;
let inflight: Promise<RagIndex | null> | null = null;
let failedAt = 0;
let warnedAt = 0;

function originOf(env: Env): string {
  const internal = String(env.INTERNAL_ORIGIN ?? '').trim().replace(/\/+$/, '');
  if (internal) return internal;
  // 本地开发没有 nginx 内部入口：SITE_URL（astro dev 的 4321 也会提供这个端点）
  return String(env.SITE_URL ?? '').trim().replace(/\/+$/, '') || 'https://www.qingwu.ink';
}

function warn(msg: string): void {
  const now = Date.now();
  if (now - warnedAt < WARN_EVERY_MS) return;
  warnedAt = now;
  console.warn('[rag]', msg);
}

function validIndex(data: unknown): data is RagIndex {
  if (!data || typeof data !== 'object') return false;
  const chunks = (data as { chunks?: unknown }).chunks;
  if (!Array.isArray(chunks) || chunks.length === 0) return false;
  const first = chunks[0] as { text?: unknown; title?: unknown; page?: unknown } | undefined;
  return Boolean(first && typeof first.text === 'string' && typeof first.title === 'string');
}

async function fetchIndex(env: Env): Promise<RagIndex | null> {
  const url = `${originOf(env)}/rag-index.json`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) {
      warn(`索引拉取失败 HTTP ${res.status}：${url}`);
      return null;
    }
    const data: unknown = await res.json();
    if (!validIndex(data)) {
      warn(`索引为空或格式不对：${url}`);
      return null;
    }
    return data;
  } catch (e) {
    warn(`索引拉取异常（${url}）：${e instanceof Error ? e.message : String(e)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function loadRagIndex(env: Env): Promise<RagIndex | null> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.index;
  if (inflight) return inflight;
  if (!cache && Date.now() - failedAt < FAIL_BACKOFF_MS) return null;

  inflight = fetchIndex(env)
    .then((idx) => {
      if (idx) {
        cache = { at: Date.now(), index: idx };
        failedAt = 0;
        return idx;
      }
      failedAt = Date.now();
      // 手里有旧索引就继续用旧的，比没有强
      return cache?.index ?? null;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** 给一条待回复的留言取站内资料块；任何失败都返回空串，绝不挡回复 */
export async function ragBlockFor(env: Env, opts: { query: string; page?: string }): Promise<string> {
  try {
    const index = await loadRagIndex(env);
    if (!index) return '';
    return buildRagBlock(index, opts);
  } catch (e) {
    console.warn('[rag] 检索异常：', e instanceof Error ? e.message : e);
    return '';
  }
}

/** 后台 / 排障用：当前缓存状态 */
export function ragCacheInfo(): { cached: boolean; chunks: number; builtAt: string } {
  return {
    cached: Boolean(cache),
    chunks: cache?.index.chunks.length ?? 0,
    builtAt: cache?.index.builtAt ?? '',
  };
}
