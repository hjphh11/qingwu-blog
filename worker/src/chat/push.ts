// 长亭 · 离线推送（Web Push）
//
// 背景：站内那套 `new Notification()` 只在页面开着（哪怕在后台标签页）时才有效，
// 浏览器一关就彻底安静。1 号缺的是「关掉页面也有人叫你」。
//
// 为什么发**空载荷**（body 为空）：
//   · 带载荷要自己做 aes128gcm —— ECDH 派生 + HKDF + AEAD 分块，一百多行密码学代码，
//     写错一次就整批推送失败，且很难从日志里看出错在哪；
//   · 空载荷只需要一个 VAPID 的 ES256 JWT（WebCrypto 十几行），Service Worker 收到后
//     弹一条固定文案、点开进长亭。对「有人找你」这个需求完全够用。
//   以后要显示具体内容，再补加密那层即可，接口不用改。
//
// VAPID 密钥放 `.dev.vars`：
//   VAPID_PRIVATE_JWK   完整 JWK（含 d/x/y，P-256）
//   VAPID_PUBLIC_KEY    base64url 的未压缩公钥（浏览器 subscribe 用）
//   VAPID_SUBJECT       mailto:…（推送服务出问题时联系谁）

import type { Env } from '../types';
import { json } from '../util';
import { chatSessionUser } from '../auth/store';

/** 推送有效期：一小时。人一小时后才看到「有新消息」也没意义了 */
const TTL = 3600;
/** 同一个站点的推送节流：一次刷 10 条只该响一声 */
const PUSH_GAP_MS = 60_000;
let lastPushedAt = 0;

function b64u(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * 组装 VAPID 的 Authorization 头。
 *
 * 格式是 `vapid t=<JWT>, k=<公钥>`；JWT 的 `aud` 必须是**推送服务自己的 origin**
 * （Chrome 是 fcm.googleapis.com，Firefox 是 push.services.mozilla.com），
 * 用我们自己的域名会被 401 —— 这是最容易写错的一处。
 */
async function vapidAuth(env: Env, endpoint: string): Promise<string | null> {
  const rawJwk = String(env.VAPID_PRIVATE_JWK ?? '').trim();
  const pub = String(env.VAPID_PUBLIC_KEY ?? '').trim();
  if (!rawJwk || !pub) return null;

  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(rawJwk) as JsonWebKey;
  } catch {
    console.warn('[push] VAPID_PRIVATE_JWK 不是合法 JSON');
    return null;
  }

  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
    const aud = new URL(endpoint).origin;
    const header = b64u(
      new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })),
    );
    const claims = b64u(
      new TextEncoder().encode(
        JSON.stringify({
          aud,
          exp: Math.floor(Date.now() / 1000) + 12 * 3600,
          sub: String(env.VAPID_SUBJECT ?? '').trim() || 'mailto:1454109769@qq.com',
        }),
      ),
    );
    const data = `${header}.${claims}`;
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      new TextEncoder().encode(data),
    );
    return `vapid t=${data}.${b64u(sig)}, k=${pub}`;
  } catch (err) {
    console.warn('[push] VAPID 签名失败:', err instanceof Error ? err.message : err);
    return null;
  }
}

type SubRow = { id: number; endpoint: string };

/** 给一条订阅发推送。`gone` = 订阅已失效（404/410），该删 */
async function sendTo(env: Env, sub: SubRow): Promise<'ok' | 'gone' | 'fail'> {
  const auth = await vapidAuth(env, sub.endpoint);
  if (!auth) return 'fail';
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        authorization: auth,
        ttl: String(TTL),
        // 空载荷：显式声明长度 0，某些推送服务不收没有 content-length 的请求
        'content-length': '0',
        urgency: 'high',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.ok ? 'ok' : 'fail';
  } catch {
    return 'fail';
  }
}

/**
 * 给所有订阅推一条「有人说话」。
 *
 * 调用方负责判断「现在该不该推」（没人在线 + 节流），这里只做发送与清理。
 * 返回真实送达的条数，日志用它判断是不是配置坏了。
 */
export async function pushAll(env: Env): Promise<number> {
  if (!String(env.VAPID_PRIVATE_JWK ?? '').trim()) return 0;

  const rows = await env.DB.prepare(`SELECT id, endpoint FROM chat_push_subs`).all<SubRow>();
  const subs = rows.results ?? [];
  let sent = 0;

  for (const sub of subs) {
    const r = await sendTo(env, sub);
    if (r === 'ok') {
      sent += 1;
      await env.DB.prepare(`UPDATE chat_push_subs SET last_ok_at = ?, fail_count = 0 WHERE id = ?`)
        .bind(Date.now(), sub.id)
        .run();
    } else if (r === 'gone') {
      // 浏览器卸载了 / 用户清了站点数据：这条永远发不到了，删掉
      await env.DB.prepare(`DELETE FROM chat_push_subs WHERE id = ?`).bind(sub.id).run();
    } else {
      // 连续失败 10 次也删：多半是推送服务换了 key，留着只会拖慢每轮
      await env.DB.prepare(
        `UPDATE chat_push_subs SET fail_count = fail_count + 1 WHERE id = ?`,
      )
        .bind(sub.id)
        .run();
      await env.DB.prepare(`DELETE FROM chat_push_subs WHERE id = ? AND fail_count >= 10`)
        .bind(sub.id)
        .run();
    }
  }
  if (subs.length) console.log(`[push] 订阅 ${subs.length} 条，送达 ${sent} 条`);
  return sent;
}

/**
 * 「有新消息、且这会儿没人看着」时才推。
 *
 * 节流是全局的（一分钟一次）：大厅里连着来 20 条消息，手机不该响 20 次。
 */
export async function notifyQuiet(env: Env, online: boolean): Promise<void> {
  if (online) return;
  const now = Date.now();
  if (now - lastPushedAt < PUSH_GAP_MS) return;
  lastPushedAt = now;
  await pushAll(env).catch((err) => {
    console.warn('[push] 推送失败:', err instanceof Error ? err.message : err);
  });
}

/* ───────────────────── HTTP 接口 ───────────────────── */

/** GET /chat/push/key —— 浏览器 subscribe 需要的那把公钥（公开信息，不算秘密） */
export function pushConfig(env: Env): Response {
  const key = String(env.VAPID_PUBLIC_KEY ?? '').trim();
  return json({ ok: true, enabled: Boolean(key), key });
}

/** POST /chat/push/subscribe { endpoint, keys: { p256dh, auth } } */
export async function subscribePush(request: Request, env: Env): Promise<Response> {
  const me = (await chatSessionUser(request, env))?.account ?? null;
  if (!me) return json({ ok: false, reason: 'login_required' }, 401);

  let body: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, reason: 'bad_request' }, 400);
  }
  const endpoint = String(body.endpoint ?? '').trim();
  // 只收 https，且长度合理 —— 这是要拿去 fetch 的地址，不能让任意 URL 进来
  if (!/^https:\/\//i.test(endpoint) || endpoint.length > 800) {
    return json({ ok: false, reason: 'bad_endpoint' }, 400);
  }

  await env.DB.prepare(
    `INSERT INTO chat_push_subs (account_id, endpoint, p256dh, auth, ua, created_at, last_ok_at, fail_count)
     VALUES (?, ?, ?, ?, ?, ?, NULL, 0)
     ON CONFLICT(endpoint) DO UPDATE SET
       account_id = excluded.account_id, ua = excluded.ua, fail_count = 0`,
  )
    .bind(
      me.id,
      endpoint,
      String(body.keys?.p256dh ?? '').slice(0, 200) || null,
      String(body.keys?.auth ?? '').slice(0, 100) || null,
      String(request.headers.get('user-agent') ?? '').slice(0, 200) || null,
      Date.now(),
    )
    .run();

  return json({ ok: true });
}

/** POST /chat/push/unsubscribe { endpoint } */
export async function unsubscribePush(request: Request, env: Env): Promise<Response> {
  const me = (await chatSessionUser(request, env))?.account ?? null;
  if (!me) return json({ ok: false, reason: 'login_required' }, 401);

  let body: { endpoint?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, reason: 'bad_request' }, 400);
  }
  const endpoint = String(body.endpoint ?? '').trim();
  if (endpoint) {
    await env.DB.prepare(`DELETE FROM chat_push_subs WHERE endpoint = ? AND account_id = ?`)
      .bind(endpoint, me.id)
      .run();
  }
  return json({ ok: true });
}
