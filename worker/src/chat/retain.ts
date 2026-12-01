// 长亭 · 历史消息的保留期
//
// 默认**不删**（`CHAT_RETAIN_DAYS` 没设就是永久保留）。
// 之所以做成开关而不是默认清理：消息是用户说的话，删错了补不回来；
// 而 D1 现在的体量（几万条）离撑爆还很远，没必要为了省几百 KB 冒这个险。
//
// 设了之后，每天 03:00 删掉「早于 N 天 且 不是置顶 且 不是已删」的消息。
// 置顶那几条（公告/须知）永远留着 —— 那是站长手动挑出来的，不是普通历史。
//
// ⚠️ 归档问题：真正的历史备份走的是已有的 `qingwu-backup.timer`（每天 04:05 把 D1
//    打包进 R2 备份桶），这里**不重复造一套**。要「删前先导出」，把天数设得比备份
//    保留期长就行 —— 备份里一定有。

import type { Env } from '../types';

export async function purgeOldMessages(
  env: Env,
): Promise<{ removed: number; days: number; cut: string | null }> {
  const days = Number(env.CHAT_RETAIN_DAYS ?? 0);
  if (!Number.isFinite(days) || days <= 0) return { removed: 0, days: 0, cut: null };

  const cut = Date.now() - days * 86_400_000;
  const res = await env.DB.prepare(
    `DELETE FROM chat_messages
      WHERE ts < ?
        AND status NOT IN ('deleted')
        AND id NOT IN (SELECT message_id FROM chat_pins WHERE room = 'main')
        AND id NOT IN (SELECT message_id FROM chat_outbox WHERE status IN ('queued', 'sending'))`,
  )
    .bind(cut)
    .run();

  const removed = Number(res.meta?.changes ?? 0);
  return { removed, days, cut: new Date(cut).toISOString().slice(0, 10) };
}
