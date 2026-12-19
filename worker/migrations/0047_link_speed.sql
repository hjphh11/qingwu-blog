-- 友链测速（服务器侧探测结果）
--
-- 背景：以前「友链速度」是访客浏览器进视口时各自 fetch favicon 测的
-- （src/pages/links/index.astro 的 initLinkSpeed）；2026-12-19 起改成
-- Worker 在香港机定时探测，每天两次（12 小时间隔），访客只读这份结果。
--
-- latency_ms：>=0 为耗时毫秒（favicon 请求到响应头的时间）；-1 表示请求失败 / 超时。
-- ⚠️ 这是「机房 → 对方站」的延迟，不是访客本机延迟；看相对快慢可以，别当绝对值。
-- ⚠️ link_feeds.latency_ms 是 2026 年更早一次实验留下的列（当时 Worker 在 CF 边缘，
--    测出来 12 个站全 3.6~4.9s 没有区分度，整条回滚，列一直空闲），本项目不写它。
CREATE TABLE IF NOT EXISTS link_speed (
  url        TEXT PRIMARY KEY,
  latency_ms INTEGER NOT NULL,
  checked_at INTEGER NOT NULL
);
