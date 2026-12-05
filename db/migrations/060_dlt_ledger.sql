-- Модуль dlt: локальный append-only реестр (LocalLedger). Обе реплики (узел платформы и узел-наблюдатель)
-- в MVP живут в одной БД с разным node_id; в бою реплика наблюдателя — в его собственной инфраструктуре / peer Fabric.
-- В таблице НЕТ ПДн: только order_id, SHA-256, время, минуты, суммы в копейках, коды статусов (см. docs/dlt.md).

CREATE TABLE IF NOT EXISTS dlt_blocks (
  node_id         text        NOT NULL,             -- 'platform' | 'observer'
  idx             integer     NOT NULL CHECK (idx >= 1),
  ts              text        NOT NULL,             -- ISO-8601 UTC ровно в том виде, в котором он захэширован
  prev_hash       char(64)    NOT NULL,
  record_hash     char(64)    NOT NULL,
  hash            char(64)    NOT NULL,
  idempotency_key char(64)    NOT NULL,
  signer          text        NOT NULL,
  signature       text        NOT NULL,             -- Ed25519(base64) узла платформы над hash
  endorsement     text,                             -- подпись наблюдателя над hash (только в реплике observer)
  order_id        text        NOT NULL,
  kind            text        NOT NULL,
  doc_hash        char(64),
  record          jsonb       NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (node_id, idx),
  CONSTRAINT dlt_blocks_idem_uniq UNIQUE (node_id, idempotency_key),
  CONSTRAINT dlt_blocks_hash_fmt CHECK (hash ~ '^[0-9a-f]{64}$' AND prev_hash ~ '^[0-9a-f]{64}$' AND record_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS dlt_blocks_order_idx ON dlt_blocks (node_id, order_id, idx);
CREATE INDEX IF NOT EXISTS dlt_blocks_doc_hash_idx ON dlt_blocks (doc_hash) WHERE doc_hash IS NOT NULL;

-- Append-only: UPDATE/DELETE запрещены. Исключение — демо подмены/восстановления (DLT_DEMO_TAMPER=1),
-- которое явно выставляет dlt.allow_rewrite=on в рамках своего запроса.
CREATE OR REPLACE FUNCTION dlt_blocks_append_only() RETURNS trigger AS $$
BEGIN
  IF current_setting('dlt.allow_rewrite', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'dlt_blocks is append-only (% запрещён)', TG_OP USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS dlt_blocks_append_only_trg ON dlt_blocks;
CREATE TRIGGER dlt_blocks_append_only_trg
  BEFORE UPDATE OR DELETE ON dlt_blocks
  FOR EACH ROW EXECUTE FUNCTION dlt_blocks_append_only();
