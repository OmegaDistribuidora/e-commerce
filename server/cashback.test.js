import test from 'node:test'
import assert from 'node:assert/strict'
import { calculateCashbackAwards, confirmedCashbackAmounts, calculateCashbackRedemption } from './cashback.js'

const product = (code, box = 12) => ({ external_id: code, supplier_id: 1, department_code: 2, section_code: 3, units_per_box: box })
const line = (code, units, total, box = 12) => ({ product: product(code, box), units, lineTotal: total, tablePrice: total / units, taxIncreasePercent: 0, isGift: false })
const campaign = (overrides = {}) => ({ id: 1, customer_codes: [], earn_scope: 'all', earn_values: [], excluded_product_codes: [],
  exclude_network_customers: false, exclude_coupon: false, exclude_club_discount: false,
  minimum_scope: 'eligible', minimum_quantity: 1, earn_type: 'percent', earn_value: 5,
  budget: 1000, budget_used: 0, allow_stack: false, ...overrides })

test('cashback por percentual usa somente itens participantes e respeita a verba', () => {
  const lines = [line(10, 2, 100), line(20, 1, 50)]
  const awards = calculateCashbackAwards([campaign({ earn_scope: 'products', earn_values: ['10'], earn_value: 10, budget: 8 })], lines,
    { customerCode: 1, isNetwork: false, coupon: null, redeeming: false })
  assert.equal(awards.length, 1)
  assert.equal(awards[0].amount, 8)
  assert.equal(calculateCashbackAwards([campaign()], lines, { customerCode: 1, isNetwork: false, coupon: null, redeeming: true }).length, 0)
})

test('campanhas simultâneas escolhem o maior benefício por item e preservam verba da perdedora', () => {
  const lines = [line(10, 1, 100), line(20, 1, 100)]
  const awards = calculateCashbackAwards([
    campaign({ id: 1, earn_value: 10, budget: 10 }),
    campaign({ id: 2, earn_value: 20, earn_scope: 'products', earn_values: ['10'] }),
  ], lines, { customerCode: 1, isNetwork: false, coupon: null, redeeming: false })
  assert.deepEqual(awards.map((item) => [item.campaign.id, item.line.product.external_id, item.amount]), [[2, 10, 20], [1, 20, 10]])
})

test('cashback por caixa somada recalcula após faturamento parcial', () => {
  const rules = { earnType: 'per_box', earnValue: 4, combineSkus: true, boxFractional: false, minimumScope: 'eligible', minimumQuantity: 1 }
  const awards = [{ id: 1, campaign_id: 9, product_code: 10, ordered_units: 12, units_per_box: 12, planned_amount: 4, rules_snapshot: rules },
    { id: 2, campaign_id: 9, product_code: 20, ordered_units: 12, units_per_box: 12, planned_amount: 4, rules_snapshot: rules }]
  const fiscal = new Map([[10, { quantidadeFaturada: 12, quantidadeDevolvida: 0 }], [20, { quantidadeFaturada: 6, quantidadeDevolvida: 0 }]])
  const result = confirmedCashbackAmounts(awards, fiscal)
  assert.equal([...result.values()].reduce((sum, value) => sum + value, 0), 400)
})

test('valor por pedido deixa de valer se o faturamento não cumprir a quantidade mínima', () => {
  const award = { id: 1, campaign_id: 9, product_code: 10, ordered_units: 5, units_per_box: 1, planned_amount: 10,
    rules_snapshot: { earnType: 'per_order', earnValue: 10, minimumScope: 'eligible', minimumQuantity: 5 } }
  assert.equal(confirmedCashbackAmounts([award], new Map([[10, { quantidadeFaturada: 4, quantidadeDevolvida: 0 }]])).get(1), 0)
})

test('devolução reduz o ganho ao valor líquido faturado', () => {
  const award = { id: 1, campaign_id: 9, product_code: 10, ordered_units: 10, units_per_box: 10, planned_amount: 10,
    rules_snapshot: { earnType: 'percent', earnValue: 10, minimumScope: 'eligible', minimumQuantity: 1 } }
  const fiscal = new Map([[10, { quantidadeFaturada: 10, quantidadeDevolvida: 5, valorLiquido: 50 }]])
  assert.equal(confirmedCashbackAmounts([award], fiscal).get(1), 500)
  fiscal.set(10, { quantidadeFaturada: 10, quantidadeDevolvida: 10, valorLiquido: 0 })
  assert.equal(confirmedCashbackAmounts([award], fiscal).get(1), 0)
})

test('resgate respeita limite comercial do item e percentual do pedido', () => {
  const lines = [line(10, 2, 100)]
  const credits = [{ id: 1, campaign_id: 1, remaining_amount: 100, min_redeem_order: 0, max_redeem_percent: 20,
    max_redeem_amount: null, spend_scope: 'all', spend_values: [] }]
  const allocated = calculateCashbackRedemption(credits, lines, 100, null, 30)
  assert.equal(allocated.reduce((sum, entry) => sum + entry.amount, 0), 20)
  assert.equal(calculateCashbackRedemption(credits, lines, 100, null, 10).reduce((sum, entry) => sum + entry.amount, 0), 10)
})
