-- 长亭 · 出站身份（2026-11-29）
--
-- 账号体系 v2 建号时用的是 `inhibit_login: true`（不落密码、也不留 token），
-- 所以「用用户自己的身份发消息」需要服务端替他签一个设备令牌。
-- 令牌用 AES-GCM 加密后存这里（密钥 `MATRIX_TOKEN_KEY`，只在 .dev.vars 里）。
--
-- `matrix_sender` 记的是**这条消息当初用哪个身份发出去的**（Matrix user id，
-- 访客共用的那条记空）：撤回必须用同一个 token，否则 Synapse 回 403。
ALTER TABLE accounts ADD COLUMN matrix_token TEXT;
ALTER TABLE chat_messages ADD COLUMN matrix_sender TEXT;
