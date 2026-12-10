import { managedCampaignSchema } from './validation.js'
import { normalizedCity, refreshManagedCampaignProducts } from './managed-campaigns.js'
import { campaignHasCapacity, campaignRemaining, campaignUsage, normalizeCampaignLimit } from './campaign-limits.js'

async function sourceQuery(sql, params, maxRows = 100) {
  const url = String(process.env.OMEGA_API_URL || '').trim().replace(/\/$/, '')
  const key = String(process.env.OMEGA_API_KEY || '').trim()
  if (!url || !key) throw new Error('A consulta de clientes e cidades não está disponível no momento.')
  const response = await fetch(`${url}/v1/query`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': key, 'X-Client-Name': 'omega-ecommerce' },
    body: JSON.stringify({ sql, params, max_rows: maxRows }), signal: AbortSignal.timeout(12000),
  })
  if (!response.ok) throw new Error('Não foi possível consultar os cadastros comerciais.')
  const data = await response.json()
  return (data.rows || []).map((values) => Object.fromEntries((data.columns || []).map((column, index) => [column, values[index]])))
}

const campaignFields = `id,external_id,name,description,rule_type,scope_type,target_values,reward_product_codes,reward_items,allow_repeat,
 discount_value,threshold_basis,threshold_quantity,customer_limit,customer_limit_basis,total_limit,total_limit_basis,buy_quantity,free_quantity,allowed_customer_ids,
 allowed_cities,exclude_network_customers,starts_on,ends_on,active,created_at,updated_at`

function campaignJson(row) {
  return {
    id: Number(row.id), code: Number(row.external_id), name: row.name || row.description,
    description: row.description, ruleType: row.rule_type, scopeType: row.scope_type,
    targetValues: (row.target_values || []).map(Number), rewardProductCodes: (row.reward_product_codes || []).map(Number),
    rewardItems: (row.reward_items || []).map((item) => ({ code: Number(item.code), quantity: Number(item.quantity) })),
    allowRepeat: Boolean(row.allow_repeat),
    discountValue: Number(row.discount_value), thresholdBasis: row.threshold_basis,
    customerLimit: row.customer_limit == null ? null : Number(row.customer_limit), customerLimitBasis: row.customer_limit_basis,
    totalLimit: row.total_limit == null ? null : Number(row.total_limit), totalLimitBasis: row.total_limit_basis,
    thresholdQuantity: Number(row.threshold_quantity), buyQuantity: Number(row.buy_quantity),
    freeQuantity: Number(row.free_quantity), allowedCustomerIds: (row.allowed_customer_ids || []).map(Number),
    allowedCities: row.allowed_cities || [], excludeNetworkCustomers: Boolean(row.exclude_network_customers), startsOn: row.starts_on instanceof Date ? row.starts_on.toISOString().slice(0, 10) : String(row.starts_on).slice(0, 10),
    endsOn: row.ends_on instanceof Date ? row.ends_on.toISOString().slice(0, 10) : String(row.ends_on).slice(0, 10), active: Boolean(row.active),
    createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

export function registerCampaignRoutes(app, pool, requireMarketingAccess) {
  app.get('/api/staff/campaigns/balances', requireMarketingAccess, async (_request, response, next) => {
    try {
      const result = await pool.query(`SELECT external_id,total_limit,total_limit_basis FROM discount_campaigns
        WHERE origin='ecommerce' AND total_limit IS NOT NULL`)
      const codes = result.rows.map((row) => Number(row.external_id))
      const usage = await campaignUsage(pool, codes, null)
      return response.json({ balances: result.rows.map((row) => ({
        code: Number(row.external_id), remaining: campaignRemaining(row, usage.get(Number(row.external_id))).total,
      })) })
    } catch (error) { return next(error) }
  })
  app.post('/api/staff/campaigns/preview', requireMarketingAccess, async (request, response, next) => {
    try {
      const scope = request.body?.scopeType
      const targets = request.body?.targetValues
      if (!['products', 'sections', 'suppliers'].includes(scope) || !Array.isArray(targets) || targets.length > 5000
        || !targets.every((value) => Number.isSafeInteger(value) && value > 0)) {
        return response.status(400).json({ message: 'Seleção de produtos inválida.' })
      }
      const column = scope === 'products' ? 'external_id' : scope === 'sections' ? 'section_code' : 'supplier_id'
      const result = await pool.query(`SELECT p.external_id AS code,p.name,p.units_per_box,
          MIN(pr.price) AS min_price,MAX(pr.price) AS max_price
        FROM products p LEFT JOIN region_prices rp ON rp.product_id=p.id
        LEFT JOIN LATERAL (VALUES (rp.price_1),(rp.price_2),(rp.price_3),(rp.price_4),
          (rp.price_5),(rp.price_6),(rp.price_7)) pr(price) ON pr.price>0
        WHERE p.active=TRUE AND p.${column}=ANY($1::integer[])
        GROUP BY p.external_id,p.name,p.units_per_box ORDER BY p.name`, [targets])
      return response.json({ products: result.rows.map((row) => ({ code: Number(row.code), name: row.name,
        unitsPerBox: Number(row.units_per_box), minPrice: row.min_price == null ? null : Number(row.min_price),
        maxPrice: row.max_price == null ? null : Number(row.max_price) })) })
    } catch (error) { return next(error) }
  })
  app.get('/api/staff/campaigns', requireMarketingAccess, async (_request, response, next) => {
    try {
      const result = await pool.query(`SELECT ${campaignFields} FROM discount_campaigns WHERE origin='ecommerce' ORDER BY updated_at DESC,id DESC`)
      const limitedCodes = result.rows.filter((row) => row.total_limit != null).map((row) => Number(row.external_id))
      const usage = await campaignUsage(pool, limitedCodes, null)
      const campaigns = await Promise.all(result.rows.map(async (row) => {
        const productResult = await pool.query(
          `SELECT p.external_id AS code,p.name,p.brand,p.supplier_id
           FROM discount_campaign_products cp JOIN products p ON p.id=cp.product_id
           WHERE cp.campaign_id=$1 AND p.active=TRUE ORDER BY p.name`, [row.id],
        )
        return { ...campaignJson(row), totalRemaining: row.total_limit == null ? null
          : campaignRemaining(row, usage.get(Number(row.external_id))).total,
          products: productResult.rows.map((product) => ({
          code: Number(product.code), name: product.name, brand: product.brand, supplierId: Number(product.supplier_id),
        })) }
      }))
      return response.json({ campaigns })
    } catch (error) { return next(error) }
  })

  app.get('/api/staff/campaigns/options', requireMarketingAccess, async (request, response, next) => {
    try {
      const kind = String(request.query.kind || '')
      const q = String(request.query.q || '').trim().slice(0, 100)
      if (kind === 'clients') {
        const codes = String(request.query.codes || '').split(',').filter(Boolean)
        if (codes.length) {
          if (codes.length > 100 || codes.some((code) => !/^\d{1,10}$/.test(code) || Number(code) < 1)) {
            return response.status(400).json({ message: 'Lista de clientes inválida.' })
          }
          const rows = await sourceQuery(
            `SELECT DISTINCT ON (codcli) codcli AS code, COALESCE(NULLIF(fantasia,''),cliente) AS name, cidade AS city
             FROM filial.dcliente WHERE codcli=ANY(%s::int[]) ORDER BY codcli,name LIMIT 100`,
            [codes.map(Number)], 100,
          )
          return response.json({ options: rows.map((row) => ({ code: Number(row.code), name: row.name, city: row.city })) })
        }
        if (q.length < 2) return response.json({ options: [] })
        const exactCode = /^\d+$/.test(q) ? Number(q) : -1
        const rows = await sourceQuery(
          `SELECT DISTINCT ON (codcli) codcli AS code, COALESCE(NULLIF(fantasia,''),cliente) AS name, cidade AS city
           FROM filial.dcliente WHERE codcli=%s OR cliente ILIKE %s OR fantasia ILIKE %s
           ORDER BY codcli,name LIMIT 100`, [exactCode, `%${q}%`, `%${q}%`], 100,
        )
        return response.json({ options: rows.map((row) => ({ code: Number(row.code), name: row.name, city: row.city })) })
      }
      if (kind === 'cities') {
        const rows = await sourceQuery(
          `SELECT DISTINCT cidade AS name FROM filial.dcliente
           WHERE cidade IS NOT NULL AND TRIM(cidade)<>'' AND cidade ILIKE %s
           ORDER BY name LIMIT 200`, [`%${q}%`], 200,
        )
        return response.json({ options: rows.map((row) => ({ name: row.name })) })
      }
      return response.status(400).json({ message: 'Tipo de seleção inválido.' })
    } catch (error) { return next(error) }
  })

  async function save(request, response, next) {
    const parsed = managedCampaignSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const item = parsed.data
    const targets = [...new Set(item.targetValues)]
    const rewardItems = item.ruleType === 'buy_get' ? item.rewardItems : []
    const rewards = rewardItems.map((reward) => reward.code)
    const customerIds = [...new Set(item.allowedCustomerIds)]
    const cities = [...new Set(item.allowedCities.map(normalizedCity))]
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const matched = await client.query(
        `SELECT COUNT(DISTINCT ${item.scopeType === 'products' ? 'external_id' : item.scopeType === 'sections' ? 'section_code' : 'supplier_id'})::int AS count
         FROM products WHERE active=TRUE AND ${item.scopeType === 'products' ? 'external_id' : item.scopeType === 'sections' ? 'section_code' : 'supplier_id'}=ANY($1::integer[])`, [targets],
      )
      if (Number(matched.rows[0].count) !== targets.length) {
        await client.query('ROLLBACK')
        return response.status(400).json({ message: 'Um ou mais produtos, seções ou fornecedores não estão disponíveis no catálogo ativo.' })
      }
      const participantResult = await client.query(`SELECT external_id,units_per_box,sales_multiple,sales_multiple_branch_1
        FROM products WHERE active=TRUE AND ${item.scopeType === 'products' ? 'external_id' : item.scopeType === 'sections' ? 'section_code' : 'supplier_id'}=ANY($1::integer[])`, [targets])
      const participants = participantResult.rows
      const customerLimit = normalizeCampaignLimit(item.customerLimit, item.customerLimitBasis, participants)
      const totalLimit = normalizeCampaignLimit(item.totalLimit, item.totalLimitBasis, participants)
      if ((customerLimit != null && customerLimit <= 0) || (totalLimit != null && totalLimit <= 0)) {
        await client.query('ROLLBACK')
        return response.status(400).json({ message: 'O limite ajustado pelo múltiplo ficou em zero. Aumente a quantidade.' })
      }
      // Each limit must permit at least one order to reach the campaign minimum.
      const canReach = campaignHasCapacity({
        rule_type: item.ruleType,threshold_basis:item.thresholdBasis,threshold_quantity:item.thresholdQuantity,
        buy_quantity:item.buyQuantity,customer_limit:customerLimit,customer_limit_basis:item.customerLimitBasis,
        total_limit:totalLimit,total_limit_basis:item.totalLimitBasis,
      }, participants, null)
      if (!canReach && (customerLimit != null || totalLimit != null)) {
        await client.query('ROLLBACK')
        return response.status(400).json({ message: 'Os limites não permitem atingir o mínimo da campanha em um novo pedido.' })
      }
      if (rewards.length) {
        const available = await client.query('SELECT external_id FROM products WHERE active=TRUE AND external_id=ANY($1::integer[])', [rewards])
        if (available.rows.length !== rewards.length) {
          await client.query('ROLLBACK')
          return response.status(400).json({ message: 'Um ou mais produtos gratuitos não estão disponíveis.' })
        }
      }
      if (customerIds.length) {
        for (let offset = 0; offset < customerIds.length; offset += 100) {
          const batch = customerIds.slice(offset, offset + 100)
          const rows = await sourceQuery('SELECT DISTINCT codcli AS code FROM filial.dcliente WHERE codcli=ANY(%s::int[])', [batch], 100)
          if (new Set(rows.map((row) => Number(row.code))).size !== batch.length) {
            await client.query('ROLLBACK')
            return response.status(400).json({ message: 'Um ou mais códigos de cliente não foram encontrados.' })
          }
        }
      }
      let id = Number(request.params.id || 0)
      if (id) {
        const exists = await client.query("SELECT id FROM discount_campaigns WHERE id=$1 AND origin='ecommerce' FOR UPDATE", [id])
        if (!exists.rows.length) { await client.query('ROLLBACK'); return response.status(404).json({ message: 'Campanha não encontrada.' }) }
      } else {
        if (process.env.DATABASE_URL) await client.query("SELECT pg_advisory_xact_lock(hashtext('omega_ecommerce_campaign_code'))")
        const nextCode = await client.query('SELECT GREATEST(COALESCE(MAX(external_id),0)+1,1000000) AS code FROM discount_campaigns')
        const created = await client.query("INSERT INTO discount_campaigns (external_id,name,description,starts_on,ends_on,origin) VALUES ($1,$2,$3,$4,$5,'ecommerce') RETURNING id", [nextCode.rows[0].code, item.name, item.description, item.startsOn, item.endsOn])
        id = Number(created.rows[0].id)
      }
      const saved = await client.query(
        `UPDATE discount_campaigns SET name=$2,description=$3,rule_type=$4,scope_type=$5,target_values=$6,
         reward_product_codes=$7,reward_items=$18::jsonb,allow_repeat=$19,discount_value=$8,threshold_basis=$9,threshold_quantity=$10,
         buy_quantity=$11,free_quantity=$12,allowed_customer_ids=$13,allowed_cities=$14,exclude_network_customers=$20,
         starts_on=$15,ends_on=$16,active=$17,customer_limit=$21,customer_limit_basis=$22,total_limit=$23,total_limit_basis=$24,updated_at=CURRENT_TIMESTAMP
         WHERE id=$1 AND origin='ecommerce' RETURNING ${campaignFields}`,
        [id,item.name,item.description,item.ruleType,item.scopeType,targets,rewards,item.discountValue,
          item.thresholdBasis,item.ruleType === 'buy_get' ? item.buyQuantity : item.thresholdQuantity,item.buyQuantity,rewardItems.reduce((sum, reward) => sum + reward.quantity, 0) || 1,customerIds,cities,
          item.startsOn,item.endsOn,item.active,JSON.stringify(rewardItems),item.ruleType === 'buy_get' && item.allowRepeat,item.excludeNetworkCustomers,
          customerLimit,item.customerLimitBasis,totalLimit,item.totalLimitBasis],
      )
      await refreshManagedCampaignProducts(client, id)
      await client.query('COMMIT')
      return response.json({ campaign: campaignJson(saved.rows[0]) })
    } catch (error) { await client.query('ROLLBACK'); return next(error) }
    finally { client.release() }
  }
  app.post('/api/staff/campaigns', requireMarketingAccess, save)
  app.put('/api/staff/campaigns/:id', requireMarketingAccess, save)
  app.delete('/api/staff/campaigns/:id', requireMarketingAccess, async (request, response, next) => {
    try {
      const result = await pool.query("DELETE FROM discount_campaigns WHERE id=$1 AND origin='ecommerce' RETURNING id", [request.params.id])
      return result.rowCount ? response.status(204).end() : response.status(404).json({ message: 'Campanha não encontrada.' })
    } catch (error) { return next(error) }
  })
}
