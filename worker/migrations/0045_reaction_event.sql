-- 0045 · 表情回应出站要记住「大厅里那条 m.reaction 的 event_id」
--
-- 取消表情时只能 redact **我们发的那条 reaction 事件**（Synapse 不许撤别人的事件），
-- 所以点下去时拿到的 event_id 必须落库，不然取消只能「发一个相反的表情」——那是脏数据。
ALTER TABLE chat_reactions ADD COLUMN matrix_event_id TEXT;
