-- 0046 · 离线推送订阅（Web Push）
--
-- 站点是静态的，浏览器关掉之后站内那点 Notification 就全哑了。
-- 这里存的是浏览器的 push endpoint（每个浏览器/每台设备一条），
-- 不存任何消息内容 —— 推送是「空载荷」的，Service Worker 收到后自己去拉。
CREATE TABLE IF NOT EXISTS chat_push_subs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  endpoint   TEXT    NOT NULL UNIQUE,
  p256dh     TEXT,
  auth       TEXT,
  ua         TEXT,
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  fail_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_push_acc ON chat_push_subs(account_id);
