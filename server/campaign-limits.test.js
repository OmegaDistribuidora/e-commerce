import test from 'node:test'
import assert from 'node:assert/strict'
import { campaignHasCapacity, campaignLimitExceeded, campaignMeasure, campaignRemaining, normalizeCampaignLimit } from './campaign-limits.js'

const product = (multiple, box = 1) => ({ sales_multiple_branch_1: multiple, units_per_box: box })
const campaign = (overrides = {}) => ({ rule_type: 'percent', threshold_basis: 'units', threshold_quantity: 5,
  customer_limit: 50, customer_limit_basis: 'units', total_limit: 300, total_limit_basis: 'units', ...overrides })

test('soma produtos diferentes e respeita os dois saldos', () => {
  const lines = [{ product: product(1), units: 20 }, { product: product(1), units: 15 }, { product: product(1), units: 10 }]
  assert.equal(campaignMeasure(lines, 'units'), 45)
  assert.equal(campaignLimitExceeded(campaign(), lines, { customer_units: 5, total_units: 255 }), false)
  assert.equal(campaignLimitExceeded(campaign(), lines, { customer_units: 6, total_units: 255 }), true)
  assert.equal(campaignLimitExceeded(campaign(), lines, { customer_units: 5, total_units: 256 }), true)
})

test('caixas fracionadas acumulam sem arredondamento por item', () => {
  const lines = [{ product: product(6, 12), units: 6 }, { product: product(6, 12), units: 6 }]
  assert.equal(campaignMeasure(lines, 'boxes'), 1)
  const limit = campaign({ customer_limit: 1.5, customer_limit_basis: 'boxes', total_limit: 2, total_limit_basis: 'boxes' })
  assert.deepEqual(campaignRemaining(limit, { customer_boxes: 0.5, total_boxes: 1 }), { customer: 1, total: 1 })
  assert.equal(campaignLimitExceeded(limit, lines, { customer_boxes: 0.5, total_boxes: 1 }), false)
  assert.equal(campaignLimitExceeded(limit, lines, { customer_boxes: 0.75, total_boxes: 1 }), true)
})

test('combinação de múltiplos diferentes pode alcançar mínimo', () => {
  assert.equal(campaignHasCapacity(campaign({ customer_limit: 5, total_limit: 5 }), [product(3), product(2)], null), true)
  assert.equal(campaignHasCapacity(campaign({ customer_limit: 4, total_limit: 4 }), [product(3), product(2)], null), false)
})

test('saldo menor que mínimo desativa oferta em novo pedido', () => {
  assert.equal(campaignHasCapacity(campaign({ customer_limit: 50 }), [product(1)], { customer_units: 47 }), false)
  assert.equal(campaignHasCapacity(campaign({ customer_limit: 50 }), [product(1)], { customer_units: 45 }), true)
})

test('ajusta limites homogêneos pelo múltiplo da filial 1', () => {
  assert.equal(normalizeCampaignLimit(50, 'units', [product(4)]), 48)
  assert.equal(normalizeCampaignLimit(1000, 'boxes', [product(84, 12)]), 994)
  assert.equal(normalizeCampaignLimit(50, 'units', [product(3), product(5), product(7)]), 50)
})
