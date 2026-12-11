import { z } from 'zod'

const scope = z.enum(['all', 'products', 'suppliers', 'departments', 'sections'])
const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100
const cents = (value) => Math.round(Number(value) * 100)
const fromCents = (value) => value / 100

export const cashbackCampaignSchema = z.object({
  internalName: z.string().trim().min(3).max(160),
  title: z.string().trim().min(3).max(160),
  budget: z.coerce.number().positive().max(999999999),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }),
  state: z.enum(['draft', 'active', 'paused', 'ended']).default('draft'),
  customerCodes: z.array(z.coerce.number().int().positive()).max(100000).default([]),
  earnScope: scope.default('all'),
  earnValues: z.array(z.coerce.number().int().positive()).max(5000).default([]),
  excludedProductCodes: z.array(z.coerce.number().int().positive()).max(5000).default([]),
  excludeNetworkCustomers: z.boolean().default(true),
  excludeClubDiscount: z.boolean().default(true),
  excludeCoupon: z.boolean().default(true),
  earnType: z.enum(['percent', 'per_order', 'per_unit', 'per_box']),
  earnValue: z.coerce.number().positive().max(1000000),
  minimumQuantity: z.coerce.number().int().positive().max(1000000).default(1),
  minimumScope: z.enum(['eligible', 'cart']).default('eligible'),
  capPerOrder: z.coerce.number().positive().nullable().default(null),
  capPerCustomer: z.coerce.number().positive().nullable().default(null),
  delayDays: z.coerce.number().int().min(0).max(365).default(15),
  boxFractional: z.boolean().default(false),
  combineSkus: z.boolean().default(false),
  allowStack: z.boolean().default(false),
  validityDays: z.coerce.number().int().min(1).max(730).default(90),
  spendScope: scope.default('all'),
  spendValues: z.array(z.coerce.number().int().positive()).max(5000).default([]),
  minRedeemOrder: z.coerce.number().nonnegative().default(0),
  maxRedeemPercent: z.coerce.number().min(0).max(100).default(20),
  maxRedeemAmount: z.coerce.number().positive().nullable().default(null),
}).superRefine((value, context) => {
  if (new Date(value.endsAt) <= new Date(value.startsAt)) context.addIssue({ code: 'custom', path: ['endsAt'], message: 'O fim deve ser posterior ao início.' })
  if (value.earnType === 'percent' && value.earnValue > 100) context.addIssue({ code: 'custom', path: ['earnValue'], message: 'O percentual não pode passar de 100%.' })
  if (value.earnScope !== 'all' && !value.earnValues.length) context.addIssue({ code: 'custom', path: ['earnValues'], message: 'Selecione os produtos participantes.' })
  if (value.spendScope !== 'all' && !value.spendValues.length) context.addIssue({ code: 'custom', path: ['spendValues'], message: 'Selecione onde o crédito poderá ser usado.' })
})

const campaignColumns = [
  'internal_name', 'title', 'budget', 'starts_at', 'ends_at', 'state', 'customer_codes',
  'earn_scope', 'earn_values', 'excluded_product_codes', 'exclude_network_customers',
  'exclude_club_discount', 'exclude_coupon', 'earn_type', 'earn_value',
  'minimum_quantity', 'minimum_scope', 'cap_per_order', 'cap_per_customer',
  'delay_days', 'box_fractional', 'combine_skus', 'allow_stack', 'validity_days',
  'spend_scope', 'spend_values', 'min_redeem_order', 'max_redeem_percent',
  'max_redeem_amount',
]
const campaignKeys = [
  'internalName', 'title', 'budget', 'startsAt', 'endsAt', 'state', 'customerCodes',
  'earnScope', 'earnValues', 'excludedProductCodes', 'excludeNetworkCustomers',
  'excludeClubDiscount', 'excludeCoupon', 'earnType', 'earnValue',
  'minimumQuantity', 'minimumScope', 'capPerOrder', 'capPerCustomer',
  'delayDays', 'boxFractional', 'combineSkus', 'allowStack', 'validityDays',
  'spendScope', 'spendValues', 'minRedeemOrder', 'maxRedeemPercent',
  'maxRedeemAmount',
]
function publicCampaign(row) {
  const result = { id: Number(row.id), version: Number(row.version) }
  const numeric = new Set(['budget', 'earn_value', 'cap_per_order', 'cap_per_customer',
    'min_redeem_order', 'max_redeem_percent', 'max_redeem_amount'])
  campaignColumns.forEach((column, index) => {
    const value = row[column]
    result[campaignKeys[index]] = ['earn_values', 'spend_values'].includes(column)
      ? (value || []).map(Number)
      : numeric.has(column) && value != null ? Number(value)
      : value instanceof Date ? value.toISOString() : value
  })
  return result
}
function numberSet(values) { return new Set((values || []).map(Number)) }
function matches(scopeType, values, product) {
  const codes = numberSet(values)
  if (scopeType === 'all') return true
  if (scopeType === 'products') return codes.has(Number(product.external_id))
  if (scopeType === 'suppliers') return codes.has(Number(product.supplier_id))
  if (scopeType === 'departments') return codes.has(Number(product.department_code))
  if (scopeType === 'sections') return codes.has(Number(product.section_code))
  return false
}
function lineEligible(campaign, line) {
  return !line.isGift && Number(line.lineTotal) > 0
    && !numberSet(campaign.excluded_product_codes).has(Number(line.product.external_id))
    && !(campaign.exclude_club_discount && Number(line.discountAmount || 0) > 0)
    && matches(campaign.earn_scope, campaign.earn_values, line.product)
}
function campaignEligible(campaign, customerCode, isNetwork, hasCoupon) {
  return !(campaign.exclude_network_customers && isNetwork)
    && !(campaign.exclude_coupon && hasCoupon)
    && (!(campaign.customer_codes || []).length || numberSet(campaign.customer_codes).has(Number(customerCode)))
}
function allocateProportionally(totalCents, lines, basis) {
  if (!lines.length || totalCents <= 0) return []
  const denominator = lines.reduce((sum, line) => sum + Math.max(0, basis(line)), 0)
  if (!denominator) return lines.map(() => 0)
  let left = totalCents
  return lines.map((line, index) => {
    const share = index === lines.length - 1 ? left : Math.min(left, Math.round(totalCents * basis(line) / denominator))
    left -= share
    return share
  })
}
function couponShares(lines, coupon) {
  const paid = lines.filter((line) => !line.isGift && line.lineTotal > 0)
  const shares = allocateProportionally(cents(coupon?.discountAmount || 0), paid, (entry) => cents(entry.lineTotal))
  return new Map(paid.map((line, index) => [line, shares[index]]))
}

// A pure calculation shared by quote and the locked checkout transaction.
export function calculateCashbackAwards(campaigns, lines, context) {
  if (context.redeeming) return []
  const paid = lines.filter((line) => !line.isGift && line.lineTotal > 0)
  const couponByLine = couponShares(lines, context.coupon)
  const candidates = []
  for (const campaign of campaigns) {
    if (!campaignEligible(campaign, context.customerCode, context.isNetwork, Boolean(context.coupon))) continue
    const eligible = paid.filter((line) => lineEligible(campaign, line))
    if (!eligible.length) continue
    const measured = campaign.minimum_scope === 'cart' ? paid : eligible
    if (measured.reduce((sum, line) => sum + Number(line.units), 0) < Number(campaign.minimum_quantity)) continue
    const net = (line) => Math.max(0, cents(line.lineTotal) - (couponByLine.get(line) || 0))
    let amounts
    if (campaign.earn_type === 'percent') {
      amounts = eligible.map((line) => Math.round(net(line) * Number(campaign.earn_value) / 100))
    } else if (campaign.earn_type === 'per_unit') {
      amounts = eligible.map((line) => cents(campaign.earn_value) * Number(line.units))
    } else if (campaign.earn_type === 'per_box') {
      if (campaign.combine_skus) {
        const boxes = eligible.reduce((sum, line) => sum + Number(line.units) / Math.max(1, Number(line.product.units_per_box)), 0)
        const total = Math.round(cents(campaign.earn_value) * (campaign.box_fractional ? boxes : Math.floor(boxes)))
        amounts = allocateProportionally(total, eligible, (line) => Number(line.units) / Math.max(1, Number(line.product.units_per_box)))
      } else {
        amounts = eligible.map((line) => {
          const boxes = Number(line.units) / Math.max(1, Number(line.product.units_per_box))
          return Math.round(cents(campaign.earn_value) * (campaign.box_fractional ? boxes : Math.floor(boxes)))
        })
      }
    } else {
      amounts = allocateProportionally(cents(campaign.earn_value), eligible, net)
    }
    const available = Math.min(
      Number(campaign.cap_per_order) > 0 ? cents(campaign.cap_per_order) : Infinity,
      Number(campaign.cap_per_customer) > 0 ? Math.max(0, cents(campaign.cap_per_customer) - cents(campaign.customer_used || 0)) : Infinity,
      Math.max(0, cents(campaign.budget) - cents(campaign.budget_used || 0)),
    )
    for (let index = 0; index < eligible.length; index += 1) {
      const amount = Math.min(available, amounts[index], net(eligible[index]))
      if (amount > 0) candidates.push({ campaign, line: eligible[index], cents: amount })
    }
  }
  const byLine = new Map()
  for (const candidate of candidates) {
    const list = byLine.get(candidate.line) || []
    list.push(candidate)
    byLine.set(candidate.line, list)
  }
  const selected = [...byLine.values()].flatMap((list) => {
    list.sort((a, b) => b.cents - a.cents || Number(a.campaign.id) - Number(b.campaign.id))
    return [list[0], ...list.slice(1).filter((item) => list[0].campaign.allow_stack && item.campaign.allow_stack)]
  })
  const remaining = new Map()
  const lineRemaining = new Map(paid.map((line) => [line, Math.max(0, cents(line.lineTotal) - (couponByLine.get(line) || 0))]))
  return selected.flatMap((item) => {
    const id = Number(item.campaign.id)
    if (!remaining.has(id)) remaining.set(id, Math.min(
      Number(item.campaign.cap_per_order) > 0 ? cents(item.campaign.cap_per_order) : Infinity,
      Number(item.campaign.cap_per_customer) > 0 ? Math.max(0, cents(item.campaign.cap_per_customer) - cents(item.campaign.customer_used || 0)) : Infinity,
      Math.max(0, cents(item.campaign.budget) - cents(item.campaign.budget_used || 0)),
    ))
    const amount = Math.min(item.cents, remaining.get(id), lineRemaining.get(item.line) || 0)
    remaining.set(id, remaining.get(id) - amount)
    lineRemaining.set(item.line, (lineRemaining.get(item.line) || 0) - amount)
    return amount > 0 ? [{ ...item, cents: amount, amount: fromCents(amount) }] : []
  })
}

export async function liveCashbackCampaigns(database, { lock = false } = {}) {
  const result = await database.query(`SELECT c.*,
      COALESCE((SELECT SUM(CASE WHEN a.status='cancelled' THEN 0 WHEN a.status='pending' THEN a.planned_amount ELSE a.confirmed_amount END)
        FROM cashback_awards a WHERE a.campaign_id=c.id),0) AS budget_used
    FROM cashback_campaigns c
    WHERE c.state='active' AND c.starts_at<=CURRENT_TIMESTAMP AND c.ends_at>CURRENT_TIMESTAMP
    ORDER BY c.id${lock ? ' FOR UPDATE OF c' : ''}`)
  return result.rows
}

export async function customerCashbackUsage(database, campaignIds, customerId) {
  if (!campaignIds.length) return new Map()
  const result = await database.query(`SELECT campaign_id,COALESCE(SUM(CASE WHEN status='pending' THEN planned_amount ELSE confirmed_amount END),0) AS used
    FROM cashback_awards WHERE campaign_id=ANY($1::bigint[]) AND customer_id=$2 AND status<>'cancelled'
    GROUP BY campaign_id`, [campaignIds, customerId])
  return new Map(result.rows.map((row) => [Number(row.campaign_id), Number(row.used)]))
}

export async function cashbackOffersForProducts(database, products, customer, pricing) {
  const offers = new Map()
  if (!customer || !products.length || pricing?.isBlocked) return offers
  const campaigns = await liveCashbackCampaigns(database)
  const usage = await customerCashbackUsage(database, campaigns.map((campaign) => campaign.id), customer.id)
  for (const product of products) {
    if ((pricing?.restrictedSupplierIds || []).includes(Number(product.supplier_id))) continue
    const matching = campaigns.filter((campaign) => campaignEligible(campaign, customer.external_id, pricing?.isNetworkCustomer, false)
      && cents(campaign.budget) > cents(campaign.budget_used)
      && (campaign.cap_per_customer == null || cents(campaign.cap_per_customer) > cents(usage.get(Number(campaign.id)) || 0))
      && !numberSet(campaign.excluded_product_codes).has(Number(product.external_id))
      && matches(campaign.earn_scope, campaign.earn_values, product))
    if (matching.length) offers.set(Number(product.id), matching.map((campaign) => ({
      campaignId: Number(campaign.id), title: campaign.title, earnType: campaign.earn_type,
      earnValue: Number(campaign.earn_value), minimumQuantity: Number(campaign.minimum_quantity),
      minimumScope: campaign.minimum_scope, delayDays: Number(campaign.delay_days),
      validityDays: Number(campaign.validity_days), spendScope: campaign.spend_scope,
      maxRedeemPercent: Number(campaign.max_redeem_percent),
      excludeClubDiscount: campaign.exclude_club_discount, excludeCoupon: campaign.exclude_coupon,
      capPerOrder: campaign.cap_per_order == null ? null : Number(campaign.cap_per_order),
    })))
  }
  return offers
}

export async function availableCredits(database, customerId, { lock = false } = {}) {
  const result = await database.query(`SELECT a.*
    FROM cashback_awards a
    WHERE a.customer_id=$1 AND a.status='available' AND a.remaining_amount>0
      AND a.expires_at>CURRENT_TIMESTAMP
    ORDER BY a.expires_at ASC,a.id ASC${lock ? ' FOR UPDATE OF a' : ''}`, [customerId])
  return result.rows.map((row) => {
    const rules = row.rules_snapshot
    return { ...row, campaign_title: rules.title, spend_scope: rules.spendScope,
      spend_values: rules.spendValues, min_redeem_order: rules.minRedeemOrder,
      max_redeem_percent: rules.maxRedeemPercent, max_redeem_amount: rules.maxRedeemAmount }
  })
}

export function calculateCashbackRedemption(credits, lines, orderTotal, coupon, maxDiscountPercent) {
  const paid = lines.filter((line) => !line.isGift && Number(line.lineTotal) > 0)
  const couponByLine = couponShares(lines, coupon)
  const capacity = new Map(paid.map((line) => {
    // Same table-price ceiling used by the WinThor order API; rounding is
    // conservative so we never promise more redemption than it accepts.
    const tablePrice = Number(line.taxIncreasePercent || 0) > 0
      ? money(Number(line.tablePrice) * (1 + Number(line.taxIncreasePercent) / 100))
      : Number(line.tablePrice)
    const floor = Math.ceil(cents(tablePrice * Number(line.units) * (1 - maxDiscountPercent / 100)))
    return [line, Math.max(0, cents(line.lineTotal) - (couponByLine.get(line) || 0) - Math.max(1, floor))]
  }))
  const allocations = []
  const orderLimit = Math.floor(cents(orderTotal) * Math.max(0, ...credits.map((item) => Number(item.max_redeem_percent))) / 100)
  let orderRemaining = Math.min(cents(orderTotal) - 1, orderLimit)
  const campaignRemaining = new Map()
  for (const credit of credits) {
    if (Number(orderTotal) < Number(credit.min_redeem_order)) continue
    const campaignId = Number(credit.campaign_id)
    if (!campaignRemaining.has(campaignId)) campaignRemaining.set(campaignId,
      credit.max_redeem_amount == null ? Infinity : cents(credit.max_redeem_amount))
    let remaining = Math.min(cents(credit.remaining_amount), orderRemaining,
      Math.max(0, Math.floor(cents(orderTotal) * Number(credit.max_redeem_percent) / 100) -
        allocations.filter((item) => Number(credits.find((entry) => Number(entry.id) === item.awardId)?.campaign_id) === campaignId)
          .reduce((sum, item) => sum + item.cents, 0)),
      campaignRemaining.get(campaignId))
    for (const line of paid) {
      if (!matches(credit.spend_scope, credit.spend_values, line.product)) continue
      const amount = Math.min(remaining, capacity.get(line) || 0)
      if (amount <= 0) continue
      allocations.push({ awardId: Number(credit.id), line, cents: amount })
      capacity.set(line, capacity.get(line) - amount)
      remaining -= amount
      orderRemaining -= amount
      campaignRemaining.set(campaignId, campaignRemaining.get(campaignId) - amount)
      if (remaining === 0) break
    }
  }
  const totalCents = Math.min(cents(orderTotal) - 1, allocations.reduce((sum, item) => sum + item.cents, 0))
  let left = totalCents
  return allocations.flatMap((item) => {
    const amount = Math.min(left, item.cents)
    left -= amount
    return amount > 0 ? [{ ...item, cents: amount, amount: fromCents(amount) }] : []
  })
}

export async function cashbackQuote(database, { lines, customer, isNetwork, coupon, total, maxDiscountPercent }) {
  const campaigns = await liveCashbackCampaigns(database)
  const usage = await customerCashbackUsage(database, campaigns.map((item) => item.id), customer.id)
  for (const campaign of campaigns) campaign.customer_used = usage.get(Number(campaign.id)) || 0
  const credits = await availableCredits(database, customer.id)
  const redemption = Number.isFinite(maxDiscountPercent)
    ? calculateCashbackRedemption(credits, lines, total, coupon, maxDiscountPercent) : []
  const awards = calculateCashbackAwards(campaigns, lines, {
    customerCode: customer.external_id, isNetwork, coupon, redeeming: false,
  })
  const conditions = [...new Map(awards.map((item) => [Number(item.campaign.id), item.campaign])).values()]
    .map((campaign) => ({ campaignId: Number(campaign.id), version: Number(campaign.version),
      title: campaign.title, delayDays: Number(campaign.delay_days),
      validityDays: Number(campaign.validity_days), spendScope: campaign.spend_scope,
      maxRedeemPercent: Number(campaign.max_redeem_percent),
      maxRedeemAmount: campaign.max_redeem_amount == null ? null : Number(campaign.max_redeem_amount),
      minRedeemOrder: Number(campaign.min_redeem_order) }))
  return {
    available: money(credits.reduce((sum, item) => sum + Number(item.remaining_amount), 0)),
    maximum: money(redemption.reduce((sum, item) => sum + item.amount, 0)),
    earning: money(awards.reduce((sum, item) => sum + item.amount, 0)),
    conditions,
  }
}

export async function reserveCashbackCheckout(database, { orderId, customer, lines, itemIds, isNetwork, coupon, total, requestedAmount, maxDiscountPercent, expectedCampaigns = [] }) {
  const campaigns = await liveCashbackCampaigns(database, { lock: true })
  const usage = await customerCashbackUsage(database, campaigns.map((item) => item.id), customer.id)
  for (const campaign of campaigns) campaign.customer_used = usage.get(Number(campaign.id)) || 0
  const credits = await availableCredits(database, customer.id, { lock: true })
  const allocations = Number.isFinite(maxDiscountPercent)
    ? calculateCashbackRedemption(credits, lines, total, coupon, maxDiscountPercent) : []
  const maximum = cents(allocations.reduce((sum, item) => sum + item.amount, 0))
  const requested = cents(requestedAmount)
  if (requested < 0 || requested > maximum) {
    const error = new Error('O saldo ou o limite de cashback mudou. Revise o pedido antes de confirmar.')
    error.status = 409
    throw error
  }
  let left = requested
  const byAward = new Map()
  const byItem = new Map()
  for (const allocation of allocations) {
    const amount = Math.min(left, allocation.cents)
    if (amount <= 0) continue
    byAward.set(allocation.awardId, (byAward.get(allocation.awardId) || 0) + amount)
    const itemId = itemIds.get(allocation.line)
    byItem.set(itemId, (byItem.get(itemId) || 0) + amount)
    left -= amount
  }
  for (const [awardId, amount] of byAward) {
    const updated = await database.query(`UPDATE cashback_awards SET remaining_amount=remaining_amount-$1,updated_at=CURRENT_TIMESTAMP
      WHERE id=$2 AND status='available' AND expires_at>CURRENT_TIMESTAMP AND remaining_amount >= $1`, [fromCents(amount), awardId])
    if (!updated.rowCount) {
      const error = new Error('O saldo de cashback mudou. Revise o pedido antes de confirmar.')
      error.status = 409
      throw error
    }
    await database.query(`INSERT INTO cashback_redemptions(order_id,award_id,customer_id,amount)
      VALUES($1,$2,$3,$4)`, [orderId, awardId, customer.id, fromCents(amount)])
  }
  for (const [itemId, amount] of byItem) {
    await database.query(`INSERT INTO cashback_order_discounts(order_id,order_item_id,amount)
      VALUES($1,$2,$3)`, [orderId, itemId, fromCents(amount)])
  }
  if (requested) return { spent: fromCents(requested), earning: 0 }
  const awards = calculateCashbackAwards(campaigns, lines, {
    customerCode: customer.external_id, isNetwork, coupon, redeeming: false,
  })
  const actualVersions = [...new Map(awards.map((item) => [Number(item.campaign.id), item.campaign])).values()]
    .map((campaign) => `${Number(campaign.id)}:${Number(campaign.version)}`).sort()
  const expectedVersions = expectedCampaigns.map((campaign) => `${Number(campaign.campaignId)}:${Number(campaign.version)}`).sort()
  if (actualVersions.join('|') !== expectedVersions.join('|')) {
    const error = new Error('As condições de cashback mudaram. Revise o pedido antes de confirmar.')
    error.status = 409
    throw error
  }
  for (const award of awards) {
    const campaign = award.campaign
    if (Date.now() >= new Date(campaign.ends_at).getTime()) {
      const error = new Error('A oferta de cashback terminou. Revise o pedido antes de confirmar.')
      error.status = 409
      throw error
    }
    const snapshot = publicCampaign(campaign)
    await database.query(`INSERT INTO cashback_awards
      (campaign_id,order_id,order_item_id,customer_id,product_id,product_code,ordered_units,planned_amount,rules_snapshot)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [campaign.id, orderId, itemIds.get(award.line), customer.id,
      award.line.product.id, award.line.product.external_id, award.line.units, award.amount, JSON.stringify(snapshot)])
  }
  return { spent: 0, earning: money(awards.reduce((sum, item) => sum + item.amount, 0)) }
}

export async function releaseCashbackOnCancel(database, orderId) {
  await database.query(`UPDATE cashback_awards SET status='cancelled',remaining_amount=0,updated_at=CURRENT_TIMESTAMP
    WHERE order_id=$1 AND status='pending'`, [orderId])
  const returned = await database.query(`UPDATE cashback_redemptions SET status='released',updated_at=CURRENT_TIMESTAMP
    WHERE order_id=$1 AND status='reserved' RETURNING award_id,amount`, [orderId])
  for (const item of returned.rows) {
    await database.query(`UPDATE cashback_awards SET remaining_amount=remaining_amount+$1,updated_at=CURRENT_TIMESTAMP
      WHERE id=$2`, [item.amount, item.award_id])
  }
}

function confirmedCents(award, netUnits, fiscalNetAmount) {
  const planned = cents(award.planned_amount)
  const ordered = Number(award.ordered_units)
  if (!ordered || !netUnits) return 0
  const rules = award.rules_snapshot
  const netCeiling = Number.isFinite(fiscalNetAmount) ? Math.max(0, cents(fiscalNetAmount)) : Infinity
  if (rules.earnType === 'per_box' && !rules.combineSkus) {
    const boxes = netUnits / Math.max(1, Number(award.units_per_box))
    return Math.min(planned, netCeiling, Math.round(cents(rules.earnValue) * (rules.boxFractional ? boxes : Math.floor(boxes))))
  }
  if (rules.earnType === 'per_unit') return Math.min(planned, netCeiling, cents(rules.earnValue) * netUnits)
  if (rules.earnType === 'percent' && Number.isFinite(fiscalNetAmount))
    return Math.min(planned, netCeiling, Math.round(netCeiling * Number(rules.earnValue) / 100))
  return Math.min(planned, netCeiling, Math.round(planned * netUnits / ordered))
}

// Rebuild the promised benefit from the quantities actually invoiced. Grouped
// rewards must be recalculated as a group: prorating each line can grant a
// fixed per-order reward after its minimum is no longer met.
export function confirmedCashbackAmounts(awards, fiscalItems) {
  const groups = new Map()
  for (const award of awards) {
    const list = groups.get(Number(award.campaign_id)) || []
    list.push(award)
    groups.set(Number(award.campaign_id), list)
  }
  const actual = new Map()
  for (const group of groups.values()) {
    const rules = group[0].rules_snapshot
    const entries = group.map((award) => {
      const item = fiscalItems.get(Number(award.product_code))
      const invoiced = Math.max(0, Number(item?.quantidadeFaturada || 0))
      const returned = Math.max(0, Number(item?.quantidadeDevolvida || 0))
      return { award, units: Math.max(0, Math.min(Number(award.ordered_units), invoiced - returned)) }
    })
    const totalUnits = entries.reduce((sum, entry) => sum + entry.units, 0)
    // For a cart-wide minimum, the fiscal response includes all billed SKUs.
    const measured = rules.minimumScope === 'cart'
      ? [...fiscalItems.values()].reduce((sum, item) => sum + Math.max(0, Number(item.quantidadeFaturada || 0) - Number(item.quantidadeDevolvida || 0)), 0)
      : totalUnits
    if (measured < Number(rules.minimumQuantity)) {
      for (const entry of entries) actual.set(Number(entry.award.id), 0)
      continue
    }
    if (rules.earnType === 'per_order' || (rules.earnType === 'per_box' && rules.combineSkus)) {
      const basis = entries.map((entry) => rules.earnType === 'per_box'
        ? entry.units / Math.max(1, Number(entry.award.units_per_box))
        : entry.units / Math.max(1, Number(entry.award.ordered_units)) * cents(entry.award.planned_amount))
      const boxes = basis.reduce((sum, value) => sum + value, 0)
      const raw = rules.earnType === 'per_order' ? cents(rules.earnValue)
        : Math.round(cents(rules.earnValue) * (rules.boxFractional ? boxes : Math.floor(boxes)))
      const reserved = group.reduce((sum, award) => sum + cents(award.planned_amount), 0)
      const netValue = entries.reduce((sum, entry) => {
        const item = fiscalItems.get(Number(entry.award.product_code))
        return sum + (item ? (item.valorLiquido == null ? Infinity : Math.max(0, cents(item.valorLiquido))) : 0)
      }, 0)
      const shares = allocateProportionally(Math.min(raw, reserved, netValue), entries, (entry) => basis[entries.indexOf(entry)])
      entries.forEach((entry, index) => actual.set(Number(entry.award.id), shares[index]))
      continue
    }
    for (const entry of entries) {
      const item = fiscalItems.get(Number(entry.award.product_code))
      actual.set(Number(entry.award.id), confirmedCents(entry.award, entry.units,
        item?.valorLiquido == null ? NaN : Number(item.valorLiquido)))
    }
  }
  return actual
}

export async function reconcileCashback(pool, fetchFiscal) {
  const batch = await pool.query(`SELECT o.id,o.winthor_order_number,o.status,o.winthor_invoiced_at,MIN(a.updated_at) AS checked_at
    FROM cashback_awards a JOIN orders o ON o.id=a.order_id
    WHERE (a.status IN ('pending','available','review','adjusted') OR (a.status='expired' AND EXISTS
      (SELECT 1 FROM cashback_redemptions r WHERE r.award_id=a.id AND r.status='spent')))
      AND o.status IN ('sent','delivered') AND o.winthor_order_number IS NOT NULL
    GROUP BY o.id,o.winthor_order_number,o.status,o.winthor_invoiced_at
    ORDER BY checked_at ASC LIMIT 100`)
  const numbers = batch.rows.map((row) => Number(row.winthor_order_number))
  const fiscal = numbers.length ? await fetchFiscal(numbers) : { itens: [] }
  const byOrder = new Map()
  for (const item of fiscal.itens || []) {
    const number = Number(item.numped)
    const items = byOrder.get(number) || new Map()
    items.set(Number(item.codprod), item)
    byOrder.set(number, items)
  }
  for (const order of batch.rows) {
    if (!['sent', 'delivered'].includes(order.status)) continue
    const items = byOrder.get(Number(order.winthor_order_number))
    if (!items?.size) {
      await pool.query(`UPDATE cashback_awards SET updated_at=CURRENT_TIMESTAMP
        WHERE order_id=$1 AND status IN ('pending','available','expired')`, [order.id])
      continue // API unavailable/incomplete: never infer invoice from order quantity.
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const paidItems = await client.query(`SELECT p.external_id,SUM(oi.units) AS units
        FROM order_items oi JOIN products p ON p.id=oi.product_id
        WHERE oi.order_id=$1 AND oi.is_gift=FALSE AND oi.line_total>0
        GROUP BY p.external_id`, [order.id])
      const invoiceComplete = paidItems.rows.every((line) =>
        Number(items.get(Number(line.external_id))?.quantidadeFaturada || 0) >= Number(line.units))
      const settled = invoiceComplete || order.status === 'delivered'
      const awards = await client.query(`SELECT a.*,oi.units_per_box,
        (SELECT COALESCE(SUM(r.amount),0) FROM cashback_redemptions r
          WHERE r.award_id=a.id AND r.status<>'released') AS spent_amount
        FROM cashback_awards a JOIN order_items oi ON oi.id=a.order_item_id
        WHERE a.order_id=$1 ORDER BY a.id FOR UPDATE OF a`, [order.id])
      const confirmed = confirmedCashbackAmounts(awards.rows, items)
      for (const award of awards.rows) {
        if (award.status === 'cancelled' || award.status === 'expired') continue
        const item = items.get(Number(award.product_code))
        const invoiced = Math.max(0, Number(item?.quantidadeFaturada || 0))
        const returned = Math.max(0, Number(item?.quantidadeDevolvida || 0))
        const netUnits = Math.max(0, Math.min(Number(award.ordered_units), invoiced - returned))
        const actual = confirmed.get(Number(award.id)) || 0
        const previous = cents(award.confirmed_amount)
        const delta = actual - previous
        const groupDates = award.rules_snapshot.earnType === 'per_order'
          || (award.rules_snapshot.earnType === 'per_box' && award.rules_snapshot.combineSkus)
          ? awards.rows.filter((other) => Number(other.campaign_id) === Number(award.campaign_id))
            .map((other) => items.get(Number(other.product_code))?.ultimoFaturamento).filter(Boolean)
          : []
        const fiscalDate = groupDates.length
          ? groupDates.sort().at(-1)
          : item?.primeiroFaturamento || item?.ultimoFaturamento
        const invoiceAt = fiscalDate
          ? new Date(`${String(fiscalDate).slice(0, 10)}T12:00:00-03:00`)
          : order.winthor_invoiced_at ? new Date(order.winthor_invoiced_at) : new Date(NaN)
        if (!Number.isFinite(invoiceAt.getTime())) continue
        const availableAt = new Date(invoiceAt.getTime() + Number(award.rules_snapshot.delayDays) * 86400000)
        const expiresAt = new Date(availableAt.getTime() + Number(award.rules_snapshot.validityDays) * 86400000)
        if (award.status === 'pending') {
          const nowAvailable = settled && Date.now() >= availableAt.getTime()
          await client.query(`UPDATE cashback_awards SET confirmed_amount=$2,reversed_amount=$3,
            remaining_amount=$4,status=$5,invoice_at=$6,available_at=$7,expires_at=$8,updated_at=CURRENT_TIMESTAMP
            WHERE id=$1`, [award.id, fromCents(actual), fromCents(Math.max(0, cents(award.planned_amount) - actual)),
            nowAvailable ? fromCents(actual) : 0, actual === 0 && settled ? 'cancelled' : nowAvailable ? 'available' : 'pending', invoiceAt, availableAt, expiresAt])
        } else if (delta !== 0) {
          const spent = cents(award.spent_amount)
          const newRemaining = award.status === 'expired' ? 0 : Math.max(0, actual - spent)
          const shortfall = Math.max(0, spent - actual)
          const newStatus = shortfall > 0 ? 'review'
            : award.status === 'review' ? (newRemaining > 0 && new Date(award.expires_at) > new Date() ? 'available' : 'adjusted')
              : award.status
          await client.query(`UPDATE cashback_awards SET confirmed_amount=$2,reversed_amount=$3,
            remaining_amount=$4,status=$5,updated_at=CURRENT_TIMESTAMP WHERE id=$1`,
          [award.id, fromCents(actual), fromCents(Math.max(0, cents(award.planned_amount) - actual)),
            fromCents(newRemaining), newStatus])
          if (shortfall > 0) {
            await client.query(`INSERT INTO cashback_manual_reviews(award_id,customer_id,amount,reason)
              VALUES($1,$2,$3,'Devolução após uso do cashback')
              ON CONFLICT (award_id,reason) DO UPDATE SET amount=EXCLUDED.amount,resolved_at=NULL,resolved_by=NULL`,
            [award.id, award.customer_id, fromCents(shortfall)])
          } else if (award.status === 'review') {
            await client.query(`UPDATE cashback_manual_reviews SET resolved_at=CURRENT_TIMESTAMP
              WHERE award_id=$1 AND resolved_at IS NULL`, [award.id])
          }
        } else {
          await client.query(`UPDATE cashback_awards SET updated_at=CURRENT_TIMESTAMP WHERE id=$1`, [award.id])
        }
      }
      await client.query(`UPDATE cashback_redemptions SET status='spent',updated_at=CURRENT_TIMESTAMP
        WHERE order_id=$1 AND status='reserved'`, [order.id])
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  }
  await pool.query(`UPDATE cashback_awards SET status='expired',remaining_amount=0,updated_at=CURRENT_TIMESTAMP
    WHERE status='available' AND expires_at<=CURRENT_TIMESTAMP`)
}

export function registerCashbackRoutes(app, pool, requireCommercialAccess, canActivateCampaign) {
  app.get('/api/staff/cashback/campaigns', requireCommercialAccess, async (_request, response, next) => {
    try {
      const result = await pool.query(`SELECT c.*,
        COALESCE((SELECT SUM(CASE WHEN a.status='cancelled' THEN 0 WHEN a.status='pending' THEN a.planned_amount ELSE a.confirmed_amount END)
          FROM cashback_awards a WHERE a.campaign_id=c.id),0) AS budget_used
        FROM cashback_campaigns c ORDER BY c.created_at DESC`)
      response.json({ campaigns: result.rows.map((row) => ({ ...publicCampaign(row), budgetUsed: Number(row.budget_used) })) })
    } catch (error) { next(error) }
  })
  const save = async (request, response, next) => {
    const parsed = cashbackCampaignSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const value = parsed.data
    try {
      if (value.state === 'active' && !(await canActivateCampaign())) {
        return response.status(503).json({ message: 'A conferência de faturamento está indisponível. Salve como rascunho e tente ativar quando a integração voltar.' })
      }
      const params = campaignKeys.map((key) => ['earnValues', 'spendValues'].includes(key) ? value[key].map(String) : value[key])
      let result
      if (request.params.id) {
        // Rules already promised in existing orders stay in each award snapshot.
        const locked = await pool.connect()
        try {
          await locked.query('BEGIN')
          const current = await locked.query('SELECT id FROM cashback_campaigns WHERE id=$1 FOR UPDATE', [request.params.id])
          if (!current.rows.length) { await locked.query('ROLLBACK'); return response.status(404).json({ message: 'Campanha não encontrada.' }) }
          const commitments = await locked.query(`SELECT COALESCE(SUM(CASE WHEN status='cancelled' THEN 0
            WHEN status='pending' THEN planned_amount ELSE confirmed_amount END),0) AS used
            FROM cashback_awards WHERE campaign_id=$1`, [request.params.id])
          if (cents(value.budget) < cents(commitments.rows[0].used)) {
            await locked.query('ROLLBACK')
            return response.status(409).json({ message: 'O orçamento não pode ficar abaixo do cashback já reservado ou confirmado.' })
          }
          result = await locked.query(`UPDATE cashback_campaigns SET ${campaignColumns.map((column, index) => `${column}=$${index + 1}`).join(',')},version=version+1,updated_at=CURRENT_TIMESTAMP
            WHERE id=$${params.length + 1} RETURNING *`, [...params, request.params.id])
          await locked.query('COMMIT')
        } catch (error) { await locked.query('ROLLBACK'); throw error }
        finally { locked.release() }
      } else {
        result = await pool.query(`INSERT INTO cashback_campaigns(${campaignColumns.join(',')},created_by)
          VALUES(${params.map((_, index) => `$${index + 1}`).join(',')},$${params.length + 1}) RETURNING *`, [...params, request.staff.id])
      }
      if (!result.rows.length) return response.status(404).json({ message: 'Campanha não encontrada.' })
      response.json({ campaign: publicCampaign(result.rows[0]) })
    } catch (error) { next(error) }
  }
  app.post('/api/staff/cashback/campaigns', requireCommercialAccess, save)
  app.put('/api/staff/cashback/campaigns/:id', requireCommercialAccess, save)
  app.post('/api/staff/cashback/campaigns/:id/duplicate', requireCommercialAccess, async (request, response, next) => {
    try {
      const result = await pool.query(`INSERT INTO cashback_campaigns(${campaignColumns.join(',')},created_by)
        SELECT ${campaignColumns.map((column) => column === 'state' ? "'draft'" : column).join(',')},$2
        FROM cashback_campaigns WHERE id=$1 RETURNING *`, [request.params.id, request.staff.id])
      if (!result.rows.length) return response.status(404).json({ message: 'Campanha não encontrada.' })
      response.json({ campaign: publicCampaign(result.rows[0]) })
    } catch (error) { next(error) }
  })
  app.get('/api/customer/cashback', async (request, response, next) => {
    if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para consultar o cashback.' })
    try {
      const result = await pool.query(`SELECT a.id,a.order_id,a.product_code,a.planned_amount,a.confirmed_amount,
          a.remaining_amount,a.reversed_amount,a.status,a.invoice_at,a.available_at,a.expires_at,a.created_at,a.rules_snapshot,
          (SELECT COALESCE(SUM(r.amount),0) FROM cashback_redemptions r WHERE r.award_id=a.id AND r.status<>'released') AS spent,
          (SELECT mr.reason FROM cashback_manual_reviews mr WHERE mr.award_id=a.id AND mr.resolved_at IS NULL LIMIT 1) AS review_reason
        FROM cashback_awards a
        WHERE a.customer_id=$1 ORDER BY a.created_at DESC,a.id DESC LIMIT 500`, [request.customer.id])
      const awards = result.rows.map((row) => ({
        id: Number(row.id), orderId: Number(row.order_id), productCode: Number(row.product_code),
        title: row.rules_snapshot.title, planned: Number(row.planned_amount), confirmed: Number(row.confirmed_amount),
        remaining: Number(row.remaining_amount), reversed: Number(row.reversed_amount), spent: Number(row.spent),
        status: row.status === 'available' && new Date(row.expires_at) <= new Date() ? 'expired' : row.status,
        invoiceAt: row.invoice_at, availableAt: row.available_at, expiresAt: row.expires_at, createdAt: row.created_at,
        spendScope: row.rules_snapshot.spendScope, spendValues: row.rules_snapshot.spendValues,
        reviewReason: row.review_reason,
      }))
      const summary = await pool.query(`SELECT
        COALESCE(SUM(CASE WHEN status='available' AND expires_at>CURRENT_TIMESTAMP THEN remaining_amount ELSE 0 END),0) AS available,
        COALESCE(SUM(CASE WHEN status='pending' THEN GREATEST(0,planned_amount-reversed_amount) ELSE 0 END),0) AS pending,
        COALESCE(SUM(CASE WHEN status='available' AND expires_at>CURRENT_TIMESTAMP
          AND expires_at<CURRENT_TIMESTAMP + INTERVAL '30 days' THEN remaining_amount ELSE 0 END),0) AS expiring_soon
        FROM cashback_awards WHERE customer_id=$1`, [request.customer.id])
      const grouped = await pool.query(`SELECT rules_snapshot->>'spendScope' AS spend_scope,
        rules_snapshot->'spendValues' AS spend_values,SUM(remaining_amount) AS amount,MIN(id) AS award_id
        FROM cashback_awards WHERE customer_id=$1 AND status='available' AND remaining_amount>0
          AND expires_at>CURRENT_TIMESTAMP
        GROUP BY rules_snapshot->>'spendScope',rules_snapshot->'spendValues'`, [request.customer.id])
      const groupDetails = await Promise.all(grouped.rows.map(async (row) => {
        const values = (row.spend_values || []).map(Number).filter(Number.isSafeInteger)
        const columns = {
          products: ['external_id', 'name'], suppliers: ['supplier_id', 'brand'],
          departments: ['department_code', 'department'], sections: ['section_code', 'section'],
        }
        const choice = columns[row.spend_scope]
        let label = 'Toda a loja'
        if (choice && values.length) {
          const named = await pool.query(`SELECT DISTINCT ${choice[1]} AS label FROM products
            WHERE ${choice[0]}=ANY($1::integer[]) AND ${choice[1]} IS NOT NULL ORDER BY label LIMIT 4`, [values])
          const names = named.rows.map((item) => item.label)
          label = names.length ? `${names.slice(0, 3).join(', ')}${names.length > 3 ? ' e outros' : ''}` : 'Produtos selecionados'
        }
        return { spendScope: row.spend_scope, spendValues: values, amount: Number(row.amount),
          awardId: Number(row.award_id), label }
      }))
      const redemptions = await pool.query(`SELECT r.order_id,r.amount,r.status,r.created_at,a.rules_snapshot
        FROM cashback_redemptions r JOIN cashback_awards a ON a.id=r.award_id
        WHERE r.customer_id=$1 AND r.status<>'released' ORDER BY r.created_at DESC LIMIT 500`, [request.customer.id])
      response.json({ available: Number(summary.rows[0].available),
        pending: Number(summary.rows[0].pending),
        expiringSoon: Number(summary.rows[0].expiring_soon),
        groups: groupDetails, awards, redemptions: redemptions.rows.map((row) => ({
          orderId: Number(row.order_id), amount: Number(row.amount), status: row.status,
          createdAt: row.created_at, campaign: row.rules_snapshot.title,
        })) })
    } catch (error) { next(error) }
  })
  app.get('/api/staff/cashback/reviews', requireCommercialAccess, async (_request, response, next) => {
    try {
      const result = await pool.query(`SELECT r.id,r.award_id,r.customer_id,r.amount,r.reason,r.created_at,
        o.id AS order_id,c.external_id AS customer_code,
        COALESCE(NULLIF(c.trade_name, ''), c.legal_name) AS customer_name
        FROM cashback_manual_reviews r JOIN cashback_awards a ON a.id=r.award_id
        JOIN orders o ON o.id=a.order_id JOIN customers c ON c.id=r.customer_id
        WHERE r.resolved_at IS NULL ORDER BY r.created_at DESC LIMIT 200`)
      response.json({ reviews: result.rows })
    } catch (error) { next(error) }
  })
  app.post('/api/staff/cashback/reviews/:id/resolve', requireCommercialAccess, async (request, response, next) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query(`UPDATE cashback_manual_reviews SET resolved_at=CURRENT_TIMESTAMP,resolved_by=$2
        WHERE id=$1 AND resolved_at IS NULL RETURNING id,award_id`, [request.params.id, request.staff.id])
      if (!result.rowCount) { await client.query('ROLLBACK'); return response.status(404).json({ message: 'Ajuste não encontrado.' }) }
      await client.query(`UPDATE cashback_awards SET status='adjusted',updated_at=CURRENT_TIMESTAMP
        WHERE id=$1 AND status='review'`, [result.rows[0].award_id])
      await client.query('COMMIT')
      response.json({ ok: true })
    } catch (error) { await client.query('ROLLBACK'); next(error) }
    finally { client.release() }
  })
}
