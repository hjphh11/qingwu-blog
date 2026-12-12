// 本地隔离回归。整个 Worker 的出站请求仅进入下方模拟服务。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../', import.meta.url));
const { outputFiles } = await build({
  stdin: {
    resolveDir: root,
    contents: `
      import worker from './src/index';
      import { flushOutbox } from './src/mail';
      import { flushBridge } from './src/chat/bridge';
      export default { async fetch(req, env, ctx) {
        if (req.url.endsWith('/test-mail')) {
          return Response.json(await Promise.all([flushOutbox(env), flushOutbox(env)]));
        }
        if (req.url.endsWith('/test-bridge')) return Response.json(await flushBridge(env));
        if (req.headers.has('x-test-archive')) env = { ...env, READONLY: '1' };
        return worker.fetch(req, env, ctx);
      }};
    `,
  },
  bundle: true, format: 'esm', write: false,
});
const calls = [];
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: outputFiles[0].text, compatibilityDate: '2025-04-01',
  bindings: {
    MAIL_ENDPOINT: 'https://mail.test/', RESEND_KEY: 'fixture', MATRIX_HS: 'https://matrix.test',
    MATRIX_ROOM: '!test:matrix.test', MATRIX_TOKEN: 'fixture',
  },
  d1Databases: ['DB'],
  outboundService: async (req) => {
    calls.push(req.url);
    await new Promise((resolve) => setTimeout(resolve, 80));
    return Response.json({ event_id: 'test-event' });
  },
}));
try {
  const db = await mf.getD1Database('DB');
  await db.exec(`CREATE TABLE mail_outbox (id INTEGER PRIMARY KEY, created_at INTEGER,next_try_at INTEGER,tries INTEGER,last_error TEXT,payload TEXT);
CREATE TABLE link_clicks (url TEXT, day TEXT, clicks INTEGER, PRIMARY KEY(url,day));
CREATE TABLE link_feeds (url TEXT PRIMARY KEY, last_updated TEXT, source TEXT, checked_at INTEGER, ok INTEGER, og_image TEXT);
CREATE TABLE chat_messages (id INTEGER PRIMARY KEY,body TEXT,kind TEXT,status TEXT,account_id INTEGER,matrix_event_id TEXT,matrix_txn_id TEXT,image_id INTEGER,matrix_sender TEXT,reply_to_id INTEGER);
CREATE TABLE chat_outbox (id INTEGER PRIMARY KEY,message_id INTEGER,op TEXT,txn_id TEXT,status TEXT,tries INTEGER,next_at INTEGER,last_error TEXT);
CREATE TABLE accounts (id INTEGER, display_name TEXT, avatar_url TEXT,email TEXT);
INSERT INTO chat_messages(id,body,kind,status,account_id) VALUES(1,'hello','text','visible',1);
INSERT INTO chat_outbox VALUES(1,1,'send','same-txn','sending',0,1,NULL);`);
  const call = (path, options = {}) => mf.dispatchFetch('http://worker.test/' + path, options);
  const archive = { headers: { 'x-test-archive': '1' } };
  const stats = await call('link-stats', archive);
  assert.equal((await stats.json()).ok, true);
  await stats.waitUntil?.();
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM link_feeds').first('n'), 0);
  assert.equal((await call('chat/poll', archive)).status, 410);
  assert.equal(calls.length, 0);
  const { friends } = JSON.parse(readFileSync(new URL('../../src/data/links.json', import.meta.url)));
  for (const { url, visible } of friends) {
    if (visible === false || !url.startsWith('http')) continue;
    const r = await call('link-click', { method: 'POST', body: JSON.stringify({ url }) });
    assert.equal((await r.json()).ok, true, url);
  }
  await db.prepare('INSERT INTO mail_outbox VALUES(1,?,0,0,NULL,?)')
    .bind(Math.floor(Date.now() / 1000), JSON.stringify({ to: 'a@example.test', subject: 'test', text: 'test' })).run();
  const mail = await (await call('test-mail')).json();
  assert.equal(mail[0].sent + mail[1].sent, 1);
  assert.deepEqual(calls, ['https://mail.test/']);
  const bridge = await (await call('test-bridge')).json();
  assert.equal(bridge.sent, 1);
  assert.ok(calls[1].endsWith('/same-txn'));
  assert.equal(await db.prepare('SELECT status FROM chat_outbox').first('status'), 'done');
  assert.equal(await db.prepare('SELECT matrix_event_id FROM chat_messages').first('matrix_event_id'), 'test-event');
  console.log('Archive, friends, concurrent mail and Matrix recovery passed.');
} finally {
  await mf.dispose();
}
