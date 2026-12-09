-- Vínculo manual e automático entre o cliente do Confec e o contato do Ploomes.
-- Execute no Supabase antes de usar a integração Ploomes.

CREATE TABLE IF NOT EXISTS marketplace_cliente_map (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cliente_id UUID NOT NULL REFERENCES clientes_azoup(id) ON DELETE CASCADE,
  marketplace VARCHAR(50) NOT NULL DEFAULT 'ploomes',
  integracao_id UUID NOT NULL REFERENCES marketplace_integracao(id) ON DELETE CASCADE,
  cadastro_id UUID NOT NULL REFERENCES clientes_cadastros(id) ON DELETE CASCADE,
  external_contact_id VARCHAR(50) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (integracao_id, external_contact_id)
);

CREATE INDEX IF NOT EXISTS idx_marketplace_cliente_map_cadastro
  ON marketplace_cliente_map (cliente_id, cadastro_id);

ALTER TABLE marketplace_cliente_map ENABLE ROW LEVEL SECURITY;

CREATE POLICY marketplace_cliente_map_select ON marketplace_cliente_map
  FOR SELECT USING (cliente_id = get_my_cliente_id());
