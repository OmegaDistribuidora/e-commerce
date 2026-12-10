// Quantities are stored in units. Dividing by each product's package size only
// when comparing a box limit preserves fractions across products and orders.
export const campaignMeasure = (lines, basis) => lines.reduce((sum, line) => sum +
  Number(line.units) / (basis === 'boxes' ? Math.max(1, Number(line.product?.units_per_box || line.units_per_box)) : 1), 0)

export function normalizeCampaignLimit(value, basis, products) {
  if (value == null || !products.length) return value
  const steps = products.map((product) => {
    const multiple = Math.max(1, Number(product.sales_multiple_branch_1 || product.sales_multiple || 1))
    return basis === 'boxes' ? multiple / Math.max(1, Number(product.units_per_box || 1)) : multiple
  })
  if (!steps.every((step) => Math.abs(step - steps[0]) < 1e-8)) return value
  return Math.round(Math.floor((Number(value) + 1e-8) / steps[0]) * steps[0] * 1000000) / 1000000
}

export async function campaignUsage(database, codes, customerCode) {
  if (!codes.length) return new Map()
  const result = await database.query(`SELECT u.campaign_code,
    COALESCE(SUM(u.quantity_units-u.released_units),0)::numeric AS total_units,
    COALESCE(SUM((u.quantity_units-u.released_units)::numeric/u.units_per_box),0)::numeric AS total_boxes,
    COALESCE(SUM(u.quantity_units-u.released_units) FILTER (WHERE u.customer_external_id=$2),0)::numeric AS customer_units,
    COALESCE(SUM((u.quantity_units-u.released_units)::numeric/u.units_per_box) FILTER (WHERE u.customer_external_id=$2),0)::numeric AS customer_boxes
    FROM discount_campaign_usage u JOIN orders o ON o.id=u.order_id
    JOIN discount_campaigns dc ON dc.external_id=u.campaign_code
    WHERE u.campaign_code=ANY($1::integer[])
      AND ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo')::date BETWEEN dc.starts_on AND dc.ends_on
    GROUP BY u.campaign_code`, [codes, customerCode || -1])
  return new Map(result.rows.map((row) => [Number(row.campaign_code), row]))
}

export function campaignRemaining(campaign, usage) {
  const remaining = (limit, basis, key) => limit == null ? Infinity
    : Math.max(0, Number(limit) - Number(usage?.[`${key}_${basis}`] || 0))
  return { customer: remaining(campaign.customer_limit, campaign.customer_limit_basis, 'customer'),
    total: remaining(campaign.total_limit, campaign.total_limit_basis, 'total') }
}

export function campaignLimitExceeded(campaign, lines, usage) {
  const remaining = campaignRemaining(campaign, usage)
  const customer = campaignMeasure(lines, campaign.customer_limit_basis)
  const total = campaignMeasure(lines, campaign.total_limit_basis)
  return customer > remaining.customer + 1e-7 || total > remaining.total + 1e-7
}

export function campaignHasCapacity(campaign, products, usage) {
  const minimum = Number(campaign.rule_type === 'buy_get' ? campaign.buy_quantity : campaign.threshold_quantity)
  const thresholdBasis = campaign.threshold_basis || 'units'
  const remaining = campaignRemaining(campaign, usage)
  // A bounded reachability search covers combinations of different sales multiples.
  // Values are expressed in one millionth of the selected measure.
  const steps = products.map((product) => {
    const multiple = Math.max(1, Number(product.sales_multiple_branch_1 || product.sales_multiple || 1))
    const box = Math.max(1, Number(product.units_per_box || 1))
    return { units: multiple, boxes: multiple / box }
  }).filter((step) => step.units > 0)
  const distinctSteps = [...new Map(steps.map((step) => [`${step.units}:${Math.round(step.boxes * 1000000)}`, step])).values()]
  if (!steps.length || remaining.customer <= 0 || remaining.total <= 0) return false
  const budget = Math.min(200000, Math.ceil(minimum * (thresholdBasis === 'boxes' ? 100 : 1)))
  // For large minima use a direct product check first; common campaigns finish here.
  for (const step of distinctSteps) {
    const count = Math.ceil(minimum / (thresholdBasis === 'boxes' ? step.boxes : step.units))
    if (count * (campaign.customer_limit_basis === 'boxes' ? step.boxes : step.units) <= remaining.customer + 1e-7
      && count * (campaign.total_limit_basis === 'boxes' ? step.boxes : step.units) <= remaining.total + 1e-7) return true
  }
  if (budget >= 200000 || distinctSteps.length > 100) return false
  // Different box sizes can make a combination possible even when no product alone fits.
  const queue = [{ units: 0, boxes: 0 }]
  const seen = new Set(['0:0'])
  for (let index = 0; index < queue.length && index < 200000; index++) {
    const current = queue[index]
    for (const step of distinctSteps) {
      const units = current.units + step.units
      const boxes = current.boxes + step.boxes
      if ((campaign.customer_limit_basis === 'boxes' ? boxes : units) > remaining.customer + 1e-7
        || (campaign.total_limit_basis === 'boxes' ? boxes : units) > remaining.total + 1e-7) continue
      if ((thresholdBasis === 'boxes' ? boxes : units) >= minimum - 1e-7) return true
      const key = `${units}:${Math.round(boxes * 1000000)}`
      if (!seen.has(key)) { seen.add(key); queue.push({ units, boxes }) }
    }
  }
  return false
}

export async function releaseCampaignUsage(database, orderId) {
  await database.query(`UPDATE discount_campaign_usage SET released_units=quantity_units
    WHERE order_id=$1 AND released_units<quantity_units`, [orderId])
  // A buy/get gift may be a separate bonus order. If that order is cancelled
  // independently, restore only its qualifying purchase quantities.
  await database.query(`UPDATE discount_campaign_usage SET released_units=quantity_units
    WHERE order_id=(SELECT parent_order_id FROM orders WHERE id=$1)
      AND campaign_code IN (SELECT campaign_code FROM order_items WHERE order_id=$1 AND is_gift=TRUE AND campaign_code IS NOT NULL)
      AND released_units<quantity_units`, [orderId])
}
