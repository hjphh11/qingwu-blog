// 长亭 · 「正在输入」
//
// POST /chat/typing
//
// 前端每 3 秒最多报一次（在输入框有内容时）。后端只写一行时间戳，
// 判定交给 poll 的 6 秒窗口（见 messages.ts 的 TYPING_WINDOW）。
//
// 为什么不建新表：它和「在线」是同一件事的两个刻度，直接挂在 chat_presence 上。
// 为什么不做服务端节流：一次 UPDATE 一行的成本远低于多查一次「上次是什么时候」。
// 前端那侧必须节流（不然光打字就能把接口打成 DoS），那是它该负的责任。

import type { Env } from '../types';
import { json } from '../util';
import { chatSessionUser } from '../auth/store';
import { bridgeOf, sendTyping } from './bridge';
import { senderFor } from './sender';

/**
 * 出站节流：Matrix 的 typing 是临时事件，发太密会被服务端限流
 * （而且对方客户端一直在闪「正在输入」也很吵）。5 秒一次足够。
 */
const lastSent = new Map<number, number>();

export async function markTyping(request: Request, env: Env): Promise<Response> {
  let me;
  try {
    me = (await chatSessionUser(request, env))?.account ?? null;
  } catch {
    me = null;
  }
  // 未登录直接当成功：他本来就不在名单里，不需要知道「你没登录」
  if (!me) return json({ ok: true });

  const now = Date.now();
  try {
    await env.DB.prepare(
      `INSERT INTO chat_presence (account_id, last_seen, typing_at) VALUES (?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET typing_at = excluded.typing_at`,
    )
      .bind(me.id, now, now)
      .run();

    /**
     * 顺手告诉大厅「我在打字」。
     *
     * 只有**有自己 Matrix 账号**的人能发（访客没有 ID，跳过）——
     * 不能用共用 `@guest` 代发，否则大厅里永远是「长亭访客 正在输入」。
     * 失败/超时一律静默：正在输入丢了没人会发现，接口不能因此变慢或报错。
     */
    const cfg = bridgeOf(env);
    if (cfg) {
      const last = lastSent.get(me.id) ?? 0;
      if (now - last >= 5000) {
        if (lastSent.size > 500) lastSent.clear();
        lastSent.set(me.id, now);
        try {
          const sender = await senderFor(env, me.id);
          if (sender.userId) await sendTyping(cfg, sender.userId, sender.token);
        } catch {
          /* 静默 */
        }
      }
    }

    return json({ ok: true });
  } catch {
    // 输入状态丢了不痛不痒，绝不该弹错误
    return json({ ok: false });
  }
}
