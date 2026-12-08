CREATE TABLE IF NOT EXISTS filial.pedidos_ecommerce (
  id_pedido_ecommerce BIGINT PRIMARY KEY,
  numero_pedido_winthor BIGINT,
  id_pedido_pai_ecommerce BIGINT,
  tipo_venda SMALLINT,
  id_cliente_ecommerce BIGINT,
  codigo_cliente_winthor INTEGER,
  razao_social TEXT,
  nome_fantasia TEXT,
  documento TEXT,
  email TEXT,
  telefone TEXT,
  cep TEXT,
  endereco TEXT,
  numero_endereco TEXT,
  complemento TEXT,
  bairro TEXT,
  cidade TEXT,
  uf TEXT,
  status_pedido TEXT,
  codigo_status_winthor TEXT,
  descricao_status_winthor TEXT,
  consulta_status_em TIMESTAMPTZ,
  filial_estoque INTEGER,
  plano_pagamento_codigo TEXT,
  plano_pagamento_nome TEXT,
  cobranca_codigo TEXT,
  cobranca_nome TEXT,
  valor_total NUMERIC(14,2),
  observacoes TEXT,
  criado_em TIMESTAMPTZ,
  atualizado_em TIMESTAMPTZ,
  previsao_entrega DATE,
  liberado_em TIMESTAMPTZ,
  faturado_em TIMESTAMPTZ,
  integrado_winthor_em TIMESTAMPTZ,
  integrado_por_usuario_id BIGINT,
  cancelado_em TIMESTAMPTZ,
  cancelado_por TEXT,
  envio_winthor_status TEXT,
  envio_winthor_erro TEXT,
  envio_winthor_iniciado_em TIMESTAMPTZ,
  codigo_vendedor_indicacao INTEGER,
  nome_vendedor_indicacao TEXT,
  codigo_vendedor_winthor INTEGER,
  motivo_vendedor_winthor TEXT,
  cupom_codigo TEXT,
  cupom_descricao TEXT,
  cupom_tipo_desconto TEXT,
  cupom_valor_desconto NUMERIC(14,2),
  cupom_base_elegivel NUMERIC(14,2),
  cupom_desconto_aplicado NUMERIC(14,2),
  dados_pedido JSONB NOT NULL,
  sincronizado_em TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_pedidos_ecommerce_cliente
  ON filial.pedidos_ecommerce (codigo_cliente_winthor, criado_em DESC);
CREATE INDEX IF NOT EXISTS idx_pedidos_ecommerce_indicacao
  ON filial.pedidos_ecommerce (codigo_vendedor_indicacao, criado_em DESC)
  WHERE codigo_vendedor_indicacao IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pedidos_ecommerce_numero_winthor
  ON filial.pedidos_ecommerce (numero_pedido_winthor);

COMMENT ON TABLE filial.pedidos_ecommerce IS
  'Espelho dos cabeçalhos de pedidos do e-commerce; uma linha por pedido, sem itens.';

GRANT SELECT ON filial.pedidos_ecommerce TO omega_api_readonly;
