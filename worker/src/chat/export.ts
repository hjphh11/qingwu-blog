// 长亭 · 导出自己的发言
//
//   GET /chat/export?format=csv|json&scope=me|all
//
// 为什么要有：站内消息只存在我们自己的 D1 里，用户想备份 / 换个地方存一份，
// 以前只能一条条复制。数据是用户自己说的，给得出去才对。
//
// 三条边界：
//   · `scope=me`（默认）只导自己；`scope=all` 只有 `role='admin'` 能用；
//   · 不导别人的邮箱、不导 ip_hash —— 导出是给内容，不是给画像；
//   · 上限 5 万条，超了截断并在响应头里写明（不然一次导出能把内存吃满）。

import type { Env } from '../types';
import { chatSessionUser } from '../auth/store';

const MAX_ROWS = 50_000;

type Row = {
  id: number;
  ts: number;
  kind: string;
  status: string;
  body: string;
  link_url: string | null;
  reply_to_id: number | null;
  origin: string;
  matrix_event_id: string | null;
  account_id: number | null;
  nick: string | null;
};

/** CSV 单元格：引号翻倍、换行保留在引号里（Excel 认得） */
function cell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  return `"${s.replace(/"/g, '""')}"`;
}

export async function exportChat(request: Request, env: Env): Promise<Response> {
  const me = (await chatSessionUser(request, env))?.account ?? null;
  if (!me) return new Response('请先登录', { status: 401 });

  const url = new URL(request.url);
  const format = (url.searchParams.get('format') || 'csv').toLowerCase() === 'json' ? 'json' : 'csv';
  const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'me';
  if (scope === 'all' && me.role !== 'admin') {
    return new Response('只有站长能导出全站', { status: 403 });
  }

  const where = scope === 'all' ? `m.status <> 'deleted'` : `m.account_id = ? AND m.status <> 'deleted'`;
  const stmt = env.DB.prepare(
    `SELECT m.id, m.ts, m.kind, m.status, m.body, m.link_url, m.reply_to_id, m.origin,
            m.matrix_event_id, m.account_id, a.display_name AS nick
       FROM chat_messages m LEFT JOIN accounts a ON a.id = m.account_id
      WHERE ${where}
      ORDER BY m.id ASC
      LIMIT ?`,
  );
  const { results } = (scope === 'all'
    ? await stmt.bind(MAX_ROWS + 1).all<Row>()
    : await stmt.bind(me.id, MAX_ROWS + 1).all<Row>()) as { results: Row[] };

  const rows = results ?? [];
  const truncated = rows.length > MAX_ROWS;
  const list = truncated ? rows.slice(0, MAX_ROWS) : rows;

  const stamp = new Date().toISOString().slice(0, 10);
  const name = `qingwu-chat-${scope === 'all' ? 'all' : 'me'}-${stamp}.${format}`;

  const headers = new Headers({
    'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${name}"`,
    'x-export-rows': String(list.length),
    'x-export-truncated': truncated ? '1' : '0',
    'cache-control': 'no-store',
  });

  if (format === 'json') {
    const body = list.map((r) => ({
      id: r.id,
      at: new Date(r.ts).toISOString(),
      kind: r.kind,
      status: r.status,
      body: r.body,
      link: r.link_url || undefined,
      replyTo: r.reply_to_id || undefined,
      from: r.origin === 'remote' ? r.nick || '（远端）' : r.nick || '（我）',
      matrixEventId: r.matrix_event_id || undefined,
    }));
    return new Response(JSON.stringify({ count: body.length, truncated, messages: body }, null, 2), {
      headers,
    });
  }

  // CSV：带 BOM，Excel 打开中文不乱码
  const lines = ['id,时间,来源,类型,状态,昵称,正文,链接,引用消息ID'];
  for (const r of list) {
    lines.push(
      [
        r.id,
        new Date(r.ts).toISOString(),
        r.origin === 'remote' ? '远端' : '本站',
        r.kind,
        r.status,
        r.nick || '',
        r.body,
        r.link_url || '',
        r.reply_to_id || '',
      ]
        .map(cell)
        .join(','),
    );
  }
  return new Response('\uFEFF' + lines.join('\r\n'), { headers });
}
