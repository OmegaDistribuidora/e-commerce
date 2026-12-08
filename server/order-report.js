import { timingSafeEqual } from 'node:crypto'
import { rateLimit } from 'express-rate-limit'

const exportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
})

function validExportToken(request) {
  const expected = String(process.env.ECOMMERCE_ORDER_EXPORT_TOKEN || '')
  const match = /^Bearer (\S+)$/i.exec(String(request.headers.authorization || ''))
  if (expected.length < 32 || !match) return false
  const supplied = Buffer.from(match[1])
  const configured = Buffer.from(expected)
  return supplied.length === configured.length && timingSafeEqual(supplied, configured)
}

const exportSql = `
  SELECT o.id AS id_pedido_ecommerce,
         o.winthor_order_number AS numero_pedido_winthor,
         o.parent_order_id AS id_pedido_pai_ecommerce,
         o.sale_type AS tipo_venda,
         o.customer_id AS id_cliente_ecommerce,
         c.external_id AS codigo_cliente_winthor,
         c.legal_name AS razao_social,
         c.trade_name AS nome_fantasia,
         c.document AS documento,
         c.email, c.phone AS telefone,
         c.postal_code AS cep, c.address_line AS endereco,
         c.address_number AS numero_endereco,
         c.address_complement AS complemento,
         c.neighborhood AS bairro, c.city AS cidade, c.state AS uf,
         o.status AS status_pedido,
         o.winthor_status_code AS codigo_status_winthor,
         o.winthor_status_label AS descricao_status_winthor,
         o.winthor_status_checked_at AS consulta_status_em,
         o.stock_branch AS filial_estoque,
         o.payment_plan AS plano_pagamento_codigo,
         o.payment_plan_label AS plano_pagamento_nome,
         o.charging_code AS cobranca_codigo,
         o.charging_label AS cobranca_nome,
         o.total AS valor_total, o.notes AS observacoes,
         o.created_at AS criado_em, o.updated_at AS atualizado_em,
         o.winthor_delivery_date AS previsao_entrega,
         o.winthor_released_at AS liberado_em,
         o.winthor_invoiced_at AS faturado_em,
         o.winthor_entered_at AS integrado_winthor_em,
         o.winthor_entered_by_staff_user_id AS integrado_por_usuario_id,
         o.cancelled_at AS cancelado_em, o.cancelled_by AS cancelado_por,
         o.winthor_send_status AS envio_winthor_status,
         o.winthor_send_error AS envio_winthor_erro,
         o.winthor_send_started_at AS envio_winthor_iniciado_em,
         o.referral_seller_code AS codigo_vendedor_indicacao,
         o.referral_seller_name AS nome_vendedor_indicacao,
         o.winthor_seller_code AS codigo_vendedor_winthor,
         o.winthor_seller_reason AS motivo_vendedor_winthor,
         oc.code AS cupom_codigo,
         oc.description AS cupom_descricao,
         oc.discount_type AS cupom_tipo_desconto,
         oc.discount_value AS cupom_valor_desconto,
         oc.eligible_subtotal AS cupom_base_elegivel,
         oc.discount_amount AS cupom_desconto_aplicado,
         to_jsonb(o) AS dados_pedido
  FROM orders o
  JOIN customers c ON c.id = o.customer_id
  LEFT JOIN order_coupons oc ON oc.order_id = o.id
  WHERE o.id > $1 AND o.id <= $2
  ORDER BY o.id
  LIMIT $3`

export function registerOrderReportRoute(app, pool) {
  app.get('/api/integrations/reports/orders', exportLimiter, async (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store')
    if (String(process.env.ECOMMERCE_ORDER_EXPORT_TOKEN || '').length < 32) {
      return response.status(503).json({ message: 'Exportação não configurada.' })
    }
    if (!validExportToken(request)) {
      return response.status(401).json({ message: 'Credencial inválida.' })
    }
    const afterId = Number(request.query.afterId ?? 0)
    const requestedMaxId = request.query.maxId == null ? null : Number(request.query.maxId)
    const limit = Number(request.query.limit ?? 500)
    if (!Number.isSafeInteger(afterId) || afterId < 0 ||
        (requestedMaxId !== null && (!Number.isSafeInteger(requestedMaxId) || requestedMaxId < 0)) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      return response.status(400).json({ message: 'Parâmetros inválidos.' })
    }
    try {
      const maxId = requestedMaxId ?? Number((await pool.query('SELECT COALESCE(MAX(id), 0) AS id FROM orders')).rows[0].id)
      const result = await pool.query(exportSql, [afterId, maxId, limit + 1])
      const hasMore = result.rows.length > limit
      return response.json({
        snapshotMaxId: maxId,
        orders: result.rows.slice(0, limit),
        hasMore,
      })
    } catch (error) {
      return next(error)
    }
  })
}
