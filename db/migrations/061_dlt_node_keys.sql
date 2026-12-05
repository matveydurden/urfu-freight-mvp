-- Модуль dlt: реестр открытых ключей узлов. Блок ссылается на ключ через signer = '<node_id>:<fingerprint>'.
-- Старые ключи не удаляются (ротация/потеря приватного ключа не ломает проверку прошлых блоков).
CREATE TABLE IF NOT EXISTS dlt_node_keys (
  key_id         text        PRIMARY KEY,           -- 'platform:1a2b3c4d5e6f7a8b'
  node_id        text        NOT NULL,              -- 'platform' | 'observer'
  fingerprint    char(16)    NOT NULL,              -- первые 16 hex SHA-256 от SPKI DER
  public_key_pem text        NOT NULL,              -- Ed25519 SPKI PEM (только открытый ключ)
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dlt_node_keys_node_idx ON dlt_node_keys (node_id, created_at);
