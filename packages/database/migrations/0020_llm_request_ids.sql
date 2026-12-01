-- 保存供应商调用号用于查单，调用原文继续留在客户端与供应商边界内。
ALTER TABLE boss.llm_calls ADD COLUMN external_request_id varchar(200);
