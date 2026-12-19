// 清吾 · 友链测速（服务器侧探测，每天两次）
//
// 以前由访客浏览器在卡片滚进视口时各自加载一次 favicon 测 RTT（见
// src/pages/links/index.astro 的 initLinkSpeed）。问题：
//   · 每个访客都在替所有外站打请求，流量浪费，还会拖慢访客自己的网络；
//   · 同一个人每次进页面数字都在跳，sessionStorage 只能挡 30 分钟。
// 现在改成 Worker 在机房每 12 小时探一轮，结果写 link_speed，访客只读。
//
// 测的还是 favicon（和旧口径一致）：
//   · 跨站页面不能碰 response 内容，但 favicon 的 404 也能证明「服务器应答了」；
//   · 用 `?_=` 绕开中间缓存，读的是真实往返；
//   · 只认 HTTPS，好友站的 secureFetch 规则复用 links-refresh 的 safeFetch。
//
// ⚠️ 口径差异：数字是「机房 → 对方站」，不是访客本机延迟。前端文案要写「服务器探测」，
//    别让访客误以为是自己的网络。旧迁移 0010 的 link_feeds.latency_ms 是 CF 边缘时代的
//    遗留列（已弃用，值很旧），这里用独立表，别混。

import type { Env } from './types';
import links from '../../src/data/links.json';
import { isPrivateHostname, safeFetch } from './links-refresh';

/** 同一次探测最多抓几个站（和 links-refresh 的 MAX_HOSTS 保持一致） */
const MAX_HOSTS = 40;

/**
 * 探测目标 = 白名单友链的「原始 origin」+ 归一化的 host key。
 *
 * ⚠️ 不能直接用 FRIEND_HOSTS 拼 `https://${host}/favicon.ico`：
 * FRIEND_HOSTS 去掉了 www，但像 dreamcenter.top 这种站点 canonical 是 www，
 * 裸域会 301 到 www.dreamcenter.top；safeFetch 不跨主机跟跳转（防 SSRF），
 * 结果永远 null → 被判超时。所以探测用 links.json 里站长填的那个 origin（保留 www），
 * 存库仍用去掉 www 的 host key —— 和前端 data-host、点击统计的口径一致。
 */
function friendTargets(): Array<{ host: string; origin: string }> {
  const seen = new Map<string, string>();
  for (const f of links.friends) {
    if (f.visible === false) continue;
    try {
      const u = new URL(f.url);
      if (u.protocol !== 'https:' || isPrivateHostname(u.hostname)) continue;
      const host = u.hostname.replace(/^www\./i, '').toLowerCase();
      if (!seen.has(host)) seen.set(host, u.origin);
    } catch {
      // 非合法 URL 跳过
    }
  }
  return [...seen.entries()].slice(0, MAX_HOSTS).map(([host, origin]) => ({ host, origin }));
}

/** 每天两次：两次探测之间至少隔 12 小时 */
export const SPEED_INTERVAL_MS = 12 * 60 * 60 * 1000;

/** 单站超时：和旧前端一样 6 秒（readText 的 RTT 测量同样 6s 封顶） */
const PROBE_TIMEOUT_MS = 6000;

export interface SpeedResult {
  host: string;
  /** >=0 毫秒；-1 表示超时 / 网络失败 / 非 https */
  ms: number;
}

export interface SpeedSummary {
  total: number;
  ok: number;
}

async function probeOne(host: string, origin: string, stamp: number): Promise<SpeedResult> {
  const t0 = Date.now();
  try {
    // 带时间戳绕开缓存；404 也算连通（响应头到了就有 RTT）
    const res = await safeFetch(`${origin}/favicon.ico?_=${stamp}`, PROBE_TIMEOUT_MS);
    if (!res) return { host, ms: -1 };
    // 不读完正文，直接把连接放掉（favicon 很小，但没必要占着 worker 的连接）
    await res.body?.cancel().catch(() => undefined);
    return { host, ms: Math.max(0, Date.now() - t0) };
  } catch {
    return { host, ms: -1 };
  }
}

/** 立即探一轮并写库（不受 12 小时间隔限制；由 maybeProbeLatency 和手工调用触发） */
export async function probeLatencies(env: Env): Promise<SpeedSummary> {
  const targets = friendTargets();
  const stamp = Date.now();
  // 并发打：15 个白名单站不算多，串行反而要 15×6s 最坏 90s
  const results = await Promise.all(
    targets.map((t) => probeOne(t.host, t.origin, stamp)),
  );

  const now = Date.now();
  const stmts = results.map((r) =>
    env.DB.prepare(
      `INSERT INTO link_speed (url, latency_ms, checked_at) VALUES (?, ?, ?)
       ON CONFLICT(url) DO UPDATE SET latency_ms = excluded.latency_ms, checked_at = excluded.checked_at`,
    ).bind(r.host, r.ms, now),
  );
  try {
    if (stmts.length) await env.DB.batch(stmts);
  } catch (err) {
    console.error('[link-speed] 写库失败:', err instanceof Error ? err.message : err);
    return { total: targets.length, ok: 0 };
  }
  const ok = results.filter((r) => r.ms >= 0).length;
  return { total: targets.length, ok };
}

/**
 * 每轮 cron 调一次：上次探测超过 12 小时才真的跑。
 *
 * 为什么不在 scheduled 里判断时间点（比如 hour === 8 || hour === 20）：
 * crontab 每分钟打一次 `/cdn-cgi/local/scheduled`，万一某一分钟进程忙丢了就整天不跑；
 * 用「距离上次 checked_at 超过 12h」自愈，重启/漏拍后下一次自动补上。
 * 表不存在（迁移没跑）时直接返回，不刷错误日志。
 */
let inFlight = false;

export async function maybeProbeLatency(env: Env): Promise<SpeedSummary | null> {
  if (inFlight) return null;
  inFlight = true;
  try {
    let last = 0;
    try {
      const row = await env.DB.prepare(
        'SELECT MAX(checked_at) AS last FROM link_speed',
      ).first<{ last: number | null }>();
      last = row?.last ?? 0;
    } catch {
      return null; // 表还没建
    }
    if (Date.now() - last < SPEED_INTERVAL_MS) return null;
    const s = await probeLatencies(env);
    console.log(`[link-speed] 友链测速：${s.ok}/${s.total} 有响应`);
    return s;
  } finally {
    inFlight = false;
  }
}
