import assert from 'node:assert/strict'
import { test } from 'node:test'
import { captureReferralForCheckout, resolvePendingOrderReferral } from './referral-pending.js'

function pendingOrder(code = 1234) {
  const writes = []
  return {
    writes,
    pool: {
      async query(sql, params) {
        if (sql.startsWith('SELECT')) return { rows: [{ referral_pending_code: code }] }
        writes.push(params)
        return { rowCount: 1 }
      },
    },
  }
}

test('checkout salva código como pendente somente se a API estiver indisponível', async () => {
  const outage = Object.assign(new Error('Indisponível'), { status: 503 })
  assert.deepEqual(await captureReferralForCheckout(1234, async () => { throw outage }),
    { seller: null, pendingCode: 1234 })
  const invalid = Object.assign(new Error('Inválido'), { status: 400, code: 'INVALID_REFERRAL' })
  await assert.rejects(captureReferralForCheckout(1234, async () => { throw invalid }), invalid)
})

test('indicação válida é confirmada antes do envio', async () => {
  const { pool, writes } = pendingOrder()
  await resolvePendingOrderReferral(42, pool, async () => ({ code: 1234, rawName: 'Vendedora' }))
  assert.deepEqual(writes, [[42, 1234, 'Vendedora', 1234]])
})

test('indicação inválida é retirada para usar o vendedor do cliente', async () => {
  const { pool, writes } = pendingOrder()
  await resolvePendingOrderReferral(42, pool, async () => { throw Object.assign(new Error('Inválido'), { code: 'INVALID_REFERRAL' }) })
  assert.deepEqual(writes, [[42, null, null, 1234]])
})

test('API indisponível mantém a indicação pendente', async () => {
  const { pool, writes } = pendingOrder()
  await assert.rejects(resolvePendingOrderReferral(42, pool, async () => { throw Object.assign(new Error('Indisponível'), { status: 503 }) }))
  assert.equal(writes.length, 0)
})
