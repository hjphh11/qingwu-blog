-- 长亭 · 互联大厅的在线状态（2026-12-21）
--
-- 左栏「此刻在长亭」原来只列本站 `chat_presence`，所以永远只有本站那几个人；
-- 大厅（Matrix 房间）里其它站的人谁在线，从来没进过我们的库。
--
-- 这张表存从 Matrix `/sync` 的 `m.presence` 事件里拿到的状态：
--   online / unavailable / offline，加上 last_active_ago 算出的最近活跃时间。
-- `nick` 只是顺手缓存（presence 事件里带 displayname，或 joined_members 的
-- display_name）；头像仍走 `/api/chat/avatar/:mxid` 代理，不存字节。
--
-- 行数 = 大厅成员数（一百来个），全量覆盖写，不做历史。
CREATE TABLE IF NOT EXISTS chat_remote_presence (
  mxid       TEXT PRIMARY KEY,                      -- 完整 Matrix 用户 ID
  presence   TEXT NOT NULL DEFAULT 'offline',       -- online | unavailable | offline
  active     INTEGER NOT NULL DEFAULT 0,            -- currently_active（0/1）
  active_at  INTEGER NOT NULL DEFAULT 0,            -- 最近活跃时刻（毫秒）
  nick       TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_remote_presence_state
  ON chat_remote_presence(presence, active DESC, active_at DESC);

-- 单行元信息：上一次做全量 presence 快照的时间（每 10 分钟补一次，防增量丢事件）
CREATE TABLE IF NOT EXISTS chat_remote_presence_meta (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  synced_at INTEGER NOT NULL DEFAULT 0
);
