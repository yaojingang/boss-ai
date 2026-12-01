-- 价目正文只追加；用量按组织业务日选择生效版本，再匹配模型规则。
CREATE TABLE boss.price_books (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL REFERENCES boss.orgs(id),
 version integer NOT NULL CHECK(version>0), effective_from date NOT NULL, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(org_id,id), UNIQUE(org_id,version), FOREIGN KEY(org_id,created_by) REFERENCES boss.members(org_id,id)
);
CREATE INDEX price_books_effective_idx ON boss.price_books(org_id,effective_from DESC,version DESC);
CREATE TABLE boss.price_items (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, price_book_id uuid NOT NULL,
 model_pattern varchar(100) NOT NULL CHECK(model_pattern=btrim(model_pattern) AND (model_pattern='*' OR model_pattern ~ '^[^*[:cntrl:]]+\*?$')),
 input integer NOT NULL CHECK(input>=0), output integer NOT NULL CHECK(output>=0),
 cache_read integer NOT NULL CHECK(cache_read>=0), cache_write integer NOT NULL CHECK(cache_write>=0),
 UNIQUE(org_id,id), UNIQUE(org_id,price_book_id,id), UNIQUE(org_id,price_book_id,model_pattern),
 FOREIGN KEY(org_id,price_book_id) REFERENCES boss.price_books(org_id,id)
);
ALTER TABLE boss.price_books ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.price_books FORCE ROW LEVEL SECURITY;
CREATE POLICY price_books_isolation ON boss.price_books USING(org_id=nullif(current_setting('boss.org_id',true),'')::uuid) WITH CHECK(org_id=nullif(current_setting('boss.org_id',true),'')::uuid);
ALTER TABLE boss.price_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE boss.price_items FORCE ROW LEVEL SECURITY;
CREATE POLICY price_items_isolation ON boss.price_items USING(org_id=nullif(current_setting('boss.org_id',true),'')::uuid) WITH CHECK(org_id=nullif(current_setting('boss.org_id',true),'')::uuid);
GRANT SELECT,INSERT ON boss.price_books,boss.price_items TO boss_runtime;

-- 四类费用先合算取整，再以最大余数分配整数分，保持分项可加。
CREATE FUNCTION boss.split_token_cost(p_input bigint,p_output bigint,p_read bigint,p_write bigint,r_input integer,r_output integer,r_read integer,r_write integer)
RETURNS bigint[] LANGUAGE sql IMMUTABLE STRICT AS $$
 WITH weights AS (
  SELECT value,ordinality,floor(value/1000000) AS base,mod(value,1000000) AS remainder
  FROM unnest(ARRAY[p_input::numeric*r_input,p_output::numeric*r_output,p_read::numeric*r_read,p_write::numeric*r_write]) WITH ORDINALITY t(value,ordinality)
 ), allocated AS (
  SELECT base,ordinality,row_number() OVER(ORDER BY remainder DESC,ordinality) AS rank,
   round(sum(value) OVER()/1000000)-sum(base) OVER() AS remaining FROM weights
 ) SELECT array_agg((base+CASE WHEN rank<=remaining THEN 1 ELSE 0 END)::bigint ORDER BY ordinality) FROM allocated
$$;
CREATE FUNCTION boss.price_usage(p_org uuid,p_model text,p_day date,p_input bigint,p_output bigint,p_read bigint,p_write bigint)
RETURNS TABLE(cost_minor bigint,cost_parts bigint[],price_book_id uuid,price_item_id uuid,price_sample boolean) LANGUAGE sql STABLE AS $$
 WITH book AS (SELECT id FROM boss.price_books WHERE org_id=p_org AND effective_from<=p_day ORDER BY effective_from DESC,version DESC LIMIT 1),
 item AS (SELECT i.* FROM boss.price_items i JOIN book b ON b.id=i.price_book_id WHERE i.org_id=p_org AND
  (i.model_pattern=p_model OR (right(i.model_pattern,1)='*' AND left(p_model,length(i.model_pattern)-1)=left(i.model_pattern,length(i.model_pattern)-1)))
  ORDER BY (i.model_pattern=p_model) DESC,length(i.model_pattern) DESC LIMIT 1),
 rates AS (SELECT i.price_book_id,i.id,coalesce(i.input,1500) AS input,coalesce(i.output,6000) AS output,coalesce(i.cache_read,150) AS cache_read,coalesce(i.cache_write,1800) AS cache_write FROM (SELECT 1) s LEFT JOIN item i ON true),
 priced AS (SELECT r.*,boss.split_token_cost(p_input,p_output,p_read,p_write,r.input,r.output,r.cache_read,r.cache_write) AS parts FROM rates r)
 SELECT parts[1]+parts[2]+parts[3]+parts[4],parts,priced.price_book_id,priced.id,priced.id IS NULL FROM priced
$$;
REVOKE ALL ON FUNCTION boss.split_token_cost(bigint,bigint,bigint,bigint,integer,integer,integer,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION boss.price_usage(uuid,text,date,bigint,bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION boss.split_token_cost(bigint,bigint,bigint,bigint,integer,integer,integer,integer),boss.price_usage(uuid,text,date,bigint,bigint,bigint,bigint) TO boss_runtime;

ALTER TABLE boss.usage_records ADD COLUMN cost_minor bigint NOT NULL DEFAULT 0 CHECK(cost_minor>=0),
 ADD COLUMN cost_parts bigint[] NOT NULL DEFAULT ARRAY[0,0,0,0]::bigint[],
 ADD COLUMN price_book_id uuid, ADD COLUMN price_item_id uuid, ADD COLUMN price_sample boolean NOT NULL DEFAULT true,
 ADD CONSTRAINT usage_records_price_book_fk FOREIGN KEY(org_id,price_book_id) REFERENCES boss.price_books(org_id,id),
 ADD CONSTRAINT usage_records_price_item_fk FOREIGN KEY(org_id,price_book_id,price_item_id) REFERENCES boss.price_items(org_id,price_book_id,id),
 ADD CONSTRAINT usage_records_price_basis CHECK((price_sample AND price_book_id IS NULL AND price_item_id IS NULL) OR (NOT price_sample AND price_book_id IS NOT NULL AND price_item_id IS NOT NULL)),
 ADD CONSTRAINT usage_records_cost_parts CHECK(array_ndims(cost_parts)=1 AND array_lower(cost_parts,1)=1 AND cardinality(cost_parts)=4 AND cost_parts[1]>=0 AND cost_parts[2]>=0 AND cost_parts[3]>=0 AND cost_parts[4]>=0 AND cost_parts[1]+cost_parts[2]+cost_parts[3]+cost_parts[4]=cost_minor);
ALTER TABLE boss.usage_daily ADD COLUMN cost_parts bigint[], ADD COLUMN price_item_id uuid, ADD COLUMN price_sample boolean NOT NULL DEFAULT true,
 ADD CONSTRAINT usage_daily_cost_safe CHECK(cost_minor>=0 AND cost_minor<=9007199254740991),
 ADD CONSTRAINT usage_daily_price_item_fk FOREIGN KEY(org_id,price_item_id) REFERENCES boss.price_items(org_id,id);
CREATE FUNCTION boss.set_usage_price() RETURNS trigger LANGUAGE plpgsql AS $$
 DECLARE zone text; priced record;
 BEGIN
  -- 原始字段先保留既有 NOT NULL 与非负约束的校验结果，再推导成本。
  IF NEW.input IS NULL OR NEW.output IS NULL OR NEW.cache_read IS NULL OR NEW.cache_write IS NULL OR NEW.input<0 OR NEW.output<0 OR NEW.cache_read<0 OR NEW.cache_write<0 THEN RETURN NEW; END IF;
  SELECT timezone INTO zone FROM boss.orgs WHERE id=NEW.org_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Organization not found' USING ERRCODE='23503'; END IF;
  SELECT * INTO priced FROM boss.price_usage(NEW.org_id,NEW.model,(NEW.bucket_start AT TIME ZONE zone)::date,NEW.input,NEW.output,NEW.cache_read,NEW.cache_write);
  IF priced.cost_minor>9007199254740991 THEN RAISE EXCEPTION 'Cost exceeds safe integer range' USING ERRCODE='22003'; END IF;
  NEW.cost_minor=priced.cost_minor;NEW.cost_parts=priced.cost_parts;NEW.price_book_id=priced.price_book_id;NEW.price_item_id=priced.price_item_id;NEW.price_sample=priced.price_sample;
  RETURN NEW;
 END
$$;
REVOKE ALL ON FUNCTION boss.set_usage_price() FROM PUBLIC;
CREATE TRIGGER usage_records_price BEFORE INSERT OR UPDATE ON boss.usage_records FOR EACH ROW EXECUTE FUNCTION boss.set_usage_price();
UPDATE boss.usage_records SET input=input;
WITH amounts AS (
 SELECT r.org_id,r.member_id,(r.bucket_start AT TIME ZONE o.timezone)::date AS day,r.tool,r.model,s.project,sum(r.cost_minor)::bigint AS cost,
 ARRAY[sum(r.cost_parts[1]),sum(r.cost_parts[2]),sum(r.cost_parts[3]),sum(r.cost_parts[4])]::bigint[] AS parts
 FROM boss.usage_records r JOIN boss.orgs o ON o.id=r.org_id JOIN boss.ai_sessions s ON s.org_id=r.org_id AND s.id=r.session_id GROUP BY 1,2,3,4,5,6
) UPDATE boss.usage_daily d SET cost_minor=a.cost,cost_parts=a.parts FROM amounts a
 WHERE d.org_id=a.org_id AND d.member_id=a.member_id AND d.local_date=a.day AND d.tool=a.tool AND d.model=a.model AND d.project=a.project;

-- 升级统一未确认任务的成本，确认内容和人工复核快照保留。
WITH amounts AS (
 SELECT t.org_id,t.id,sum(r.cost_minor)::bigint AS cost FROM boss.tasks t
 JOIN boss.orgs o ON o.id=t.org_id JOIN boss.task_sessions ts ON ts.org_id=t.org_id AND ts.task_id=t.id
 JOIN boss.usage_records r ON r.org_id=ts.org_id AND r.session_id=ts.session_id AND (r.bucket_start AT TIME ZONE o.timezone)::date=t.local_date
 WHERE NOT EXISTS(SELECT 1 FROM boss.daily_digests d WHERE d.org_id=t.org_id AND d.member_id=t.member_id AND d.local_date=t.local_date AND d.status='confirmed')
 GROUP BY t.org_id,t.id
) UPDATE boss.tasks t SET cost_minor=a.cost FROM amounts a WHERE t.org_id=a.org_id AND t.id=a.id;

-- 只校验受影响业务日前后 29 天，覆盖所有可能变化的 30 日汇总。
CREATE INDEX usage_daily_org_date_cost_idx ON boss.usage_daily(org_id,local_date);
CREATE INDEX tasks_org_date_cost_idx ON boss.tasks(org_id,local_date);
CREATE FUNCTION boss.usage_costs_safe(p_org uuid,p_days date[] DEFAULT NULL) RETURNS boolean LANGUAGE sql STABLE AS $$
 WITH bounds AS(SELECT min(d) AS first,max(d) AS last FROM unnest(p_days) d),
 daily AS(SELECT local_date,sum(cost_minor) AS amount FROM boss.usage_daily,bounds WHERE org_id=p_org AND (p_days IS NULL OR local_date BETWEEN first-29 AND last+29) GROUP BY local_date),
 totals AS(SELECT sum(amount) OVER(ORDER BY local_date RANGE BETWEEN interval '29 days' PRECEDING AND CURRENT ROW) AS amount FROM daily)
 SELECT NOT EXISTS(SELECT 1 FROM totals WHERE amount>9007199254740991)
$$;
CREATE FUNCTION boss.task_costs_safe(p_org uuid,p_days date[] DEFAULT NULL) RETURNS boolean LANGUAGE sql STABLE AS $$
 WITH bounds AS(SELECT min(d) AS first,max(d) AS last FROM unnest(p_days) d),
 daily AS(SELECT local_date,sum(cost_minor) AS amount FROM boss.tasks,bounds WHERE org_id=p_org AND (p_days IS NULL OR local_date BETWEEN first-29 AND last+29) GROUP BY local_date),
 totals AS(SELECT sum(amount) OVER(ORDER BY local_date RANGE BETWEEN interval '29 days' PRECEDING AND CURRENT ROW) AS amount FROM daily)
 SELECT NOT EXISTS(SELECT 1 FROM totals WHERE amount>9007199254740991)
$$;
REVOKE ALL ON FUNCTION boss.usage_costs_safe(uuid,date[]),boss.task_costs_safe(uuid,date[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION boss.usage_costs_safe(uuid,date[]),boss.task_costs_safe(uuid,date[]) TO boss_runtime;
DO $$ DECLARE target record; BEGIN
 FOR target IN SELECT id FROM boss.orgs LOOP
  IF NOT boss.usage_costs_safe(target.id) OR NOT boss.task_costs_safe(target.id) THEN
   RAISE EXCEPTION 'Cost total exceeds safe integer range' USING ERRCODE='22003';
  END IF;
 END LOOP;
END $$;
