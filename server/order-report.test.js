import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import express from 'express'
import { registerOrderReportRoute } from './order-report.js'

const token = 'test-order-export-token-with-at-least-32-characters'
const originalToken = process.env.ECOMMERCE_ORDER_EXPORT_TOKEN
process.env.ECOMMERCE_ORDER_EXPORT_TOKEN = token

const calls = []
const pool = {
  async query(sql, params) {
    calls.push({ sql, params })
    if (sql.startsWith('SELECT COALESCE(MAX(id)')) return { rows: [{ id: '3' }] }
    return { rows: [{ id_pedido_ecommerce: '1' }, { id_pedido_ecommerce: '2' }, { id_pedido_ecommerce: '3' }] }
  },
}
const app = express()
registerOrderReportRoute(app, pool)
const server = app.listen(0)
after(() => {
  server.close()
  if (originalToken == null) delete process.env.ECOMMERCE_ORDER_EXPORT_TOKEN
  else process.env.ECOMMERCE_ORDER_EXPORT_TOKEN = originalToken
})
const url = () => `http://127.0.0.1:${server.address().port}/api/integrations/reports/orders`

test('exportação exige credencial e não consulta o banco sem ela', async () => {
  const response = await fetch(url())
  assert.equal(response.status, 401)
  assert.equal(calls.length, 0)
})

test('exportação limita páginas e preserva cursor de retrato', async () => {
  const response = await fetch(`${url()}?afterId=0&limit=2`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.snapshotMaxId, 3)
  assert.equal(body.orders.length, 2)
  assert.equal(body.hasMore, true)
  assert.deepEqual(calls.at(-1).params, [0, 3, 3])
  assert.equal(response.headers.get('cache-control'), 'no-store')
})

test('exportação rejeita paginação inválida', async () => {
  const response = await fetch(`${url()}?limit=501`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(response.status, 400)
})
