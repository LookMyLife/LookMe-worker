-- 为照片补充拍摄时刻的 UTC 偏移分钟（来自客户端拍摄时间的时区偏移），
-- 用于在生成摘要时判断一天中的时段（清晨/下午），避免仅凭画面光线误判。
-- captured_at_ms 仍是绝对时刻（UTC epoch 毫秒），不改为本地时间字符串。
-- 历史照片无此值，为 NULL，由分析版本的 fallback 时区处理。
ALTER TABLE photos ADD COLUMN captured_at_offset_min INTEGER
  CHECK(captured_at_offset_min IS NULL OR (captured_at_offset_min BETWEEN -840 AND 840));
