import 'dotenv/config'
import express from 'express'
import { ipKeyGenerator, rateLimit } from 'express-rate-limit'
import { timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { initializeDatabase, pool, sourcePool } from './db.js'
import { campaignAllowed, campaignDiscounts, campaignGiftQuantities, normalizedCity, refreshManagedCampaignProducts } from './managed-campaigns.js'
import { campaignUsage, campaignLimitExceeded, campaignHasCapacity, campaignMeasure, campaignRemaining, releaseCampaignUsage } from './campaign-limits.js'
import { registerCampaignRoutes } from './campaign-routes.js'
import { registerOrderReportRoute } from './order-report.js'
import { cashbackOffersForProducts, cashbackQuote, reconcileCashback, registerCashbackRoutes, releaseCashbackOnCancel, reserveCashbackCheckout } from './cashback.js'
import { captureReferralForCheckout, resolvePendingOrderReferral } from './referral-pending.js'
import { purchaseMultiple } from './purchase-multiple.js'
import { isForwardStage, queueOrderStage, startOrderEmailWorker } from './order-email.js'
import { clearSessionCookie, clearStaffSessionCookie, createSession, getCookie, hashPassword, hashSessionToken, sessionCookie, staffSessionCookie, verifyPassword } from './auth.js'
import { findCustomerInvitesByDocument, findSupabaseUserByEmail, inviteSupabaseUser, removeSupabaseUser, updateSupabaseUser, verifySupabaseAccessToken, supabaseAuthConfigured } from './supabase-auth.js'
import { bannerSchema, bannersBulkSchema, cartQuantitySchema, couponSchema, customerConditionsSyncSchema, customerProfileSchema, customerUpdateSchema, digits, institutionalPageSchema, loginSchema, lookupSchema, orderQuoteSchema, orderSchema, productStocksSyncSchema, productSyncSchema, productTaxAdjustmentsSyncSchema, regionPricesSyncSchema, staffCustomerApproveSchema, staffOrderLinkSchema, staffPasswordSchema, staffTelevendasCodeSchema, staffUserSchema, stockCheckSchema } from './validation.js'

const app = express()
app.set('trust proxy', 1)
const port = Number(process.env.PORT) || 3000
const currentDir = dirname(fileURLToPath(import.meta.url))
const distDir = resolve(currentDir, '../dist')
const orderStatusCacheMs = Math.max(1, Number(process.env.ORDER_STATUS_CACHE_MINUTES) || 3) * 60 * 1000
const stockMaxAgeMs = Math.max(2, Number(process.env.STOCK_MAX_AGE_MINUTES) || 5) * 60 * 1000
// Sessão da gestão (login próprio): expira após 2 h sem uso e, no máximo, 12 h após o login.
const STAFF_SESSION_IDLE_HOURS = 2
const STAFF_SESSION_MAX_HOURS = 12
const customerOrderStatuses = new Set(['analysis', 'released', 'sent', 'delivered', 'cancelled'])
let cachedCashbackDiscountLimit = null
async function cashbackDiscountLimit({ fresh = false } = {}) {
  if (!fresh && cachedCashbackDiscountLimit?.expires > Date.now()) return cachedCashbackDiscountLimit.value
  const config = omegaApiConfig()
  const key = String(process.env.OMEGA_ORDER_API_KEY || '').trim()
  if (!config || key.length < 32) return null
  try {
    const result = await fetch(`${config.url}/v1/winthor/pedidos/limites`, {
      method: 'POST', headers: { 'X-Order-API-Key': key }, signal: AbortSignal.timeout(5000),
    })
    if (!result.ok) return null
    const value = Number((await result.json()).maxDiscountPercent)
    if (!Number.isFinite(value) || value < 0 || value > 100) return null
    cachedCashbackDiscountLimit = { value, expires: Date.now() + 60000 }
    return value
  } catch { return null }
}

class RequestError extends Error {
  constructor(message, status = 400, code = undefined) {
    super(message)
    this.status = status
    this.code = code
  }
}

class OmegaApiError extends Error {
  constructor(message, status = 502) {
    super(message)
    this.status = status
  }
}

app.disable('x-powered-by')

app.use(async (request, _response, next) => {
  try {
    const authUser = await verifySupabaseAccessToken(request)
    if (authUser) {
      request.authUser = authUser
      const [customerResult, staffResult] = await Promise.all([
        pool.query(
          `SELECT id, external_id, document, person_type, legal_name, trade_name, phone,
                  email, postal_code, address_line, address_number, address_complement,
                  neighborhood, city, state, sales_channel, registration_status,
                  COALESCE(cc.is_blocked, FALSE) AS commercial_blocked,
                  cc.customer_id IS NULL AS prices_pending
           FROM customers
           LEFT JOIN customer_commercial_conditions cc ON cc.customer_id=customers.id
           WHERE supabase_user_id = $1 AND active = TRUE
           LIMIT 1`,
          [authUser.id],
        ),
        pool.query(
          `SELECT id, name, email, role, televendas_code
           FROM staff_users
           WHERE supabase_user_id = $1 AND active = TRUE
           LIMIT 1`,
          [authUser.id],
        ),
      ])
      request.customer = customerResult.rows[0] ?? null
      request.staff = staffResult.rows[0] ?? null
      return next()
    }

    const token = getCookie(request, 'omega_session')
    if (!token) return next()
    const result = await pool.query(
      `SELECT c.id, c.external_id, c.document, c.person_type, c.legal_name, c.trade_name, c.phone,
              c.email, c.postal_code, c.address_line, c.address_number, c.address_complement,
              c.neighborhood, c.city, c.state, c.sales_channel, c.registration_status,
              COALESCE(cc.is_blocked, FALSE) AS commercial_blocked,
              cc.customer_id IS NULL AS prices_pending
       FROM sessions s
       JOIN customers c ON c.id = s.customer_id
       LEFT JOIN customer_commercial_conditions cc ON cc.customer_id=c.id
       WHERE s.token_hash = $1 AND s.expires_at > CURRENT_TIMESTAMP AND c.active = TRUE
       LIMIT 1`,
      [hashSessionToken(token)],
    )
    request.customer = result.rows[0] ?? null
    return next()
  } catch (error) {
    request.authError = error
    return next()
  }
})

app.use(async (request, _response, next) => {
  try {
    if (request.staff || request.authUser) return next()
    const token = getCookie(request, 'omega_staff')
    if (!token) return next()
    const tokenHash = hashSessionToken(token)
    const result = await pool.query(
      `SELECT u.id, u.name, u.email, u.role, u.televendas_code
       FROM staff_sessions s
       JOIN staff_users u ON u.id = s.staff_user_id
       WHERE s.token_hash = $1 AND s.expires_at > CURRENT_TIMESTAMP
         AND s.created_at > CURRENT_TIMESTAMP - INTERVAL '${STAFF_SESSION_MAX_HOURS} hours' AND u.active = TRUE
       LIMIT 1`,
      [tokenHash],
    )
    request.staff = result.rows[0] ?? null
    // Sessão deslizante: cada uso renova a validade por mais 2 h, sem passar de 12 h do login.
    // Só grava quando faltam menos de 110 min, para não escrever no banco a cada requisição.
    if (request.staff) {
      await pool.query(
        `UPDATE staff_sessions SET expires_at = CASE
           WHEN created_at + INTERVAL '${STAFF_SESSION_MAX_HOURS} hours' < CURRENT_TIMESTAMP + INTERVAL '${STAFF_SESSION_IDLE_HOURS} hours'
             THEN created_at + INTERVAL '${STAFF_SESSION_MAX_HOURS} hours'
           ELSE CURRENT_TIMESTAMP + INTERVAL '${STAFF_SESSION_IDLE_HOURS} hours' END
         WHERE token_hash = $1 AND expires_at < CURRENT_TIMESTAMP + INTERVAL '110 minutes'`,
        [tokenHash],
      )
    }
    return next()
  } catch (error) {
    return next(error)
  }
})

// Corpo das requisições: 2 MB para rotas públicas e de clientes (um carrinho grande usa poucos KB).
// 25 MB só depois de autenticar: gestão (envio de imagens) e integrações com token (cargas do WinThor).
const smallJsonBody = express.json({ limit: '2mb' })
const largeJsonBody = express.json({ limit: '25mb' })
function allowsLargeBody(request) {
  if (request.path.startsWith('/api/integrations/')) return validIntegrationToken(request)
  if (request.path.startsWith('/api/staff/')) return Boolean(request.staff)
  return false
}
app.use((request, response, next) => (allowsLargeBody(request) ? largeJsonBody : smallJsonBody)(request, response, next))

// Exibe só parte do e-mail oficial (ex.: jo****ste@g**.com) para quem pediu o acesso.
function maskEmail(email) {
  const [local = '', domain = ''] = String(email || '').split('@')
  const keep = Math.max(1, Math.floor(local.length / 4))
  const maskedLocal = local.length <= 2
    ? `${local[0] || ''}*`
    : `${local.slice(0, keep)}${'*'.repeat(Math.max(3, local.length - keep * 2))}${local.slice(-keep)}`
  const dot = domain.indexOf('.')
  const domainName = dot > 0 ? domain.slice(0, dot) : domain
  const suffix = dot > 0 ? domain.slice(dot) : ''
  return `${maskedLocal}@${domainName[0] || ''}**${suffix}`
}

function customerJson(customer) {
  return {
    id: Number(customer.id),
    externalId: customer.external_id == null ? null : Number(customer.external_id),
    document: customer.document,
    personType: customer.person_type,
    legalName: customer.legal_name,
    tradeName: customer.trade_name,
    phone: customer.phone,
    email: customer.email,
    postalCode: customer.postal_code || '',
    addressLine: customer.address_line || '',
    addressNumber: customer.address_number || '',
    addressComplement: customer.address_complement || '',
    neighborhood: customer.neighborhood || '',
    city: customer.city,
    state: customer.state,
    salesChannel: customer.sales_channel || 'Varejo',
    registrationStatus: customer.registration_status || 'approved',
    commercialBlocked: Boolean(customer.commercial_blocked),
    canOrder: (customer.registration_status || 'approved') === 'approved' && !customer.commercial_blocked,
    // Cliente aprovado cujas condições comerciais (região e planos) ainda não chegaram do WinThor.
    pricesPending: (customer.registration_status || 'approved') === 'approved'
      && customer.external_id != null && Boolean(customer.prices_pending),
  }
}

function staffJson(staff) {
  return {
    id: Number(staff.id), name: staff.name, email: staff.email, role: staff.role,
    televendasCode: staff.televendas_code == null ? null : Number(staff.televendas_code),
  }
}

function requireStaff(request, response, next) {
  if (request.authError) return response.status(401).json({ message: 'Sua sessão expirou. Entre novamente.' })
  if (!request.staff) return response.status(401).json({ message: 'Entre na área de gestão para continuar.' })
  return next()
}

function requireAdmin(request, response, next) {
  if (request.authError) return response.status(401).json({ message: 'Sua sessão expirou. Entre novamente.' })
  if (!request.staff) return response.status(401).json({ message: 'Entre na área de gestão para continuar.' })
  if (request.staff.role !== 'ADMIN') return response.status(403).json({ message: 'Esta ação é exclusiva do administrador.' })
  return next()
}

function requireCommercialAccess(request, response, next) {
  if (request.authError) return response.status(401).json({ message: 'Sua sessão expirou. Entre novamente.' })
  if (!request.staff) return response.status(401).json({ message: 'Entre na área de gestão para continuar.' })
  if (!['ADMIN', 'COMERCIAL'].includes(request.staff.role)) {
    return response.status(403).json({ message: 'Este perfil não possui acesso a pedidos ou clientes.' })
  }
  return next()
}

function requireCustomerAccess(request, response, next) {
  if (request.authError) return response.status(401).json({ message: 'Sua sessão expirou. Entre novamente.' })
  if (!request.staff) return response.status(401).json({ message: 'Entre na área de gestão para continuar.' })
  if (!['ADMIN', 'COMERCIAL', 'COBRANCA'].includes(request.staff.role)) {
    return response.status(403).json({ message: 'Este perfil não possui acesso aos clientes.' })
  }
  return next()
}

function requireMarketingAccess(request, response, next) {
  if (request.authError) return response.status(401).json({ message: 'Sua sessão expirou. Entre novamente.' })
  if (!request.staff) return response.status(401).json({ message: 'Entre na área de gestão para continuar.' })
  if (!['ADMIN', 'COMERCIAL', 'MARKETING'].includes(request.staff.role)) {
    return response.status(403).json({ message: 'Este perfil não possui acesso ao conteúdo da loja.' })
  }
  return next()
}

function rejectStaffPurchase(request, response) {
  if (!request.staff) return false
  response.status(403).json({ message: 'Usuários da gestão podem consultar o catálogo e as ofertas, mas não podem adicionar itens ao carrinho ou realizar pedidos.' })
  return true
}

function requireTelevendasAccess(request, response, next) {
  if (request.authError) return response.status(401).json({ message: 'Sua sessão expirou. Entre novamente.' })
  if (!request.staff) return response.status(401).json({ message: 'Entre na área de gestão para continuar.' })
  if (!['ADMIN', 'TELEVENDAS'].includes(request.staff.role)) return response.status(403).json({ message: 'Este perfil não possui acesso aos carrinhos.' })
  return next()
}

// Login com senha: limite por IP (todas as contas) e por e-mail (uma conta só).
// Só as tentativas que falham contam; um login certo não gasta o limite.
const loginLimitMessage = { message: 'Muitas tentativas de login. Aguarde 15 minutos e tente novamente.' }
const loginIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: loginLimitMessage,
})
const loginEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (request) => {
    const email = String(request.body?.email || '').trim().toLowerCase().slice(0, 180)
    return email ? `email:${email}` : `ip:${ipKeyGenerator(request.ip || '')}`
  },
  message: loginLimitMessage,
})
const loginLimiters = [loginIpLimiter, loginEmailLimiter]

function logFailedLogin(kind, email, request) {
  console.warn(`[auth] login ${kind} recusado: ${maskEmail(email)} (IP ${request.ip || 'desconhecido'})`)
}

// Cupons: até 15 códigos inexistentes por cliente a cada 15 min (impede testar códigos em massa).
// Só conta quando o código não existe; recalcular o carrinho com um cupom válido não gasta o limite.
const couponLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: (request) => !String(request.body?.couponCode || '').trim(),
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_request, response) => !response.locals.invalidCoupon,
  keyGenerator: (request) => (request.customer?.id ? `customer:${request.customer.id}` : `ip:${ipKeyGenerator(request.ip || '')}`),
  message: { message: 'Muitas tentativas de cupom inválido. Aguarde 15 minutos e tente novamente.' },
})

function markInvalidCoupon(response, error) {
  if (error?.code === 'INVALID_COUPON') response.locals.invalidCoupon = true
}

const authLinkLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Muitas tentativas de vinculação. Aguarde alguns minutos e tente novamente.' },
})

const publicLookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Muitas consultas. Aguarde alguns minutos e tente novamente.' },
})

const firstAccessLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Muitas tentativas de primeiro acesso. Aguarde alguns minutos e tente novamente.' },
})

const referralLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Muitas tentativas de código de indicação. Aguarde alguns minutos e tente novamente.' },
})

const postalCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { message: 'Muitas consultas de CEP. Aguarde alguns minutos e tente novamente.' },
})

async function fetchPostalAddress(value) {
  const postalCode = digits(value, 8)
  if (postalCode.length !== 8) throw new RequestError('Informe um CEP válido.', 400)
  let lookup
  try {
    lookup = await fetch(`https://viacep.com.br/ws/${postalCode}/json/`, {
      headers: { Accept: 'application/json', 'User-Agent': 'Omega-Ecommerce/1.0' },
      signal: AbortSignal.timeout(6_000),
    })
  } catch (error) {
    throw new RequestError(
      error?.name === 'TimeoutError'
        ? 'A consulta do CEP demorou demais. Tente novamente.'
        : 'Não foi possível consultar o CEP agora.',
      error?.name === 'TimeoutError' ? 504 : 503,
    )
  }
  if (!lookup.ok) throw new RequestError('Não foi possível consultar o CEP agora.', 503)
  const address = await lookup.json()
  if (address.erro) throw new RequestError('CEP não encontrado.', 404)
  const state = String(address.uf || '').trim().toUpperCase()
  return {
    postalCode,
    addressLine: String(address.logradouro || '').trim(),
    neighborhood: String(address.bairro || '').trim(),
    city: String(address.localidade || '').trim(),
    state,
    serviceable: state === 'CE',
  }
}

function omegaApiConfig() {
  const url = String(process.env.OMEGA_API_URL || '').trim().replace(/\/$/, '')
  const key = String(process.env.OMEGA_API_KEY || '').trim()
  return url && key ? { url, key } : null
}

async function queryOmegaDatabase(sql, params = [], maxRows = 25_000) {
  const config = omegaApiConfig()
  if (!config) throw new OmegaApiError('A consulta da carteira de clientes ainda não está configurada.', 503)
  let response
  try {
    response = await fetch(`${config.url}/v1/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': config.key,
        'X-Client-Name': 'omega-ecommerce',
      },
      body: JSON.stringify({ sql, params, max_rows: maxRows }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new OmegaApiError('Não foi possível consultar a carteira de clientes agora.', 503)
  }
  const text = await response.text()
  let data = {}
  try { data = text ? JSON.parse(text) : {} } catch { data = {} }
  if (!response.ok || !Array.isArray(data.columns) || !Array.isArray(data.rows)) {
    throw new OmegaApiError('Não foi possível consultar a carteira de clientes agora.', response.status >= 500 ? 503 : 502)
  }
  return data.rows.map((row) => Object.fromEntries(data.columns.map((column, index) => [column, row[index]])))
}

const televendasScopeCache = new Map()
const televendasScopeCacheMs = 24 * 60 * 60 * 1000
async function televendasScope(principalCode, { refresh = false } = {}) {
  const code = Number(principalCode)
  if (!Number.isSafeInteger(code) || code < 1) throw new RequestError('Informe um código principal de televendas válido.')
  const cached = televendasScopeCache.get(code)
  if (!refresh && cached?.expiresAt > Date.now()) return cached.value

  const mappings = await queryOmegaDatabase(
    `SELECT codusur_orig
       FROM filial.tauxagregacodigo
      WHERE codusur_princ = %s
      ORDER BY codusur_orig`,
    [code],
    5_000,
  )
  if (!mappings.length) throw new RequestError('Código principal não encontrado na relação de televendas.', 404)
  const sellerCodes = [...new Set([code, ...mappings.map((item) => Number(item.codusur_orig))]
    .filter((item) => Number.isSafeInteger(item) && item > 0))]
  const codeList = sellerCodes.join(',')
  const customers = await queryOmegaDatabase(
    `SELECT DISTINCT codcli
       FROM filial.dcliente
      WHERE codcli IS NOT NULL
        AND (codusur1 IN (${codeList}) OR codusur2 IN (${codeList}))
      ORDER BY codcli`,
    [],
    25_000,
  )
  const value = {
    sellerCodes,
    customerCodes: customers.map((item) => Number(item.codcli))
      .filter((item) => Number.isSafeInteger(item) && item > 0),
  }
  if (televendasScopeCache.size >= 100) televendasScopeCache.delete(televendasScopeCache.keys().next().value)
  televendasScopeCache.set(code, { value, expiresAt: Date.now() + televendasScopeCacheMs })
  return value
}

// Codigo de indicacao: OMEGA-<codigo do vendedor> ou so o codigo. Vale so vendedor desbloqueado (conferido na API Omega).
const DEFAULT_ORDER_SELLER_CODE = Number(process.env.OMEGA_ORDER_SELLER_CODE) || 3068
const INVALID_REFERRAL_MESSAGE = 'Código de indicação inválido. Confira o código e digite novamente.'

function parseReferralCode(value) {
  const match = /^(?:OMEGA-?)?(\d{1,8})$/.exec(String(value || '').toUpperCase().replace(/\s+/g, ''))
  const code = match ? Number(match[1]) : null
  return code && code > 0 ? code : null
}

function formatPersonName(value) {
  const lower = new Set(['da', 'de', 'do', 'das', 'dos', 'e'])
  return String(value || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    .map((word, index) => (index > 0 && lower.has(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ')
}

async function lookupReferralSeller(value) {
  const code = parseReferralCode(value)
  if (!code || code === DEFAULT_ORDER_SELLER_CODE) throw new RequestError(INVALID_REFERRAL_MESSAGE, 400, 'INVALID_REFERRAL')
  const config = omegaApiConfig()
  if (!config) throw new RequestError('Não foi possível validar o código de indicação agora. Tente novamente em instantes.', 503)
  let response
  try {
    response = await fetch(`${config.url}/v1/winthor/vendedores/${code}`, {
      headers: { 'X-API-Key': config.key, 'X-Client-Name': 'omega-ecommerce' },
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw new RequestError('Não foi possível validar o código de indicação agora. Tente novamente em instantes.', 503)
  }
  if (response.status === 404) throw new RequestError(INVALID_REFERRAL_MESSAGE, 400, 'INVALID_REFERRAL')
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new RequestError('Não foi possível validar o código de indicação agora. Tente novamente em instantes.', 503)
  const seller = data.vendedor || {}
  if (Number(seller.codigo) !== code || seller.ativo !== true || !String(seller.nome || '').trim()) {
    throw new RequestError(INVALID_REFERRAL_MESSAGE, 400, 'INVALID_REFERRAL')
  }
  return { code, rawName: String(seller.nome).trim().slice(0, 120), name: formatPersonName(seller.nome) }
}

async function fetchWinthorOrderStatuses(orderNumbers) {
  const config = omegaApiConfig()
  if (!config) throw new OmegaApiError('A consulta de pedidos do sistema comercial ainda não está configurada.', 503)
  let response
  try {
    response = await fetch(`${config.url}/v1/winthor/pedidos/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': config.key,
        'X-Client-Name': 'omega-ecommerce',
      },
      body: JSON.stringify({ numpeds: [...new Set(orderNumbers.map(Number))] }),
      signal: AbortSignal.timeout(12_000),
    })
  } catch {
    throw new OmegaApiError('Não foi possível consultar o status do pedido agora.', 503)
  }
  const text = await response.text()
  let data = {}
  try { data = text ? JSON.parse(text) : {} } catch { data = {} }
  if (!response.ok) {
    const status = response.status === 401 ? 502 : (response.status >= 500 ? 503 : 502)
    throw new OmegaApiError('Não foi possível consultar o status do pedido.', status)
  }
  const statuses = new Map()
  for (const order of Array.isArray(data.pedidos) ? data.pedidos : []) {
    const number = Number(order.numped)
    if (!Number.isSafeInteger(number)) continue
    const label = String(order.statusReal || '').trim().slice(0, 80) || 'Em análise'
    statuses.set(number, {
      // Status desconhecido (API mais nova que o e-commerce) mantém o status atual do pedido.
      status: customerOrderStatuses.has(order.status) ? order.status : null,
      code: String(order.posicao || '').trim().slice(0, 20),
      label,
      deliveryDate: /^\d{4}-\d{2}-\d{2}$/.test(String(order.previsaoEntrega || '')) ? order.previsaoEntrega : null,
      // Sem DTLIBERA, o pedido foi liberado ao ser registrado no WinThor.
      releasedAt: winthorLocalTime(order.liberadoEm) || winthorLocalTime(order.registradoEm),
      invoicedAt: winthorLocalTime(order.faturadoEm),
    })
  }
  return statuses
}

const orderHistoryCache = new Map()
const orderHistoryCacheMs = 60 * 60 * 1000
async function fetchWinthorOrderHistory(customerCode, offset, limit = 50) {
  const config = omegaApiConfig()
  if (!config) throw new OmegaApiError('O histórico de pedidos está temporariamente indisponível.', 503)
  const key = `${customerCode}:${offset}:${limit}`
  const cached = orderHistoryCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.value
  let response
  try {
    response = await fetch(`${config.url}/v1/winthor/clientes/pedidos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': config.key, 'X-Client-Name': 'omega-ecommerce' },
      body: JSON.stringify({ codigo: customerCode, offset, limit }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch { throw new OmegaApiError('Não foi possível consultar o histórico de pedidos agora.', 503) }
  if (!response.ok) throw new OmegaApiError('Não foi possível consultar o histórico de pedidos agora.', 503)
  const value = await response.json()
  if (!Array.isArray(value.pedidos) || typeof value.hasMore !== 'boolean') throw new OmegaApiError('O histórico de pedidos retornou dados inválidos.', 502)
  if (orderHistoryCache.size >= 300) orderHistoryCache.delete(orderHistoryCache.keys().next().value)
  orderHistoryCache.set(key, { value, expiresAt: Date.now() + orderHistoryCacheMs })
  return value
}

// Datas do WinThor chegam no horário local (Brasília, sem horário de verão) e sem fuso.
function winthorLocalTime(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?$/.exec(String(value || ''))
  return match ? `${match[1]}T${match[2]}:00-03:00` : null
}

function firstOfficialEmail(...values) {
  for (const value of values) {
    for (const candidate of String(value || '').split(/[;,\s]+/)) {
      const email = candidate.trim().toLowerCase()
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 180) return email
    }
  }
  return ''
}

function winthorCustomerPayload(customer, expected = {}) {
  const code = Number(customer?.codigo)
  const document = digits(customer?.documento)
  if (!Number.isSafeInteger(code) || code < 1
    || (expected.document && document !== digits(expected.document))
    || (expected.code && code !== Number(expected.code))) {
    throw new OmegaApiError('A API retornou um cadastro de cliente inválido.', 502)
  }
  return {
    code,
    document,
    personType: document.length === 11 ? 'CPF' : 'CNPJ',
    name: String(customer.nome || '').trim(),
    tradeName: String(customer.fantasia || '').trim(),
    email: firstOfficialEmail(customer.email, customer.emailNfe),
    phone: digits(customer.telefoneEntrega || customer.telefoneComercial || customer.telefoneCobranca, 11),
    postalCode: digits(customer.cep, 8),
    addressLine: String(customer.endereco || '').trim(),
    addressNumber: String(customer.numero || '').trim(),
    addressComplement: String(customer.complemento || '').trim(),
    neighborhood: String(customer.bairro || '').trim(),
    city: String(customer.cidade || '').trim(),
    state: String(customer.uf || '').trim().toUpperCase().slice(0, 2),
    salesChannel: String(customer.codigoRede ?? '').trim() === '' || Number(customer.codigoRede) === 31 ? 'Varejo' : 'Redes',
    plazaCode: customer.codigoPraca == null ? null : Number(customer.codigoPraca),
    creditLimit: Number(customer.limiteCredito || 0),
    blocked: customer.bloqueado === true
      || ['S', 'SIM', 'TRUE', '1'].includes(String(customer.bloqueado || '').trim().toUpperCase()),
  }
}

async function fetchWinthorCustomer({ document, code }) {
  const config = omegaApiConfig()
  if (!config) throw new OmegaApiError('A consulta do cadastro comercial ainda não está configurada.', 503)
  const endpoint = code ? 'por-codigo' : 'por-documento'
  const requestBody = code ? { codigo: Number(code) } : { documento: document }
  let response
  try {
    response = await fetch(`${config.url}/v1/winthor/clientes/${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': config.key,
        'X-Client-Name': 'omega-ecommerce',
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(12_000),
    })
  } catch {
    throw new OmegaApiError('Não foi possível consultar o cadastro do cliente agora.', 503)
  }
  const text = await response.text()
  let data = {}
  try { data = text ? JSON.parse(text) : {} } catch { data = {} }
  if (!code && response.status === 404 && data.detail === 'Not Found') {
    try {
      response = await fetch(`${config.url}/v1/query`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': config.key,
          'X-Client-Name': 'omega-ecommerce',
        },
        body: JSON.stringify({
          sql: `SELECT codcli AS codigo, cliente AS nome, fantasia,
                       regexp_replace(cnpj, '[^0-9]', '', 'g') AS documento
                FROM filial.dcliente
                WHERE regexp_replace(cnpj, '[^0-9]', '', 'g') = %s
                ORDER BY codcli
                LIMIT 1`,
          params: [document],
          max_rows: 1,
        }),
        signal: AbortSignal.timeout(12_000),
      })
      const fallbackText = await response.text()
      data = fallbackText ? JSON.parse(fallbackText) : {}
      if (response.ok && Array.isArray(data.rows) && data.rows.length) {
        const record = Object.fromEntries(data.columns.map((column, index) => [column, data.rows[0][index]]))
        data = { cliente: record }
      } else if (response.ok) {
        return null
      }
    } catch {
      throw new OmegaApiError('Não foi possível consultar o cadastro do cliente agora.', 503)
    }
  } else if (response.status === 404) {
    return null
  }
  if (!response.ok) {
    const status = response.status === 401 ? 502 : (response.status >= 500 ? 503 : 502)
    throw new OmegaApiError('Não foi possível consultar o cadastro do cliente.', status)
  }
  return winthorCustomerPayload(data.cliente, { document, code })
}

const fetchWinthorCustomerByDocument = (document) => fetchWinthorCustomer({ document })
const fetchWinthorCustomerByCode = (code) => fetchWinthorCustomer({ code })

async function prepareCustomerLink(customerId, externalId) {
  const current = await pool.query(
    `SELECT id, external_id, document, email, supabase_user_id, registration_status
     FROM customers WHERE id=$1 AND active=TRUE LIMIT 1`,
    [customerId],
  )
  if (!current.rows.length) throw new RequestError('Cliente não encontrado.', 404)
  const official = await fetchWinthorCustomerByCode(externalId)
  if (!official) {
    throw new RequestError('Código de cliente não encontrado no cadastro comercial.', 422)
  }
  if (official.document !== digits(current.rows[0].document)) {
    throw new RequestError('O CPF/CNPJ do código informado não corresponde ao cadastro do e-commerce.', 422)
  }
  if (!official.email) {
    throw new RequestError('O cliente ainda não possui um e-mail válido no cadastro comercial.', 422)
  }
  const conflicts = await pool.query(
    `SELECT id FROM customers
     WHERE active=TRUE AND id<>$1 AND (external_id=$2 OR LOWER(email)=LOWER($3)) LIMIT 1`,
    [customerId, official.code, official.email],
  )
  if (conflicts.rows.length) {
    throw new RequestError('Este código de cliente ou e-mail oficial já está vinculado a outra conta.', 409)
  }
  return { current: current.rows[0], official }
}

async function refreshStaleOrderStatuses(orders) {
  if (!omegaApiConfig()) return
  const now = Date.now()
  // Pedidos cancelados não mudam mais: só os demais são consultados no WinThor.
  const staleOrders = orders.filter((order) => order.winthor_order_number && order.status !== 'cancelled' && (
    !order.winthor_status_checked_at
    || now - new Date(order.winthor_status_checked_at).getTime() >= orderStatusCacheMs
  ))
  if (!staleOrders.length) return
  try {
    const statuses = await fetchWinthorOrderStatuses(staleOrders.map((order) => order.winthor_order_number))
    await Promise.all(staleOrders.map(async (order) => {
      const winthorOrderNumber = Number(order.winthor_order_number)
      // O vínculo só é criado depois que o NUMPED é confirmado pela API. Se um pedido
      // anteriormente confirmado desaparece da PCPEDC/PCPEDI, ele foi removido no WinThor
      // (caso observado em cancelamentos) e não deve permanecer como liberado no e-commerce.
      const found = statuses.get(winthorOrderNumber)
      const winthorStatus = found ? { ...found, status: found.status || order.status } : {
        status: 'cancelled', code: 'C', label: 'Cancelado no sistema comercial', deliveryDate: null,
        releasedAt: null, invoicedAt: null,
      }
      const checkedAt = new Date()
      const statusClient = await pool.connect()
      try {
        await statusClient.query('BEGIN')
        const lockedOrder = await statusClient.query('SELECT status FROM orders WHERE id=$1 FOR UPDATE', [order.id])
        if (!lockedOrder.rows.length || lockedOrder.rows[0].status === 'cancelled') {
          await statusClient.query('COMMIT')
          return
        }
        const previousStatus = lockedOrder.rows[0].status
        await statusClient.query(
        `UPDATE orders SET status=$2::varchar, winthor_status_code=$3, winthor_status_label=$4,
           winthor_status_checked_at=$5, winthor_delivery_date=$7::date,
           winthor_released_at=COALESCE($8::timestamptz, winthor_released_at),
           winthor_invoiced_at=COALESCE($9::timestamptz, winthor_invoiced_at),
           cancelled_at=CASE WHEN $2::varchar='cancelled' THEN COALESCE(cancelled_at,$5) ELSE cancelled_at END,
           cancelled_by=CASE WHEN $2::varchar='cancelled' THEN COALESCE(NULLIF(cancelled_by,''),'Sistema comercial') ELSE cancelled_by END,
           updated_at=CASE WHEN status<>$2::varchar THEN CURRENT_TIMESTAMP ELSE updated_at END
         WHERE id=$1 AND winthor_order_number=$6 AND status<>'cancelled'`,
        [order.id, winthorStatus.status, winthorStatus.code, winthorStatus.label, checkedAt, winthorOrderNumber,
          winthorStatus.deliveryDate, winthorStatus.releasedAt, winthorStatus.invoicedAt],
        )
        if (winthorStatus.status === 'cancelled' && previousStatus !== 'cancelled') {
          await releaseCampaignUsage(statusClient, order.id)
          await releaseCashbackOnCancel(statusClient, order.id)
          await queueOrderStage(statusClient, order.id, 'cancelled')
        }
        else if (isForwardStage(previousStatus, winthorStatus.status)) await queueOrderStage(statusClient, order.id, winthorStatus.status)
        await statusClient.query('COMMIT')
      } catch (error) {
        await statusClient.query('ROLLBACK')
        throw error
      } finally { statusClient.release() }
      order.status = winthorStatus.status
      order.winthor_status_code = winthorStatus.code
      order.winthor_status_label = winthorStatus.label
      order.winthor_status_checked_at = checkedAt
      order.winthor_delivery_date = winthorStatus.deliveryDate
      order.winthor_released_at = winthorStatus.releasedAt || order.winthor_released_at
      order.winthor_invoiced_at = winthorStatus.invoicedAt || order.winthor_invoiced_at
      if (winthorStatus.status === 'cancelled') {
        order.cancelled_at ||= checkedAt
        order.cancelled_by ||= 'Sistema comercial'
      }
    }))
  } catch (error) {
    console.warn(`[orders] consulta de status adiada: ${error instanceof Error ? error.message : 'falha desconhecida'}`)
  }
}

// Previsão mostrada ao cliente: DTENTREGA do WinThor + 2 dias úteis (pula sábado e domingo).
function deliveryForecast(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''))
  if (!match) return null
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  for (let added = 0; added < 2;) {
    date.setUTCDate(date.getUTCDate() + 1)
    if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) added += 1
  }
  return date.toISOString().slice(0, 10)
}

async function listOrders(whereClause = '', params = [], { limit = null } = {}) {
  const result = await pool.query(
    `SELECT o.id, o.status, o.winthor_order_number, o.winthor_status_code,
            o.winthor_status_label, o.winthor_status_checked_at,
            to_char(o.winthor_delivery_date, 'YYYY-MM-DD') AS winthor_delivery_date,
            o.winthor_released_at, o.winthor_invoiced_at,
            o.winthor_entered_at, o.payment_plan, o.payment_plan_label, o.charging_code, o.charging_label, o.total, o.notes, o.created_at, o.updated_at,
            o.cancelled_at, o.cancelled_by, o.sale_type, o.parent_order_id, po.winthor_order_number AS parent_winthor_order_number,
            o.winthor_send_status, o.winthor_send_error, o.winthor_retry_at,
            o.referral_seller_code, o.referral_seller_name, o.winthor_seller_code, o.winthor_seller_reason,
            c.id AS customer_id, c.external_id AS customer_external_id, c.legal_name, c.trade_name, c.document, c.email, c.phone,
            su.name AS winthor_entered_by_name,
            oc.code AS coupon_code,oc.description AS coupon_description,oc.discount_amount AS coupon_discount_amount,
            (SELECT COALESCE(SUM(a.planned_amount-a.reversed_amount),0) FROM cashback_awards a WHERE a.order_id=o.id AND a.status<>'cancelled') AS cashback_earned,
            (SELECT COALESCE(SUM(a.reversed_amount),0) FROM cashback_awards a WHERE a.order_id=o.id AND a.invoice_at IS NOT NULL) AS cashback_adjusted,
            EXISTS(SELECT 1 FROM cashback_awards a WHERE a.order_id=o.id AND a.status='pending') AS cashback_pending,
            (SELECT COALESCE(SUM(r.amount),0) FROM cashback_redemptions r WHERE r.order_id=o.id AND r.status<>'released') AS cashback_used
     FROM orders o
     JOIN customers c ON c.id = o.customer_id
     LEFT JOIN staff_users su ON su.id = o.winthor_entered_by_staff_user_id
     LEFT JOIN order_coupons oc ON oc.order_id=o.id
     LEFT JOIN orders po ON po.id=o.parent_order_id
     ${whereClause}
     ORDER BY o.created_at DESC, o.id DESC
     ${Number.isSafeInteger(limit) && limit > 0 ? `LIMIT ${limit}` : ''}`,
    params,
  )
  await refreshStaleOrderStatuses(result.rows)
  const orderIds = result.rows.map((order) => Number(order.id))
  let itemRows = []
  if (orderIds.length) {
    const placeholders = orderIds.map((_, index) => `$${index + 1}`).join(',')
    const items = await pool.query(
      `SELECT oi.id, oi.order_id, p.id AS product_id, p.external_id AS code, p.name,
              p.image_path, p.image_data IS NOT NULL AS image_uploaded, p.image_hidden, p.image_updated_at,
              oi.boxes, COALESCE(oi.units, oi.boxes * oi.units_per_box) AS units,
              oi.units_per_box, oi.unit_price, oi.line_total, oi.is_gift, oi.campaign_code
       FROM order_items oi JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id IN (${placeholders}) ORDER BY oi.id`,
      orderIds,
    )
    itemRows = items.rows
  }
  return result.rows.map((order) => ({
    id: Number(order.id),
    number: order.winthor_order_number == null
      ? (Number(order.sale_type) === 5 ? 'Bonificação pendente' : 'Pedido pendente')
      : String(order.winthor_order_number),
    saleType: Number(order.sale_type || 1),
    isBonus: Number(order.sale_type) === 5,
    parentOrderId: order.parent_order_id == null ? null : Number(order.parent_order_id),
    parentNumber: order.parent_winthor_order_number == null ? null : String(order.parent_winthor_order_number),
    status: order.status,
    winthorOrderNumber: order.winthor_order_number == null ? null : Number(order.winthor_order_number),
    winthorStatusCode: order.winthor_status_code || '',
    winthorStatusLabel: order.winthor_status_label || '',
    statusUpdatedAt: order.winthor_status_checked_at,
    // Previsão de entrega (AAAA-MM-DD) só existe depois que o pedido recebe o NUMPED.
    deliveryDate: order.winthor_order_number == null ? null : deliveryForecast(order.winthor_delivery_date),
    // Datas das etapas para a barra de progresso (liberação e faturamento vêm do WinThor).
    releasedAt: order.winthor_released_at || null,
    invoicedAt: order.winthor_invoiced_at || null,
    enteredAt: order.winthor_entered_at,
    enteredBy: order.winthor_entered_by_name || (order.winthor_send_status === 'sent' ? 'Integração automática' : ''),
    paymentPlan: order.payment_plan_label || order.payment_plan,
    paymentPlanLabel: order.payment_plan_label || '',
    chargingCode: order.charging_code || '',
    chargingLabel: order.charging_label || '',
    total: Number(order.total),
    coupon: order.coupon_code ? { code: order.coupon_code, description: order.coupon_description, discountAmount: Number(order.coupon_discount_amount) } : null,
    cashbackEarned: Number(order.cashback_earned || 0),
    cashbackAdjusted: Number(order.cashback_adjusted || 0),
    cashbackPending: Boolean(order.cashback_pending),
    cashbackUsed: Number(order.cashback_used || 0),
    notes: order.notes || '',
    createdAt: order.created_at,
    updatedAt: order.updated_at,
    cancelledAt: order.cancelled_at,
    cancelledBy: order.cancelled_by || '',
    sendStatus: order.winthor_send_status || '',
    sendError: order.winthor_send_error || '',
    sendRetryAt: order.winthor_retry_at || null,
    referral: order.referral_seller_code == null ? null : {
      sellerCode: Number(order.referral_seller_code), sellerName: formatPersonName(order.referral_seller_name),
    },
    sellerCode: order.winthor_seller_code == null ? null : Number(order.winthor_seller_code),
    sellerReason: order.winthor_seller_reason || '',
    // A bonificacao acompanha o pedido pago: e cancelada junto com ele, nunca sozinha.
    // Sem NUMPED: so em analise. Com NUMPED: so Bloqueado (B) ou Liberado (L) no WinThor; a posicao
    // e conferida de novo no WinThor na hora do cancelamento.
    canCancel: Number(order.sale_type) !== 5 && order.winthor_send_status !== 'sending' && (
      order.winthor_order_number == null
        ? order.status === 'analysis'
        : ['analysis', 'released'].includes(order.status)
          && (!order.winthor_status_code || ['B', 'L'].includes(String(order.winthor_status_code).trim().toUpperCase()))),
    customer: {
      id: Number(order.customer_id), externalId: order.customer_external_id == null ? null : Number(order.customer_external_id), legalName: order.legal_name, tradeName: order.trade_name,
      document: order.document, email: order.email, phone: order.phone,
    },
    items: itemRows.filter((item) => Number(item.order_id) === Number(order.id)).map((item) => ({
      id: Number(item.id), productId: Number(item.product_id), code: Number(item.code), name: item.name,
      image: productImageUrl({ ...item, id: item.product_id }),
      boxes: Number(item.boxes), units: Number(item.units), unitsPerBox: Number(item.units_per_box),
      unitPrice: Number(item.unit_price), lineTotal: Number(item.line_total), isGift: Boolean(item.is_gift), campaignCode: item.campaign_code == null ? null : Number(item.campaign_code),
    })),
  }))
}

function decodeBannerImage(dataUrl, allowGif = false, maxSizeMb = 5) {
  if (!dataUrl) return null
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!match) throw new Error('Imagem inválida. Use PNG, JPG ou WEBP.')
  const data = Buffer.from(match[2], 'base64')
  if (!data.length || data.length > maxSizeMb * 1024 * 1024) throw new Error(`A imagem deve ter no máximo ${maxSizeMb} MB.`)
  // O tipo gravado é o real (pela assinatura do arquivo), não o declarado pelo navegador:
  // um JPEG salvo com extensão .png continua aceito, mas um arquivo que não é imagem é recusado.
  const mime = detectImageMime(data)
  if (!mime) throw new Error('O arquivo não é uma imagem PNG, JPG ou WEBP válida.')
  if (mime === 'image/gif' && !allowGif) throw new Error('GIF animado é permitido somente no banner principal.')
  return { mime, data }
}

function detectImageMime(data) {
  if (data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length > 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (data.length > 6 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) return 'image/gif'
  return null
}

function institutionalPageJson(row) {
  const version = row.updated_at ? new Date(row.updated_at).getTime() : Date.now()
  return {
    heroTitle: row.hero_title,
    heroSubtitle: row.hero_subtitle,
    historyTitle: row.history_title,
    historyText: row.history_text,
    valuesTitle: row.values_title,
    valuesText: row.values_text,
    heroImageUrl: row.hero_image_data ? `/api/site/institutional/image/hero?v=${version}` : null,
    historyImageUrl: row.history_image_data ? `/api/site/institutional/image/history?v=${version}` : null,
    updatedAt: row.updated_at,
  }
}

async function findMissingBannerDestination(database, banners) {
  const configurations = {
    sections: { column: 'section_code', label: 'seção' },
    products: { column: 'external_id', label: 'produto' },
    suppliers: { column: 'supplier_id', label: 'fornecedor' },
  }
  for (const banner of banners) {
    if (!banner.active) continue
    if (banner.destinationType === 'navigation') continue
    const codes = [...new Set(banner.destinationValues.map(Number))]
    if (banner.destinationType === 'campaigns') {
      const result = await database.query(
        "SELECT external_id AS code FROM discount_campaigns WHERE origin='ecommerce' AND active=TRUE AND external_id = ANY($1::int[])",
        [codes],
      )
      const availableCodes = new Set(result.rows.map((row) => Number(row.code)))
      const missingCode = codes.find((code) => !availableCodes.has(code))
      if (missingCode) return { label: 'campanha', code: missingCode }
      continue
    }
    const configuration = configurations[banner.destinationType]
    const result = await database.query(
      `SELECT DISTINCT ${configuration.column} AS code FROM products
       WHERE active=TRUE AND ${configuration.column} = ANY($1::int[])`,
      [codes],
    )
    const availableCodes = new Set(result.rows.map((row) => Number(row.code)))
    const missingCode = codes.find((code) => !availableCodes.has(code))
    if (missingCode) return { label: configuration.label, code: missingCode }
  }
  return null
}

function bannerDestinationUrl(banner) {
  if (banner.destinationType === 'navigation') return banner.navigationPath || '/#produtos'
  return banner.id ? `/?banner=${banner.id}#produtos` : '/#produtos'
}

function postgresIntegerArray(values) {
  return `{${values.map(Number).join(',')}}`
}

function decodeProductImage(dataUrl) {
  const match = /^data:(image\/webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''))
  if (!match) throw new Error('Imagem inválida. A foto do produto deve estar no formato WEBP.')
  const data = Buffer.from(match[2], 'base64')
  if (!data.length || data.length > 5 * 1024 * 1024) throw new Error('A foto deve ter no máximo 5 MB.')
  if (data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WEBP') throw new Error('O arquivo não é uma imagem WEBP válida.')
  return { mime: match[1], data }
}

function productImageUrl(row) {
  if (row.image_hidden) return null
  if (row.image_uploaded) {
    const version = row.image_updated_at ? new Date(row.image_updated_at).getTime() : Date.now()
    return `/api/products/${row.id}/image?v=${version}`
  }
  return row.image_path || null
}

const money2 = (value) => Math.round(Number(value || 0) * 100) / 100
function currentBrasiliaDate() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date())
  const part = (type) => parts.find((item) => item.type === type)?.value || ''
  return `${part('year')}-${part('month')}-${part('day')}`
}
const PRICE_TABLES = [1, 2, 3, 4, 5, 6, 7]
const priceTableOf = (value) => (PRICE_TABLES.includes(Number(value)) ? Number(value) : 1)
// Coluna segura: o número é validado contra PRICE_TABLES antes de entrar no SQL.
const priceColumn = (table) => `price_${priceTableOf(table)}`

// Pedido minimo padrao, usado quando o plano ainda nao tem o minimo sincronizado do WinThor.
const DEFAULT_MINIMUM_ORDER = 200
// Planos que nunca podem ser usados no e-commerce (54 = A VISTA DESCARREGO). A sincronizacao ja
// os exclui; o filtro aqui protege contra cargas antigas.
const BLOCKED_PAYMENT_PLAN_CODES = new Set(['54'])
const sellablePlans = (plans) => (Array.isArray(plans) ? plans : [])
  .filter((plan) => plan && !BLOCKED_PAYMENT_PLAN_CODES.has(String(plan.code).trim()))
// Pedido minimo do plano escolhido (PCPLPAG.VLMINPEDIDO), em reais.
function planMinimumOrder(plan) {
  const value = plan?.minOrder
  return value !== null && value !== undefined && Number.isFinite(Number(value)) && Number(value) >= 0
    ? money2(value) : DEFAULT_MINIMUM_ORDER
}
// Menor pedido minimo entre os planos liberados: e o que a barra do carrinho mostra.
function lowestMinimumOrder(plans) {
  const values = sellablePlans(plans).map(planMinimumOrder)
  return values.length ? Math.min(...values) : DEFAULT_MINIMUM_ORDER
}

// Região de preço e planos do cliente vindos do WinThor. Sem condições sincronizadas
// (cadastro em análise ou ainda sem CODCLI), o cliente não tem região e não vê preço.
async function customerPricing(database, customer) {
  if (!customer) return null
  const result = await database.query(
    `SELECT cc.price_region,cc.stock_branch,cc.invoice_branch,cc.is_blocked,
            cc.is_contribution_exempt,cc.allow_sales_multiple,cc.payment_plans,
            cc.restricted_supplier_ids,c.state AS destination_state
     FROM customer_commercial_conditions cc
     JOIN customers c ON c.id=cc.customer_id
     WHERE cc.customer_id=$1`,
    [customer.id],
  )
  const row = result.rows[0]
  const plans = sellablePlans(row?.payment_plans).map((plan) => ({
    code: String(plan.code),
    label: String(plan.label),
    priceTable: priceTableOf(plan.priceTable),
    days: Number.isFinite(Number(plan.days)) && plan.days !== null && plan.days !== undefined ? Number(plan.days) : null,
    minOrder: planMinimumOrder(plan),
  }))
  const region = row?.price_region != null ? Number(row.price_region) : null
  const restrictedSupplierIds = (Array.isArray(row?.restricted_supplier_ids) ? row.restricted_supplier_ids : [])
    .map(Number).filter((value) => Number.isSafeInteger(value) && value > 0)
  const stockBranch = [1, 3].includes(Number(row?.stock_branch)) ? Number(row.stock_branch) : null
  const invoiceBranch = [1, 3].includes(Number(row?.invoice_branch)) ? Number(row.invoice_branch) : null
  const destinationState = String(row?.destination_state || '').trim().toUpperCase().slice(0, 2)
  return { region, stockBranch, invoiceBranch, destinationState,
    isNetworkCustomer: customer.sales_channel === 'Redes',
    isBlocked: Boolean(row?.is_blocked), isContributionExempt: Boolean(row?.is_contribution_exempt),
    allowSalesMultiple: row?.allow_sales_multiple !== false, plans,
    priceTables: [...new Set(plans.map((plan) => plan.priceTable))], restrictedSupplierIds }
}

// A cobranca enviada ao WinThor sai do plano: a vista (prazo 0) e Dinheiro; a prazo e Boleto.
// Sem o prazo sincronizado (cargas antigas), usa o nome do plano.
function chargingForPlan(plan) {
  const cash = plan.days != null ? plan.days === 0 : /VISTA/i.test(String(plan.label))
  return cash ? { code: 'DH', label: 'Dinheiro' } : { code: 'BK', label: 'Boleto' }
}

// Menor preço positivo entre as tabelas dos planos liberados para o cliente.
function lowestPlanPrice(row, priceTables, pricing = null) {
  const prices = priceTables.map((table) => Number(row?.[priceColumn(table)])).filter((price) => price > 0)
  if (!prices.length) return null
  const basePrice = Math.min(...prices)
  if (!pricing?.isContributionExempt) return basePrice
  // Para cliente isento, a ausência da combinação produto/filial/UF não
  // pode silenciosamente virar preço normal: isso subfaturaria o pedido.
  if (row?.tax_increase_percent == null) return null
  const increasePercent = Number(row?.tax_increase_percent)
  if (!Number.isFinite(increasePercent) || increasePercent < 0) return null
  if (increasePercent === 0) return basePrice
  // O preço fiscal final usa duas casas: o terceiro decimal define se a
  // segunda casa sobe ou permanece (arredondamento comercial mais próximo).
  return money2(basePrice * (1 + increasePercent / 100))
}

async function staffProductPricing(database, productId) {
  const [regionResult, planResult] = await Promise.all([
    database.query(
      `SELECT region,${PRICE_TABLES.map((table) => `price_${table}`).join(',')},updated_at
       FROM region_prices WHERE product_id=$1 ORDER BY region`,
      [productId],
    ),
    database.query(
      `SELECT DISTINCT plan->>'code' AS code,plan->>'label' AS label,
              (plan->>'priceTable')::integer AS price_table
       FROM customer_commercial_conditions c
       CROSS JOIN LATERAL jsonb_array_elements(c.payment_plans) plan
       WHERE jsonb_typeof(c.payment_plans)='array'
         AND plan ? 'code' AND plan ? 'priceTable'
         AND NOT (plan->>'code' = ANY($1::text[]))
         AND (plan->>'priceTable')::integer BETWEEN 1 AND 7
       ORDER BY label,code,price_table`,
      [[...BLOCKED_PAYMENT_PLAN_CODES]],
    ),
  ])
  const plans = planResult.rows.length
    ? planResult.rows.map((plan) => ({
        code: String(plan.code),
        label: String(plan.label || `Plano ${plan.code}`),
        priceTable: priceTableOf(plan.price_table),
      }))
    : PRICE_TABLES.map((table) => ({ code: `T${table}`, label: `Tabela ${table}`, priceTable: table }))
  const rows = []
  const allPrices = []
  let updatedAt = null
  for (const region of regionResult.rows) {
    if (region.updated_at && (!updatedAt || new Date(region.updated_at) > new Date(updatedAt))) updatedAt = region.updated_at
    for (const plan of plans) {
      const value = Number(region[priceColumn(plan.priceTable)])
      const unitPrice = value > 0 ? value : null
      if (unitPrice !== null) allPrices.push(unitPrice)
      rows.push({
        region: Number(region.region),
        planCode: plan.code,
        planLabel: plan.label,
        priceTable: plan.priceTable,
        unitPrice,
      })
    }
  }
  return {
    minPrice: allPrices.length ? Math.min(...allPrices) : null,
    maxPrice: allPrices.length ? Math.max(...allPrices) : null,
    updatedAt,
    rows,
  }
}

async function eligibleCartGifts(database, pricing, paidLines, customerExternalId, customerCity, changingProductId = null, previousQuantity = 0) {
  const ids = [...new Set(paidLines.map((line) => Number(line.product.id)))]
  if (!ids.length) return []
  const campaigns = await database.query(
    `SELECT dc.external_id,dc.name,dc.rule_type,dc.buy_quantity,dc.threshold_basis,dc.reward_items,dc.allow_repeat,
            dc.customer_limit,dc.customer_limit_basis,dc.total_limit,dc.total_limit_basis,
            dc.allowed_customer_ids,dc.allowed_cities,dc.exclude_network_customers,dcp.product_id
     FROM discount_campaigns dc JOIN discount_campaign_products dcp ON dcp.campaign_id=dc.id
     WHERE dc.origin='ecommerce' AND dc.active=TRUE AND dc.rule_type='buy_get'
       AND dc.starts_on<=$1::date AND dc.ends_on>=$1::date AND dcp.product_id=ANY($2::integer[])`,
    [currentBrasiliaDate(), ids],
  )
  const byCampaign = new Map()
  for (const row of campaigns.rows) {
    if (!campaignAllowed(row, customerExternalId, customerCity, pricing.isNetworkCustomer)) continue
    const code = Number(row.external_id)
    const campaign = byCampaign.get(code) || { ...row, productIds: new Set() }
    campaign.productIds.add(Number(row.product_id))
    byCampaign.set(code, campaign)
  }
  const limitedGifts = [...byCampaign.values()].filter((item) => item.customer_limit != null || item.total_limit != null)
  const giftUsage = await campaignUsage(database, limitedGifts.map((item) => Number(item.external_id)), customerExternalId)
  const availableGifts = await availableCampaignCodes(database, limitedGifts.map((item) => Number(item.external_id)),
    customerExternalId, pricing.restrictedSupplierIds)
  for (const item of limitedGifts) {
    const qualified = paidLines.filter((line) => item.productIds.has(Number(line.product.id)))
    const used = giftUsage.get(Number(item.external_id))
    if (!availableGifts.has(Number(item.external_id))) {
      byCampaign.delete(Number(item.external_id))
    } else if (campaignLimitExceeded(item, qualified, used)) {
      const changedLine = qualified.find((line) => Number(line.product.id) === Number(changingProductId))
      if (changedLine) {
        const remaining = campaignRemaining(item, used)
        const others = qualified.filter((line) => line !== changedLine)
        const multiple = purchaseMultiple(pricing, changedLine.product)
        const capacity = Math.min(
          (remaining.customer - campaignMeasure(others, item.customer_limit_basis)) * (item.customer_limit_basis === 'boxes' ? Number(changedLine.product.units_per_box) : 1),
          (remaining.total - campaignMeasure(others, item.total_limit_basis)) * (item.total_limit_basis === 'boxes' ? Number(changedLine.product.units_per_box) : 1),
        )
        const maximum = Math.max(0, Math.floor((capacity + 1e-7) / multiple) * multiple)
        throw new RequestError(`A campanha ${item.name} permite no máximo ${maximum} unidades deste produto no carrinho. Você ainda pode adicionar ${Math.max(0, maximum - previousQuantity)} unidade(s), respeitando o múltiplo de ${multiple}.`, 409, 'CAMPAIGN_LIMIT')
      }
      throw new RequestError(`A quantidade da campanha ${item.name} excede o saldo disponível. Ajuste o carrinho.`, 409, 'CAMPAIGN_LIMIT')
    }
  }
  const proposed = campaignGiftQuantities([...byCampaign.values()], paidLines)
  if (!proposed.length) return []
  const products = await database.query(
    `SELECT p.id,p.external_id,p.supplier_id,p.section_code,p.name,p.brand,p.package,p.master_package,
            p.units_per_box,p.sales_multiple,p.sales_multiple_branch_1,p.sales_multiple_branch_3,p.min_boxes,p.department_code,p.department,p.section,
            p.image_path,p.image_data IS NOT NULL AS image_uploaded,p.image_hidden,p.image_updated_at,
            p.price_date,p.orders_last_30_days,p.ean,p.manufacturer_code,p.ncm_code
     FROM products p WHERE p.active=TRUE AND p.external_id=ANY($1::integer[])`,
    [[...new Set(proposed.map((gift) => gift.code))]],
  )
  const byCode = new Map(products.rows.map((product) => [Number(product.external_id), product]))
  const restricted = new Set(pricing.restrictedSupplierIds || [])
  const validByCampaign = new Map()
  for (const gift of proposed) {
    const product = byCode.get(gift.code)
    const valid = Boolean(product) && !restricted.has(Number(product.supplier_id))
    validByCampaign.set(gift.campaignCode, (validByCampaign.get(gift.campaignCode) ?? true) && valid)
  }
  return proposed.filter((gift) => validByCampaign.get(gift.campaignCode))
    .map((gift) => ({ ...gift, product: byCode.get(gift.code),
      buyProductIds: byCampaign.get(gift.campaignCode)?.productIds || new Set() }))
}

// Calcula as linhas do carrinho com o preço da região do cliente na tabela do plano escolhido.
async function priceCartItems(database, pricing, plan, items, customerExternalId = null, customerCity = '', changingProductId = null, previousQuantity = 0) {
  const quantities = new Map()
  for (const item of items) {
    const quantity = (quantities.get(Number(item.productId)) || 0) + Number(item.quantity)
    if (!Number.isSafeInteger(quantity) || quantity > 100000) throw new RequestError('Quantidade inválida no carrinho.')
    quantities.set(Number(item.productId), quantity)
  }
  items = [...quantities].map(([productId, quantity]) => ({ productId, quantity }))
  const productIds = [...new Set(items.map((item) => item.productId))]
  const placeholders = productIds.map((_, index) => `$${index + 4}`).join(',')
  const result = await database.query(
    `SELECT p.id, p.external_id, p.supplier_id, p.department_code, p.section_code, p.name, p.units_per_box, p.sales_multiple, p.sales_multiple_branch_1, p.sales_multiple_branch_3,
            CASE WHEN rp.${priceColumn(plan.priceTable)} > 0 THEN rp.${priceColumn(plan.priceTable)} END AS price,
            (SELECT pta.increase_percent FROM product_tax_adjustments pta
              WHERE pta.product_id=p.id AND pta.branch=$2 AND pta.destination_state=$3) AS tax_increase_percent
     FROM products p
     LEFT JOIN region_prices rp ON rp.product_id = p.id AND rp.region = $1
     WHERE p.active = TRUE AND p.id IN (${placeholders})`,
    [pricing.region, pricing.invoiceBranch ?? -1, pricing.destinationState || '', ...productIds],
  )
  const productMap = new Map(result.rows.map((product) => [Number(product.id), product]))
  const restrictedSuppliers = new Set(pricing.restrictedSupplierIds || [])
  const restrictedProduct = result.rows.find((product) => restrictedSuppliers.has(Number(product.supplier_id)))
  if (restrictedProduct) {
    throw new RequestError(`O produto ${restrictedProduct.external_id} - ${restrictedProduct.name} não está disponível para este cadastro.`)
  }
  if (productMap.size !== productIds.length) throw new RequestError('Um ou mais produtos não estão disponíveis.')
  const lines = items.map((item) => {
    const product = productMap.get(item.productId)
    if (product.price == null) {
      throw new RequestError(`O produto ${product.external_id} - ${product.name} está sem preço para o seu cadastro. Remova-o do carrinho.`)
    }
    const units = item.quantity
    const salesMultiple = purchaseMultiple(pricing, product)
    if (units < salesMultiple || units % salesMultiple !== 0) {
      throw new RequestError(`A quantidade do produto ${product.external_id} deve ser um múltiplo de ${salesMultiple} unidades.`)
    }
    const baseUnitPrice = lowestPlanPrice({ [priceColumn(plan.priceTable)]: product.price, tax_increase_percent: product.tax_increase_percent }, [plan.priceTable], pricing)
    if (baseUnitPrice == null) {
      throw new RequestError(`O produto ${product.external_id} - ${product.name} está sem preço para o seu cadastro. Remova-o do carrinho.`)
    }
    const unitPrice = baseUnitPrice
    const discountPercent = 0
    return {
      product,
      units,
      boxes: Math.max(1, Math.ceil(units / Number(product.units_per_box))),
      // Preco de tabela da regiao/plano, sem o acrescimo dos clientes isentos: e o que o WinThor conhece.
      tablePrice: Number(product.price),
      taxIncreasePercent: pricing.isContributionExempt ? Number(product.tax_increase_percent || 0) : 0,
      baseUnitPrice,
      unitPrice,
      discountPercent,
      campaignCode: null,
      campaignDescription: null,
      lineTotal: money2(units * unitPrice),
    }
  })
  const campaignPlaceholders = productIds.map((_, index) => `$${index + 2}`).join(',')
  const campaignResult = await database.query(
    `SELECT dc.external_id,dc.name,dc.rule_type,dc.discount_value,dc.threshold_basis,
            dc.threshold_quantity,dc.buy_quantity,dc.free_quantity,dc.reward_product_codes,dc.reward_items,
            dc.allowed_customer_ids,dc.allowed_cities,dc.exclude_network_customers,dcp.product_id,
            dc.customer_limit,dc.customer_limit_basis,dc.total_limit,dc.total_limit_basis
     FROM discount_campaigns dc
     JOIN discount_campaign_products dcp ON dcp.campaign_id=dc.id
     WHERE dc.origin='ecommerce' AND dc.active=TRUE
       AND dc.starts_on<=$1::date AND dc.ends_on>=$1::date
       AND dcp.product_id IN (${campaignPlaceholders})`,
    [currentBrasiliaDate(), ...productIds],
  )
  const campaignMap = new Map()
  for (const row of campaignResult.rows) {
    if (!campaignAllowed(row, customerExternalId, customerCity, pricing.isNetworkCustomer)) continue
    const code = Number(row.external_id)
    const campaign = campaignMap.get(code) || { ...row, productIds: new Set() }
    campaign.productIds.add(Number(row.product_id))
    campaignMap.set(code, campaign)
  }
  const limited = [...campaignMap.values()].filter((item) => item.customer_limit != null || item.total_limit != null)
  const usage = await campaignUsage(database, limited.map((item) => Number(item.external_id)), customerExternalId)
  const availableLimited = await availableCampaignCodes(database, limited.map((item) => Number(item.external_id)),
    customerExternalId, pricing.restrictedSupplierIds)
  for (const item of limited) {
    if (!availableLimited.has(Number(item.external_id))) {
      campaignMap.delete(Number(item.external_id))
    }
  }
  const discounts = campaignDiscounts([...campaignMap.values()], lines)
  for (const line of lines) {
    const selected = discounts.get(Number(line.product.id))
    if (!selected) continue
    const discount = Math.min(line.lineTotal, money2(selected.cents / 100))
    line.lineTotal = money2(line.lineTotal - discount)
    line.unitPrice = money2(line.lineTotal / line.units)
    line.discountPercent = money2(discount / (line.units * line.baseUnitPrice) * 100)
    line.discountAmount = discount
    line.campaignCode = Number(selected.campaign.external_id)
    line.campaignDescription = selected.campaign.name
    line.campaignRuleType = selected.campaign.rule_type
  }
  for (const item of limited) {
    if (!campaignMap.has(Number(item.external_id))) continue
    const discounted = lines.filter((line) => line.campaignCode === Number(item.external_id) && line.discountAmount > 0)
    if (discounted.length && campaignLimitExceeded(item, discounted, usage.get(Number(item.external_id)))) {
      const remaining = campaignRemaining(item, usage.get(Number(item.external_id)))
      const changedLine = discounted.find((line) => Number(line.product.id) === Number(changingProductId))
      if (changedLine) {
        const others = discounted.filter((line) => line !== changedLine)
        const multiple = purchaseMultiple(pricing, changedLine.product)
        const capacity = Math.min(
          (remaining.customer - campaignMeasure(others, item.customer_limit_basis)) * (item.customer_limit_basis === 'boxes' ? Number(changedLine.product.units_per_box) : 1),
          (remaining.total - campaignMeasure(others, item.total_limit_basis)) * (item.total_limit_basis === 'boxes' ? Number(changedLine.product.units_per_box) : 1),
        )
        const maximum = Math.max(0, Math.floor((capacity + 1e-7) / multiple) * multiple)
        throw new RequestError(`A campanha ${item.name} permite no máximo ${maximum} unidades deste produto no carrinho. Você ainda pode adicionar ${Math.max(0, maximum - previousQuantity)} unidade(s), respeitando o múltiplo de ${multiple}.`, 409, 'CAMPAIGN_LIMIT')
      }
      throw new RequestError(`O limite da campanha ${item.name} foi atingido. Restam ${Number.isFinite(remaining.customer) ? remaining.customer.toLocaleString('pt-BR') : 'sem limite por cliente'} ${item.customer_limit_basis === 'boxes' ? 'caixas' : 'unidades'} para este cliente e ${Number.isFinite(remaining.total) ? remaining.total.toLocaleString('pt-BR') : 'sem limite geral'} ${item.total_limit_basis === 'boxes' ? 'caixas' : 'unidades'} no total. Ajuste o carrinho.`, 409, 'CAMPAIGN_LIMIT')
    }
  }
  const gifts = await eligibleCartGifts(database, pricing, lines, customerExternalId, customerCity, changingProductId, previousQuantity)
  for (const gift of gifts) {
    for (const line of lines) {
      if (gift.buyProductIds.has(Number(line.product.id))) {
        line.giftCampaignCodes ||= []
        if (!line.giftCampaignCodes.includes(gift.campaignCode)) line.giftCampaignCodes.push(gift.campaignCode)
      }
    }
  }
  for (const gift of gifts) {
    lines.push({ product: gift.product, units: gift.quantity,
      boxes: Math.max(1, Math.ceil(gift.quantity / Number(gift.product.units_per_box || 1))),
      baseUnitPrice: 0, unitPrice: 0, discountPercent: 100,
      campaignCode: gift.campaignCode, campaignDescription: gift.campaignName,
      isGift: true, lineTotal: 0 })
  }
  return { lines, total: money2(lines.reduce((sum, line) => sum + line.lineTotal, 0)) }
}

async function applyCoupon(database, couponCode, lines, customerId, { lock = false, isNetworkCustomer = false } = {}) {
  const code = String(couponCode || '').trim().toUpperCase()
  const subtotal = money2(lines.reduce((sum, line) => sum + line.lineTotal, 0))
  if (!code) return { subtotal, total: subtotal, coupon: null }
  const result = await database.query(
    `SELECT c.id,c.code,c.description,c.discount_type,c.discount_value,c.scope_type,c.max_uses,c.max_uses_per_customer,c.first_order_only,c.exclude_network_customers
     FROM coupons c
     WHERE UPPER(c.code)=UPPER($1) AND c.active=TRUE
       AND (c.starts_at IS NULL OR c.starts_at<=CURRENT_TIMESTAMP)
       AND (c.ends_at IS NULL OR c.ends_at>CURRENT_TIMESTAMP)
     LIMIT 1${lock ? ' FOR UPDATE OF c' : ''}`,
    [code],
  )
  const coupon = result.rows[0]
  if (!coupon) throw new RequestError('Cupom inválido, inativo ou fora do período de utilização.', 400, 'INVALID_COUPON')
  if (coupon.exclude_network_customers && isNetworkCustomer) throw new RequestError('Este cupom não está disponível para o seu cadastro.', 403)
  if (coupon.first_order_only) {
    const priorOrder = await database.query(
      `SELECT 1 FROM orders WHERE customer_id=$1 AND status<>'cancelled' LIMIT 1`,
      [customerId],
    )
    if (priorOrder.rows.length) throw new RequestError('Este cupom é válido apenas para a primeira compra no e-commerce.', 409)
  }
  if (coupon.max_uses !== null || coupon.max_uses_per_customer !== null) {
    const uses = await database.query(
      `SELECT COUNT(*)::integer AS total,
              COUNT(*) FILTER (WHERE o.customer_id=$2)::integer AS customer_total
       FROM order_coupons oc JOIN orders o ON o.id=oc.order_id
       WHERE oc.coupon_id=$1 AND o.status<>'cancelled'`,
      [coupon.id, customerId],
    )
    if ((coupon.max_uses !== null && Number(uses.rows[0].total) >= Number(coupon.max_uses))
      || (coupon.max_uses_per_customer !== null && Number(uses.rows[0].customer_total) >= Number(coupon.max_uses_per_customer))) {
      throw new RequestError('Este cupom expirou ou atingiu o limite de utilização.', 409)
    }
  }
  const targetResult = coupon.scope_type === 'order' ? { rows: [] } : await database.query('SELECT target_value FROM coupon_targets WHERE coupon_id=$1', [coupon.id])
  const targets = new Set(targetResult.rows.map((row) => Number(row.target_value)))
  const eligibleLines = lines.filter((line) => {
    if (coupon.scope_type === 'order') return true
    if (coupon.scope_type === 'products') return targets.has(Number(line.product.external_id))
    if (coupon.scope_type === 'suppliers') return targets.has(Number(line.product.supplier_id))
    return targets.has(Number(line.product.section_code))
  })
  const eligibleSubtotal = money2(eligibleLines.reduce((sum, line) => sum + line.lineTotal, 0))
  if (eligibleSubtotal <= 0) throw new RequestError('Este cupom não se aplica aos produtos do seu pedido.')
  const value = Number(coupon.discount_value)
  const discountAmount = money2(Math.min(eligibleSubtotal, coupon.discount_type === 'percent' ? eligibleSubtotal * value / 100 : value))
  return {
    subtotal,
    total: money2(Math.max(0, subtotal - discountAmount)),
    coupon: {
      id: Number(coupon.id), code: coupon.code, description: coupon.description,
      discountType: coupon.discount_type, discountValue: value, eligibleSubtotal, discountAmount,
    },
  }
}

// Valida o snapshot da filial e desconta pedidos do e-commerce que ainda nao
// estavam refletidos no WinThor quando esse snapshot foi produzido.
async function productAvailability(database, products, pricing) {
  if (!products.length) return new Map()
  const ids = [...new Set(products.map((product) => Number(product.id)))]
  // O banco temporário local não suporta a comparação de timestamps usada na
  // reserva de pedidos. Em produção, a consulta considera essas reservas.
  const result = !process.env.DATABASE_URL
    ? await database.query('SELECT product_id,branch,available_units AS units FROM product_stocks WHERE product_id=ANY($1::bigint[]) AND branch IN (1,3)', [ids])
    : await database.query(
      `WITH pending AS (
       SELECT oi.product_id,o.stock_branch AS branch,SUM(oi.units) AS units
       FROM orders o JOIN order_items oi ON oi.order_id=o.id
       JOIN stock_sync_state ss ON ss.branch=o.stock_branch
       WHERE o.status<>'cancelled' AND oi.product_id=ANY($1::bigint[])
         AND (o.winthor_order_number IS NULL OR o.winthor_entered_at IS NULL
              OR ss.source_updated_at<=o.winthor_entered_at)
       GROUP BY oi.product_id,o.stock_branch
     )
     SELECT ps.product_id,ps.branch,
            GREATEST(0,ps.available_units-COALESCE(pending.units,0)) AS units
     FROM product_stocks ps
     LEFT JOIN pending ON pending.product_id=ps.product_id AND pending.branch=ps.branch
     WHERE ps.product_id=ANY($1::bigint[]) AND ps.branch IN (1,3)`,
      [ids],
    )
  const byProduct = new Map()
  for (const stock of result.rows) {
    const branches = byProduct.get(Number(stock.product_id)) || new Map()
    branches.set(Number(stock.branch), Number(stock.units))
    byProduct.set(Number(stock.product_id), branches)
  }
  return new Map(products.map((product) => {
    const branches = byProduct.get(Number(product.id)) || new Map()
    const allowedBranches = pricing?.stockBranch ? [pricing.stockBranch] : [1, 3]
    return [Number(product.id), allowedBranches.some((branch) =>
      (branches.get(branch) || 0) >= purchaseMultiple(
        pricing?.stockBranch ? pricing : { stockBranch: branch, allowSalesMultiple: true }, product,
      ))]
  }))
}

async function validateOrderStock(database, stockBranch, lines) {
  if (![1, 3].includes(Number(stockBranch))) {
    throw new RequestError('A filial de atendimento deste cadastro ainda não foi sincronizada.', 503)
  }
  const totals = new Map()
  for (const line of lines) {
    const id = Number(line.product.id)
    const entry = totals.get(id) || { product: line.product, units: 0 }
    entry.units += Number(line.units)
    totals.set(id, entry)
  }
  lines = [...totals.values()]
  const productIds = [...totals.keys()]
  const placeholders = productIds.map((_, index) => `$${index + 2}`).join(',')
  const result = await database.query(
    `SELECT ps.product_id, ps.available_units, ss.source_updated_at, p.external_id, p.name,
            COALESCE((
              SELECT SUM(oi.units)
              FROM order_items oi
              JOIN orders o ON o.id=oi.order_id
              WHERE oi.product_id=ps.product_id AND o.stock_branch=ps.branch
                AND o.status<>'cancelled'
                AND (o.winthor_order_number IS NULL OR o.winthor_entered_at IS NULL
                     OR ss.source_updated_at<=o.winthor_entered_at)
            ),0) AS local_pending_units
     FROM product_stocks ps
     JOIN stock_sync_state ss ON ss.branch=ps.branch
     JOIN products p ON p.id=ps.product_id
     WHERE ps.branch=$1 AND ps.product_id IN (${placeholders})
     FOR UPDATE OF ps`,
    [stockBranch, ...productIds],
  )
  const stockByProduct = new Map(result.rows.map((row) => [Number(row.product_id), row]))
  for (const line of lines) {
    const stock = stockByProduct.get(Number(line.product.id))
    if (!stock) {
      throw new RequestError(`O estoque do produto ${line.product.external_id} ainda não foi sincronizado. Tente novamente em alguns minutos.`, 503)
    }
    const sourceTime = new Date(stock.source_updated_at).getTime()
    if (!Number.isFinite(sourceTime) || Date.now() - sourceTime > stockMaxAgeMs) {
      throw new RequestError('O estoque está sendo atualizado. Aguarde alguns minutos antes de finalizar o pedido.', 503)
    }
    const available = Math.max(0, Number(stock.available_units) - Number(stock.local_pending_units))
    if (line.units > available) {
      throw new RequestError(`A quantidade solicitada do produto ${stock.external_id} - ${stock.name} não está disponível no momento. Ajuste o carrinho e tente novamente.`, 409)
    }
  }
}

async function activeCampaignOffers(database, productIds, customerExternalId = null, customerCity = '', includeAll = false, isNetworkCustomer = false, restrictedSupplierIds = []) {
  const ids = [...new Set(productIds.map(Number).filter((value) => Number.isSafeInteger(value) && value > 0))]
  if (!ids.length) return new Map()
  const placeholders = ids.map((_, index) => `$${index + 2}`).join(',')
  const customerParam = ids.length + 2
  const result = await database.query(
    `SELECT dcp.product_id,dc.external_id,dc.description,dcp.min_quantity,dcp.max_quantity,
            dcp.discount_percent,dcp.discount_type
     FROM discount_campaign_products dcp
     JOIN discount_campaigns dc ON dc.id=dcp.campaign_id
     WHERE dc.origin='ecommerce' AND dc.rule_type='percent' AND dc.threshold_basis='units'
       AND dc.active=TRUE AND dc.starts_on<=$1::date AND dc.ends_on>=$1::date
       AND dcp.product_id IN (${placeholders})
       AND ($${customerParam + 2}::boolean OR dc.allowed_customer_ids='{}'::integer[] OR $${customerParam}::integer=ANY(dc.allowed_customer_ids))
       AND ($${customerParam + 2}::boolean OR dc.allowed_cities='{}'::text[] OR $${customerParam + 1}::text=ANY(dc.allowed_cities))
       AND ($${customerParam + 2}::boolean OR NOT dc.exclude_network_customers OR NOT $${customerParam + 3}::boolean)
     ORDER BY dcp.product_id,dcp.discount_percent DESC,dc.external_id`,
    [currentBrasiliaDate(), ...ids, customerExternalId, normalizedCity(customerCity), includeAll, isNetworkCustomer],
  )
  const visibleCodes = includeAll ? null : await availableCampaignCodes(database, result.rows.map((row) => Number(row.external_id)), customerExternalId, restrictedSupplierIds)
  const offers = new Map()
  for (const row of result.rows) {
    if (visibleCodes && !visibleCodes.has(Number(row.external_id))) continue
    const productId = Number(row.product_id)
    offers.set(productId, [...(offers.get(productId) || []), {
      campaignCode: Number(row.external_id),
      campaign: row.description,
      minQuantity: Number(row.min_quantity),
      maxQuantity: row.max_quantity == null ? null : Number(row.max_quantity),
      discountPercent: Number(row.discount_percent),
      discountType: row.discount_type || '',
    }])
  }
  return offers
}

async function availableCampaignCodes(database, codes, customerCode, restrictedSupplierIds = []) {
  const unique = [...new Set(codes.filter((code) => Number.isSafeInteger(code) && code > 0))]
  if (!unique.length) return new Set()
  const result = await database.query(`SELECT dc.external_id,dc.rule_type,dc.threshold_basis,dc.threshold_quantity,dc.buy_quantity,
      dc.customer_limit,dc.customer_limit_basis,dc.total_limit,dc.total_limit_basis,
      p.units_per_box,p.sales_multiple,p.sales_multiple_branch_1
    FROM discount_campaigns dc JOIN discount_campaign_products dcp ON dcp.campaign_id=dc.id
    JOIN products p ON p.id=dcp.product_id AND p.active=TRUE
    WHERE dc.external_id=ANY($1::integer[]) AND dc.origin='ecommerce'
      AND ($2::integer[]='{}'::integer[] OR NOT p.supplier_id=ANY($2::integer[]))`,
  [unique, postgresIntegerArray(restrictedSupplierIds)])
  const byCode = new Map()
  for (const row of result.rows) {
    const code = Number(row.external_id)
    const item = byCode.get(code) || { campaign: row, products: [] }
    item.products.push(row)
    byCode.set(code, item)
  }
  const usage = await campaignUsage(database, [...byCode].filter(([, item]) =>
    item.campaign.customer_limit != null || item.campaign.total_limit != null).map(([code]) => code), customerCode)
  return new Set([...byCode].filter(([code, item]) =>
    campaignHasCapacity(item.campaign, item.products, usage.get(code))).map(([code]) => code))
}

// Sem NUMPED: so pedidos em analise. Com NUMPED: so Bloqueado (B) ou Liberado (L) no WinThor.
// Cancela no WinThor pela API Omega. A posicao (so Bloqueado ou Liberado) e conferida no WinThor
// na hora; montado/faturado e recusado la. 'already_cancelled' tambem conta como cancelado.
async function cancelInWinthor(numped, customerExternalId, orderId, reason, { forCustomer = false } = {}) {
  try {
    return await postOmegaOrderAction('/v1/winthor/pedidos/cancelar', {
      numped: Number(numped), customerId: Number(customerExternalId), hubId: `ECOMMERCE-${orderId}`, reason,
    })
  } catch (error) {
    if (!(error instanceof RequestError) || !forCustomer) throw error
    // Para o cliente, mensagens claras; a gestao recebe o motivo tecnico do WinThor.
    throw new RequestError('Não foi possível cancelar este pedido. Fale com a equipe Ômega.', error.status)
  }
}

async function markOrderCancelled(orderId, cancelledBy) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await client.query(
      `UPDATE orders SET status='cancelled', cancelled_at=CURRENT_TIMESTAMP, cancelled_by=$2, updated_at=CURRENT_TIMESTAMP
       WHERE id=$1 AND status<>'cancelled' RETURNING id, sale_type`,
      [orderId, cancelledBy],
    )
    if (result.rows.length) {
      await releaseCampaignUsage(client, orderId)
      await releaseCashbackOnCancel(client, orderId)
      if (Number(result.rows[0].sale_type) !== 5) await queueOrderStage(client, orderId, 'cancelled')
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}

// Pedido do e-commerce: sem NUMPED cancela so aqui; com NUMPED cancela antes no WinThor.
// A bonificacao ligada e cancelada primeiro (para nunca seguir item gratis sem o pedido pago).
async function cancelOrder(orderId, { customerId = null, cancelledBy }) {
  const found = await pool.query(
    `SELECT o.id, o.status, o.winthor_order_number, o.sale_type, o.winthor_send_status, c.external_id
     FROM orders o JOIN customers c ON c.id=o.customer_id
     WHERE o.id=$1${customerId ? ' AND o.customer_id=$2' : ''}`,
    customerId ? [orderId, customerId] : [orderId],
  )
  const order = found.rows[0]
  if (!order) throw new RequestError('Pedido não encontrado.', 404)
  if (Number(order.sale_type) === 5) throw new RequestError('A bonificação é cancelada junto com o pedido de origem.', 409)
  if (order.status === 'cancelled') throw new RequestError('Este pedido já foi cancelado.', 409)
  if (order.winthor_send_status === 'sending') {
    throw new RequestError('O pedido está sendo enviado ao WinThor. Tente cancelar em alguns instantes.', 409)
  }
  if (order.winthor_order_number != null && !['analysis', 'released'].includes(order.status)) {
    throw new RequestError('Este pedido já está em separação ou foi enviado e não pode mais ser cancelado.', 409)
  }
  if (order.winthor_order_number == null && order.status !== 'analysis') {
    throw new RequestError('Este pedido não pode mais ser cancelado.', 409)
  }
  const reason = customerId ? 'Cancelado pelo cliente no e-commerce' : 'Cancelado pela equipe no e-commerce'
  const bonuses = await pool.query(
    `SELECT id, winthor_order_number, winthor_send_status FROM orders
     WHERE parent_order_id=$1 AND status<>'cancelled'`,
    [orderId],
  )
  for (const bonus of bonuses.rows) {
    if (bonus.winthor_send_status === 'sending') {
      throw new RequestError('A bonificação do pedido está sendo enviada ao WinThor. Tente cancelar em alguns instantes.', 409)
    }
    if (bonus.winthor_order_number != null) {
      await cancelInWinthor(bonus.winthor_order_number, order.external_id, bonus.id, reason, { forCustomer: Boolean(customerId) })
    }
    await markOrderCancelled(Number(bonus.id), cancelledBy)
  }
  if (order.winthor_order_number != null) {
    await cancelInWinthor(order.winthor_order_number, order.external_id, orderId, reason, { forCustomer: Boolean(customerId) })
  }
  await markOrderCancelled(orderId, cancelledBy)
}

// Crédito disponível = LIMCRED - títulos em aberto - pedidos não faturados no WinThor
// - pedidos do e-commerce que ainda não estavam no WinThor na última leitura.
async function customerCreditSummary(database, customerId, { lock = false } = {}) {
  const conditionsResult = await database.query(
    `SELECT credit_limit, open_titles_amount, open_orders_amount, is_blocked, payment_plans, source_updated_at, updated_at
     FROM customer_commercial_conditions WHERE customer_id=$1${lock ? ' FOR UPDATE' : ''}`,
    [customerId],
  )
  if (!conditionsResult.rows.length) return null
  const row = conditionsResult.rows[0]
  const pendingResult = await database.query(
    `SELECT COALESCE(SUM(total),0) AS total FROM orders
     WHERE customer_id=$1 AND status <> 'cancelled'
       AND (winthor_order_number IS NULL OR $2::timestamptz IS NULL OR winthor_entered_at::timestamptz > $2::timestamptz)`,
    [customerId, row.source_updated_at || null],
  )
  const creditLimit = money2(row.credit_limit)
  const openTitlesAmount = money2(row.open_titles_amount)
  const openOrdersAmount = money2(row.open_orders_amount)
  const pendingOrdersAmount = money2(pendingResult.rows[0].total)
  return {
    isBlocked: Boolean(row.is_blocked),
    creditLimit,
    openTitlesAmount,
    openOrdersAmount,
    pendingOrdersAmount,
    availableCredit: Math.max(0, money2(creditLimit - openTitlesAmount - openOrdersAmount - pendingOrdersAmount)),
    paymentPlans: sellablePlans(row.payment_plans).map((plan) => ({ ...plan, minOrder: planMinimumOrder(plan) })),
    minimumOrder: lowestMinimumOrder(row.payment_plans),
    updatedAt: row.source_updated_at || row.updated_at,
  }
}

function validIntegrationToken(request) {
  const expected = String(process.env.PRODUCT_SYNC_TOKEN || '')
  const received = String(request.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!expected || !received) return false
  const expectedBuffer = Buffer.from(expected)
  const receivedBuffer = Buffer.from(received)
  return expectedBuffer.length === receivedBuffer.length && timingSafeEqual(expectedBuffer, receivedBuffer)
}

// Desativada: revelava quais e-mails são da gestão. A tela de login não usa mais esta consulta.
app.post('/api/auth/check-email', (_request, response) => response.status(410).json({
  message: 'Entre pela página de login da loja.',
}))

app.post('/api/auth/link', authLinkLimiter, async (request, response, next) => {
  if (request.authError) return response.status(401).json({ message: 'Sua sessão expirou. Entre novamente.' })
  if (!request.authUser) return response.status(401).json({ message: 'Confirme seu e-mail antes de continuar.' })

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existingStaff = await client.query(
      `SELECT id, name, email, role, televendas_code, supabase_user_id
       FROM staff_users
       WHERE LOWER(email) = LOWER($1) AND active = TRUE
       LIMIT 1 FOR UPDATE`,
      [request.authUser.email],
    )
    if (existingStaff.rows.length) {
      const staff = existingStaff.rows[0]
      if (staff.supabase_user_id === request.authUser.id) {
        await client.query('COMMIT')
        return response.json({ accountType: 'staff', user: staffJson(staff) })
      }
      if (staff.supabase_user_id && staff.supabase_user_id !== request.authUser.id) {
        await client.query('ROLLBACK')
        return response.status(409).json({ message: 'Este usuário interno já está vinculado a outra conta.' })
      }
      await client.query('ROLLBACK')
      return response.status(409).json({
        message: 'Este e-mail é reservado para uma conta de gestão. O acesso deve ser ativado pelo administrador.',
        code: 'STAFF_EMAIL_RESERVED',
      })
    }

    const parsedProfile = customerProfileSchema.safeParse(request.body?.profile)
    let profile = parsedProfile.success ? parsedProfile.data : null
    if (request.body?.profile && !parsedProfile.success) {
      await client.query('ROLLBACK')
      return response.status(400).json({ message: parsedProfile.error.issues[0].message, issues: parsedProfile.error.issues })
    }
    if (profile && profile.email.toLowerCase() !== request.authUser.email) {
      await client.query('ROLLBACK')
      return response.status(400).json({ message: 'O e-mail confirmado precisa ser o mesmo informado no cadastro.' })
    }
    if (profile) {
      const postalAddress = await fetchPostalAddress(profile.postalCode)
      if (!postalAddress.serviceable) {
        await client.query('ROLLBACK')
        return response.status(422).json({
          code: 'OUTSIDE_SERVICE_AREA',
          message: 'No momento estamos atendendo exclusivamente o estado do Ceará. Agradecemos sua compreensão!',
        })
      }
      profile = {
        ...profile,
        postalCode: postalAddress.postalCode,
        addressLine: postalAddress.addressLine || profile.addressLine,
        neighborhood: postalAddress.neighborhood || profile.neighborhood,
        city: postalAddress.city,
        state: postalAddress.state,
      }
    }

    const metadataDocument = digits(request.authUser.userMetadata?.document)
    if (profile && metadataDocument && profile.document !== metadataDocument) {
      await client.query('ROLLBACK')
      return response.status(400).json({ message: 'O CPF ou CNPJ não corresponde ao cadastro iniciado.' })
    }
    const document = profile?.document || ''
    let customerResult = await client.query(
      `SELECT id, external_id, document, person_type, legal_name, trade_name, phone, email,
              postal_code, address_line, address_number, address_complement, neighborhood, city, state,
              sales_channel, registration_status, supabase_user_id
       FROM customers
       WHERE supabase_user_id=$1
          OR LOWER(email)=LOWER($2)
          OR ($3<>'' AND document=$3)
       ORDER BY CASE WHEN supabase_user_id=$1 THEN 0 ELSE 1 END
       LIMIT 1 FOR UPDATE`,
      [request.authUser.id, request.authUser.email, document],
    )

    // Primeiro acesso de cliente do WinThor: o cadastro é criado agora, depois que a senha
    // foi definida pelo link enviado ao e-mail oficial. Só vale se o e-mail autenticado for
    // exatamente o e-mail oficial do documento no WinThor.
    if ((!customerResult.rows.length || !customerResult.rows[0].supabase_user_id) && !profile && metadataDocument) {
      const official = await fetchWinthorCustomerByDocument(metadataDocument)
      if (official?.email && official.email.toLowerCase() === request.authUser.email) {
        const conflicting = await client.query(
          `SELECT id FROM customers
           WHERE active=TRUE AND document<>$3
             AND (external_id=$1 OR LOWER(email)=LOWER($2) OR supabase_user_id=$4)
           LIMIT 1`,
          [official.code, official.email, official.document, request.authUser.id],
        )
        if (conflicting.rows.length) {
          await client.query('ROLLBACK')
          return response.status(409).json({ message: 'Este CPF/CNPJ já está ligado a outra conta de acesso. Fale com a equipe Ômega.' })
        }
        const created = await client.query(
          `INSERT INTO customers (
             external_id, document, person_type, legal_name, trade_name, phone, email, supabase_user_id,
             postal_code, address_line, address_number, address_complement, neighborhood, city, state,
             sales_channel, registration_status, approved_at, active, source
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'approved',CURRENT_TIMESTAMP,TRUE,'erp')
           ON CONFLICT (document) DO UPDATE SET
             external_id=EXCLUDED.external_id, person_type=EXCLUDED.person_type,
             legal_name=EXCLUDED.legal_name, trade_name=EXCLUDED.trade_name, phone=EXCLUDED.phone,
             email=EXCLUDED.email, supabase_user_id=EXCLUDED.supabase_user_id, password_hash=NULL,
             postal_code=EXCLUDED.postal_code, address_line=EXCLUDED.address_line,
             address_number=EXCLUDED.address_number, address_complement=EXCLUDED.address_complement,
             neighborhood=EXCLUDED.neighborhood, city=EXCLUDED.city, state=EXCLUDED.state,
             sales_channel=EXCLUDED.sales_channel, registration_status='approved',
             approved_at=COALESCE(customers.approved_at,CURRENT_TIMESTAMP), active=TRUE, source='erp',
             updated_at=CURRENT_TIMESTAMP
           WHERE customers.supabase_user_id IS NULL OR customers.supabase_user_id=EXCLUDED.supabase_user_id
           RETURNING id, external_id, document, person_type, legal_name, trade_name, phone, email,
                     postal_code, address_line, address_number, address_complement, neighborhood,
                     city, state, sales_channel, registration_status`,
          [
            official.code, official.document, official.personType, official.name, official.tradeName,
            official.phone, official.email, request.authUser.id, official.postalCode, official.addressLine,
            official.addressNumber, official.addressComplement, official.neighborhood, official.city,
            official.state, official.salesChannel,
          ],
        )
        if (!created.rows.length) {
          await client.query('ROLLBACK')
          return response.status(409).json({ message: 'Este cliente já está vinculado a outra conta.' })
        }
        await client.query('COMMIT')
        return response.json({ accountType: 'customer', customer: customerJson(created.rows[0]) })
      }
    }

    if ((!customerResult.rows.length || !customerResult.rows[0].supabase_user_id) && !profile) {
      await client.query('ROLLBACK')
      return response.status(409).json({
        message: 'Informe seu CPF ou CNPJ para continuar.',
        code: 'PROFILE_REQUIRED',
      })
    }

    if (profile) {
      const emailOwner = await client.query(
        'SELECT id FROM customers WHERE LOWER(email)=LOWER($1) AND document<>$2 LIMIT 1',
        [profile.email, profile.document],
      )
      if (emailOwner.rows.length) {
        await client.query('ROLLBACK')
        return response.status(409).json({ message: 'Este e-mail já está vinculado a outro cliente.' })
      }

      if (customerResult.rows.length) {
        const existing = customerResult.rows[0]
        if (existing.supabase_user_id && existing.supabase_user_id !== request.authUser.id) {
          await client.query('ROLLBACK')
          return response.status(409).json({ message: 'Este cliente já está vinculado a outra conta.' })
        }
        customerResult = await client.query(
          `UPDATE customers SET
             legal_name=$2, trade_name=$3, phone=$4, email=$5, supabase_user_id=$6,
             password_hash=NULL, postal_code=$7, address_line=$8, address_number=$9,
             address_complement=$10, neighborhood=$11, city=$12, state=$13,
             registration_status=CASE WHEN supabase_user_id IS NULL THEN 'pending' ELSE registration_status END,
             approved_at=CASE WHEN supabase_user_id IS NULL THEN NULL ELSE approved_at END,
             approved_by_staff_user_id=CASE WHEN supabase_user_id IS NULL THEN NULL ELSE approved_by_staff_user_id END,
             updated_at=CURRENT_TIMESTAMP
           WHERE id=$1
           RETURNING id, external_id, document, person_type, legal_name, trade_name, phone, email,
                     postal_code, address_line, address_number, address_complement, neighborhood,
                     city, state, sales_channel, registration_status`,
          [
            existing.id, profile.legalName, profile.tradeName, profile.phone, profile.email,
            request.authUser.id, profile.postalCode, profile.addressLine, profile.addressNumber,
            profile.addressComplement, profile.neighborhood, profile.city, profile.state,
          ],
        )
      } else {
        customerResult = await client.query(
          `INSERT INTO customers (
             document, person_type, legal_name, trade_name, phone, email, supabase_user_id,
             postal_code, address_line, address_number, address_complement, neighborhood, city, state,
             registration_status
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'pending')
           RETURNING id, external_id, document, person_type, legal_name, trade_name, phone, email,
                     postal_code, address_line, address_number, address_complement, neighborhood,
                     city, state, sales_channel, registration_status`,
          [
            profile.document, profile.document.length === 11 ? 'CPF' : 'CNPJ', profile.legalName,
            profile.tradeName, profile.phone, profile.email, request.authUser.id, profile.postalCode,
            profile.addressLine, profile.addressNumber, profile.addressComplement, profile.neighborhood,
            profile.city, profile.state,
          ],
        )
      }
    } else {
      const existing = customerResult.rows[0]
      if (existing.supabase_user_id && existing.supabase_user_id !== request.authUser.id) {
        await client.query('ROLLBACK')
        return response.status(409).json({ message: 'Este cliente já está vinculado a outra conta.' })
      }
      customerResult = await client.query(
        `UPDATE customers SET supabase_user_id=$1, password_hash=NULL, updated_at=CURRENT_TIMESTAMP
         WHERE id=$2
         RETURNING id, external_id, document, person_type, legal_name, trade_name, phone, email,
                   postal_code, address_line, address_number, address_complement, neighborhood,
                   city, state, sales_channel, registration_status`,
        [request.authUser.id, existing.id],
      )
    }

    await client.query('COMMIT')
    return response.json({ accountType: 'customer', customer: customerJson(customerResult.rows[0]) })
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    if (error?.code === '23505') return response.status(409).json({ message: 'Este acesso já está vinculado a outro cadastro.' })
    if (error instanceof RequestError || error instanceof OmegaApiError) return response.status(error.status).json({ message: error.message })
    return next(error)
  } finally {
    client.release()
  }
})

app.post('/api/auth/login', loginLimiters, async (request, response, next) => {
  try {
    if (supabaseAuthConfigured()) {
      return response.status(410).json({ message: 'Entre pela página de login da loja.' })
    }
    const parsed = loginSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const result = await pool.query(
      `SELECT id, external_id, document, person_type, legal_name, trade_name, phone, email,
              postal_code, address_line, address_number, address_complement, neighborhood, city, state,
              sales_channel, registration_status, password_hash
       FROM customers
       WHERE LOWER(email) = LOWER($1) AND active = TRUE
       LIMIT 1`,
      [parsed.data.email],
    )
    const customer = result.rows[0]
    if (!customer || !verifyPassword(parsed.data.password, customer.password_hash)) {
      logFailedLogin('de cliente', parsed.data.email, request)
      return response.status(401).json({ message: 'E-mail ou senha incorretos.' })
    }
    const session = createSession()
    await pool.query(
      'INSERT INTO sessions (token_hash, customer_id, expires_at) VALUES ($1,$2,$3)',
      [session.tokenHash, customer.id, session.expiresAt],
    )
    response.setHeader('Set-Cookie', sessionCookie(session.token, session.expiresAt))
    return response.json({ customer: customerJson(customer) })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/auth/logout', async (request, response, next) => {
  try {
    const token = getCookie(request, 'omega_session')
    if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hashSessionToken(token)])
    response.setHeader('Set-Cookie', clearSessionCookie())
    return response.status(204).end()
  } catch (error) {
    return next(error)
  }
})

app.get('/api/auth/me', (request, response) => {
  if (request.authError) return response.status(401).json({ message: 'Sua sessão expirou. Entre novamente.' })
  if (request.staff) return response.json({ accountType: 'staff', user: staffJson(request.staff) })
  if (request.customer) return response.json({ accountType: 'customer', customer: customerJson(request.customer) })
  return response.status(401).json({ message: 'Sessão não autenticada.' })
})

app.patch('/api/customer/profile', async (request, response, next) => {
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para alterar seus dados.' })
  if (request.customer.registration_status === 'approved') {
    return response.status(403).json({ message: 'Para alterar seus dados, fale com a equipe Ômega.' })
  }
  try {
    const parsed = customerUpdateSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const profile = parsed.data
    const result = await pool.query(
      `UPDATE customers SET legal_name=$2, trade_name=$3, phone=$4,
         postal_code=$5, address_line=$6, address_number=$7, address_complement=$8,
         neighborhood=$9, city=$10, state=$11, updated_at=CURRENT_TIMESTAMP
       WHERE id=$1 AND active=TRUE
       RETURNING id, external_id, document, person_type, legal_name, trade_name, phone, email,
                 postal_code, address_line, address_number, address_complement, neighborhood,
                 city, state, sales_channel, registration_status`,
      [
        request.customer.id, profile.legalName, profile.tradeName, profile.phone,
        profile.postalCode, profile.addressLine, profile.addressNumber, profile.addressComplement,
        profile.neighborhood, profile.city, profile.state,
      ],
    )
    if (!result.rows.length) return response.status(404).json({ message: 'Cliente não encontrado.' })
    return response.json({ customer: customerJson(result.rows[0]) })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/staff/auth/login', loginLimiters, async (request, response, next) => {
  try {
    const parsed = loginSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const result = await pool.query(
      `SELECT id, name, email, role, televendas_code, password_hash
       FROM staff_users WHERE LOWER(email) = LOWER($1) AND active = TRUE LIMIT 1`,
      [parsed.data.email],
    )
    const staff = result.rows[0]
    if (!staff || !verifyPassword(parsed.data.password, staff.password_hash)) {
      if (staff) logFailedLogin('da gestão', parsed.data.email, request)
      return response.status(401).json({ message: 'E-mail ou senha incorretos.' })
    }
    const session = createSession(STAFF_SESSION_MAX_HOURS * 60 * 60 * 1000)
    await pool.query(
      `INSERT INTO staff_sessions (token_hash, staff_user_id, expires_at, created_at)
       VALUES ($1,$2,CURRENT_TIMESTAMP + INTERVAL '${STAFF_SESSION_IDLE_HOURS} hours',CURRENT_TIMESTAMP)`,
      [session.tokenHash, staff.id],
    )
    response.setHeader('Set-Cookie', staffSessionCookie(session.token, session.expiresAt))
    return response.json({ user: staffJson(staff) })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/staff/auth/logout', async (request, response, next) => {
  try {
    const token = getCookie(request, 'omega_staff')
    if (token) await pool.query('DELETE FROM staff_sessions WHERE token_hash = $1', [hashSessionToken(token)])
    response.setHeader('Set-Cookie', clearStaffSessionCookie())
    return response.status(204).end()
  } catch (error) {
    return next(error)
  }
})

app.get('/api/staff/auth/me', (request, response) => {
  if (!request.staff) return response.status(401).json({ message: 'Sessão interna não autenticada.' })
  return response.json({ user: { ...staffJson(request.staff), authProvider: request.authUser ? 'supabase' : 'legacy' } })
})

app.put('/api/staff/password', requireStaff, async (request, response, next) => {
  try {
    if (request.authUser) {
      return response.status(400).json({ message: 'Altere a senha desta conta pelo provedor seguro de autenticação.' })
    }
    const parsed = staffPasswordSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const result = await pool.query('SELECT password_hash FROM staff_users WHERE id=$1 AND active=TRUE', [request.staff.id])
    if (!result.rows.length || !verifyPassword(parsed.data.currentPassword, result.rows[0].password_hash)) {
      return response.status(401).json({ message: 'A senha atual está incorreta.' })
    }
    await pool.query(
      'UPDATE staff_users SET password_hash=$2, updated_at=CURRENT_TIMESTAMP WHERE id=$1',
      [request.staff.id, hashPassword(parsed.data.newPassword)],
    )
    // Encerra as outras sessões do usuário: quem tinha uma sessão roubada perde o acesso.
    const currentToken = getCookie(request, 'omega_staff')
    await pool.query(
      'DELETE FROM staff_sessions WHERE staff_user_id=$1 AND token_hash<>$2',
      [request.staff.id, currentToken ? hashSessionToken(currentToken) : ''],
    )
    return response.status(204).end()
  } catch (error) {
    return next(error)
  }
})

app.get('/api/site/institutional', async (_request, response, next) => {
  try {
    const result = await pool.query('SELECT * FROM institutional_page WHERE id=1')
    if (!result.rows.length) return response.status(404).json({ message: 'Conteúdo institucional indisponível.' })
    return response.json({ content: institutionalPageJson(result.rows[0]) })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/site/institutional/image/:slot', async (request, response, next) => {
  try {
    const slots = {
      hero: ['hero_image_data', 'hero_image_mime'],
      history: ['history_image_data', 'history_image_mime'],
    }
    const columns = slots[request.params.slot]
    if (!columns) return response.status(404).end()
    const result = await pool.query(`SELECT ${columns[0]} AS data, ${columns[1]} AS mime FROM institutional_page WHERE id=1`)
    if (!result.rows[0]?.data) return response.status(404).end()
    response.setHeader('Content-Type', result.rows[0].mime || 'image/webp')
    response.setHeader('Cache-Control', 'public, max-age=86400, immutable')
    return response.send(result.rows[0].data)
  } catch (error) {
    return next(error)
  }
})

app.put('/api/staff/site/institutional', requireMarketingAccess, async (request, response, next) => {
  try {
    const parsed = institutionalPageSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const content = parsed.data
    let heroImage = null
    let historyImage = null
    try {
      heroImage = decodeBannerImage(content.heroImageDataUrl)
      historyImage = decodeBannerImage(content.historyImageDataUrl)
    } catch (error) {
      return response.status(400).json({ message: error.message })
    }
    const result = await pool.query(
      `UPDATE institutional_page SET
         hero_title=$1, hero_subtitle=$2, history_title=$3, history_text=$4,
         values_title=$5, values_text=$6,
         hero_image_data=CASE WHEN $9 THEN NULL WHEN $7::bytea IS NOT NULL THEN $7 ELSE hero_image_data END,
         hero_image_mime=CASE WHEN $9 THEN NULL WHEN $7::bytea IS NOT NULL THEN $8 ELSE hero_image_mime END,
         history_image_data=CASE WHEN $12 THEN NULL WHEN $10::bytea IS NOT NULL THEN $10 ELSE history_image_data END,
         history_image_mime=CASE WHEN $12 THEN NULL WHEN $10::bytea IS NOT NULL THEN $11 ELSE history_image_mime END,
         updated_by=$13, updated_at=CURRENT_TIMESTAMP
       WHERE id=1 RETURNING *`,
      [
        content.heroTitle, content.heroSubtitle, content.historyTitle, content.historyText,
        content.valuesTitle, content.valuesText,
        heroImage?.data || null, heroImage?.mime || null, content.removeHeroImage,
        historyImage?.data || null, historyImage?.mime || null, content.removeHistoryImage,
        request.staff.id,
      ],
    )
    return response.json({ content: institutionalPageJson(result.rows[0]) })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/banners', async (request, response, next) => {
  try {
    const placement = request.query.placement === 'catalog' ? 'catalog' : 'hero'
    const staffView = Boolean(request.staff)
    const pricing = staffView ? null : await customerPricing(pool, request.customer)
    const restrictedSupplierIds = pricing?.restrictedSupplierIds || []
    const customerExternalId = Number(request.customer?.external_id) || null
    // pg-mem não implementa referências correlacionadas dentro destes EXISTS.
    // O PostgreSQL do Railway mantém a filtragem completa; no banco temporário
    // local, os banners de demonstração são apenas filtrados por vigência e tipo.
    const destinationAvailability = process.env.DATABASE_URL ? `AND (
           b.destination_type = 'navigation'
           OR (b.destination_type IN ('sections','products','suppliers') AND EXISTS (
             SELECT 1
             FROM products bp
             WHERE bp.active = TRUE
               AND (
                 (b.destination_type = 'sections' AND bp.section_code = ANY(b.destination_values))
                 OR (b.destination_type = 'products' AND bp.external_id = ANY(b.destination_values))
                 OR (b.destination_type = 'suppliers' AND bp.supplier_id = ANY(b.destination_values))
               )
               AND ($2::integer[] = '{}'::integer[] OR NOT (bp.supplier_id = ANY($2::integer[])))
           ))
           OR (b.destination_type = 'campaigns' AND EXISTS (
             SELECT 1
             FROM discount_campaigns bdc
             JOIN discount_campaign_products bdcp ON bdcp.campaign_id=bdc.id
             JOIN products bp ON bp.id=bdcp.product_id AND bp.active=TRUE
             WHERE bdc.external_id=ANY(b.destination_values)
               AND bdc.origin='ecommerce' AND bdc.active=TRUE
               AND bdc.starts_on<=$3::date AND bdc.ends_on>=$3::date
               AND ($2::integer[] = '{}'::integer[] OR NOT (bp.supplier_id = ANY($2::integer[])))
               AND ($6::boolean OR bdc.allowed_customer_ids='{}'::integer[] OR $4::integer=ANY(bdc.allowed_customer_ids))
               AND ($6::boolean OR bdc.allowed_cities='{}'::text[] OR $5::text=ANY(bdc.allowed_cities))
               AND ($6::boolean OR NOT bdc.exclude_network_customers OR NOT $7::boolean)
           ))
         )` : ''
    const result = await pool.query(
      `SELECT b.id, b.title, b.alt_text, b.image_path, b.image_data IS NOT NULL AS uploaded,
              b.mobile_image_path, b.mobile_image_data IS NOT NULL AS mobile_uploaded,
              b.target_url, b.section_code, b.destination_type, b.destination_values, b.navigation_path,
              b.position, b.active, b.placement,
              b.starts_at, b.ends_at, b.updated_at,
              tx.section_name, tx.department_code, tx.department_name
       FROM banners b
       LEFT JOIN (
         SELECT section_code, MIN(section) AS section_name,
                MIN(department_code) AS department_code, MIN(department) AS department_name
         FROM products
         WHERE active=TRUE AND section_code IS NOT NULL
         GROUP BY section_code
       ) tx ON tx.section_code=b.section_code
       WHERE b.active = TRUE AND b.placement = $1
         AND (b.starts_at IS NULL OR b.starts_at <= CURRENT_TIMESTAMP)
         AND (b.ends_at IS NULL OR b.ends_at > CURRENT_TIMESTAMP)
         ${destinationAvailability}
       ORDER BY b.position, b.id`,
      process.env.DATABASE_URL
        ? [placement, postgresIntegerArray(restrictedSupplierIds), currentBrasiliaDate(), customerExternalId, normalizedCity(request.customer?.city), staffView, Boolean(pricing?.isNetworkCustomer)]
        : [placement],
    )
    return response.json({ banners: result.rows.map((banner) => ({
      id: Number(banner.id),
      title: banner.title,
      altText: banner.alt_text,
      imageUrl: banner.uploaded ? `/api/banners/${banner.id}/image?v=${new Date(banner.updated_at).getTime()}` : banner.image_path,
      mobileImageUrl: banner.mobile_uploaded
        ? `/api/banners/${banner.id}/mobile-image?v=${new Date(banner.updated_at).getTime()}`
        : (banner.mobile_image_path || (banner.uploaded ? `/api/banners/${banner.id}/image?v=${new Date(banner.updated_at).getTime()}` : banner.image_path)),
      targetUrl: banner.target_url,
      sectionCode: banner.section_code === null ? null : Number(banner.section_code),
      destinationType: banner.destination_type,
      destinationValues: Array.isArray(banner.destination_values) ? banner.destination_values.map(Number) : [],
      navigationPath: banner.navigation_path,
      sectionName: banner.section_name || '',
      departmentCode: banner.department_code === null ? null : Number(banner.department_code),
      departmentName: banner.department_name || '',
      position: Number(banner.position),
      active: banner.active,
      placement: banner.placement,
      startsAt: banner.starts_at,
      endsAt: banner.ends_at,
    })) })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/banners/:id/image', async (request, response, next) => {
  try {
    const result = await pool.query(
      'SELECT image_data, image_mime FROM banners WHERE id = $1 LIMIT 1',
      [request.params.id],
    )
    if (!result.rows[0]?.image_data) return response.status(404).end()
    response.setHeader('Cache-Control', 'public, max-age=3600')
    return response.type(result.rows[0].image_mime || 'image/jpeg').send(result.rows[0].image_data)
  } catch (error) {
    return next(error)
  }
})

app.get('/api/banners/:id/mobile-image', async (request, response, next) => {
  try {
    const result = await pool.query(
      `SELECT COALESCE(mobile_image_data,image_data) AS image_data,
              COALESCE(mobile_image_mime,image_mime) AS image_mime
       FROM banners WHERE id=$1 LIMIT 1`,
      [request.params.id],
    )
    if (!result.rows[0]?.image_data) return response.status(404).end()
    response.setHeader('Cache-Control', 'public, max-age=3600')
    return response.type(result.rows[0].image_mime || 'image/jpeg').send(result.rows[0].image_data)
  } catch (error) {
    return next(error)
  }
})

app.get('/api/health', async (_request, response, next) => {
  try {
    const result = await pool.query('SELECT COUNT(*)::int AS products FROM products WHERE active = TRUE')
    response.json({ status: 'ok', database: process.env.DATABASE_URL ? 'postgres' : 'memory', products: Number(result.rows[0].products) })
  } catch (error) {
    next(error)
  }
})

app.get('/api/products/:id/image', async (request, response, next) => {
  try {
    const result = await pool.query(
      `SELECT image_data, image_mime FROM products
       WHERE id=$1 AND active=TRUE AND image_hidden=FALSE LIMIT 1`,
      [request.params.id],
    )
    if (!result.rows[0]?.image_data) return response.status(404).end()
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    return response.type(result.rows[0].image_mime || 'image/webp').send(result.rows[0].image_data)
  } catch (error) {
    return next(error)
  }
})

app.post('/api/integrations/products/sync', async (request, response, next) => {
  if (!process.env.PRODUCT_SYNC_TOKEN) {
    return response.status(503).json({ message: 'Integração de produtos ainda não configurada.' })
  }
  if (!validIntegrationToken(request)) {
    return response.status(401).json({ message: 'Credencial de integração inválida.' })
  }
  const parsed = productSyncSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })

  const fullSync = parsed.data.mode === 'full'
  const uniqueProducts = [...new Map(parsed.data.products.map((product) => [product.externalId, product])).values()]
  const minimumProducts = Math.max(1, Number(process.env.PRODUCT_SYNC_MIN_COUNT) || 100)
  if (fullSync && uniqueProducts.length < minimumProducts) {
    return response.status(409).json({
      message: `Sincronização cancelada: foram recebidos ${uniqueProducts.length} produtos, abaixo do mínimo de segurança (${minimumProducts}).`,
    })
  }
  const currentCountResult = await pool.query("SELECT COUNT(*)::int AS count FROM products WHERE company='Filial' AND active=TRUE")
  const currentActiveCount = Number(currentCountResult.rows[0].count)
  if (fullSync && currentActiveCount >= minimumProducts && uniqueProducts.length < Math.floor(currentActiveCount * 0.5)) {
    return response.status(409).json({
      message: `Sincronização cancelada: a carga reduziria o catálogo de ${currentActiveCount} para ${uniqueProducts.length} produtos ativos.`,
    })
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (process.env.DATABASE_URL) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('omega_ecommerce_product_sync'))")
    }
    await client.query('DROP TABLE IF EXISTS ecommerce_product_stage')
    await client.query(
      `CREATE TABLE ecommerce_product_stage (
        company VARCHAR(40), external_id INTEGER, supplier_id INTEGER, brand TEXT, name TEXT,
        package TEXT, master_package TEXT, units_per_box INTEGER, sales_multiple INTEGER, sales_multiple_branch_1 INTEGER, sales_multiple_branch_3 INTEGER, min_boxes INTEGER,
        unit_price NUMERIC(14,2), list_unit_price NUMERIC(14,2),
        retail_unit_price NUMERIC(14,2), network_unit_price NUMERIC(14,2),
        department_code INTEGER, department TEXT, section_code INTEGER, section TEXT,
        ean TEXT, manufacturer_code TEXT, ncm_code TEXT,
        active BOOLEAN, price_date DATE, orders_last_30_days INTEGER
      )`,
    )

    const rows = uniqueProducts.map((product) => [
      'Filial', product.externalId, product.supplierId, product.brand, product.name,
      product.package, product.masterPackage, product.unitsPerBox, product.salesMultiple, product.salesMultipleBranch1, product.salesMultipleBranch3, product.minBoxes,
      product.retailUnitPrice, product.retailUnitPrice, product.retailUnitPrice,
      product.networkUnitPrice || product.retailUnitPrice, product.departmentCode, product.department,
      product.sectionCode, product.section, product.ean, product.manufacturerCode, product.ncm, true, product.priceDate || null,
      product.ordersLast30Days,
    ])
    const batchSize = 250
    for (let offset = 0; offset < rows.length; offset += batchSize) {
      const batch = rows.slice(offset, offset + batchSize)
      const params = []
      const values = batch.map((row) => {
        const placeholders = row.map((value) => {
          params.push(value)
          return `$${params.length}`
        })
        return `(${placeholders.join(',')})`
      })
      await client.query(`INSERT INTO ecommerce_product_stage VALUES ${values.join(',')}`, params)
    }

    const insertedResult = await client.query(
      `SELECT COUNT(*)::int AS count FROM ecommerce_product_stage s
       LEFT JOIN products p ON p.company=s.company AND p.external_id=s.external_id
       WHERE p.id IS NULL`,
    )
    const updatedResult = await client.query(
      `SELECT COUNT(*)::int AS count FROM ecommerce_product_stage s
       JOIN products p ON p.company=s.company AND p.external_id=s.external_id
       WHERE COALESCE(p.supplier_id,-1)<>COALESCE(s.supplier_id,-1)
          OR COALESCE(p.brand,'')<>COALESCE(s.brand,'') OR COALESCE(p.name,'')<>COALESCE(s.name,'')
          OR COALESCE(p.package,'')<>COALESCE(s.package,'') OR COALESCE(p.master_package,'')<>COALESCE(s.master_package,'')
          OR p.units_per_box<>s.units_per_box OR p.sales_multiple<>s.sales_multiple OR p.min_boxes<>s.min_boxes
          OR (s.sales_multiple_branch_1 IS NOT NULL AND p.sales_multiple_branch_1 IS DISTINCT FROM s.sales_multiple_branch_1)
          OR (s.sales_multiple_branch_3 IS NOT NULL AND p.sales_multiple_branch_3 IS DISTINCT FROM s.sales_multiple_branch_3)
          OR p.unit_price<>s.unit_price OR COALESCE(p.list_unit_price,-1)<>COALESCE(s.list_unit_price,-1)
          OR COALESCE(p.retail_unit_price,-1)<>COALESCE(s.retail_unit_price,-1)
          OR COALESCE(p.network_unit_price,-1)<>COALESCE(s.network_unit_price,-1)
          OR COALESCE(p.department_code,-1)<>COALESCE(s.department_code,-1)
          OR COALESCE(p.department,'')<>COALESCE(s.department,'')
          OR COALESCE(p.section_code,-1)<>COALESCE(s.section_code,-1)
          OR COALESCE(p.section,'')<>COALESCE(s.section,'')
          OR COALESCE(p.ean,'')<>COALESCE(s.ean,'')
          OR COALESCE(p.manufacturer_code,'')<>COALESCE(s.manufacturer_code,'')
          OR COALESCE(p.ncm_code,'')<>COALESCE(s.ncm_code,'') OR p.active<>s.active
          OR COALESCE(p.price_date,DATE '1900-01-01')<>COALESCE(s.price_date,DATE '1900-01-01')`,
    )
    const deactivatedResult = fullSync ? await client.query(
      `SELECT COUNT(*)::int AS count FROM products p
       WHERE p.company='Filial' AND p.active=TRUE
         AND p.external_id NOT IN (SELECT s.external_id FROM ecommerce_product_stage s WHERE s.company='Filial')`,
    ) : { rows: [{ count: 0 }] }

    await client.query(
      `INSERT INTO products (
         company,external_id,supplier_id,brand,name,package,master_package,units_per_box,
         sales_multiple,sales_multiple_branch_1,sales_multiple_branch_3,min_boxes,unit_price,list_unit_price,retail_unit_price,network_unit_price,
         department_code,department,section_code,section,ean,manufacturer_code,ncm_code,active,price_date,source_category,category
       )
       SELECT company,external_id,supplier_id,brand,name,package,master_package,units_per_box,
              sales_multiple,sales_multiple_branch_1,sales_multiple_branch_3,min_boxes,unit_price,list_unit_price,retail_unit_price,network_unit_price,
              department_code,department,section_code,section,ean,manufacturer_code,ncm_code,active,price_date,'','Sem categoria'
       FROM ecommerce_product_stage
       ON CONFLICT (company,external_id) DO UPDATE SET
         supplier_id=EXCLUDED.supplier_id, brand=EXCLUDED.brand, name=EXCLUDED.name,
         package=EXCLUDED.package, master_package=EXCLUDED.master_package,
         units_per_box=EXCLUDED.units_per_box, sales_multiple=EXCLUDED.sales_multiple,
         sales_multiple_branch_1=COALESCE(EXCLUDED.sales_multiple_branch_1,products.sales_multiple_branch_1),
         sales_multiple_branch_3=COALESCE(EXCLUDED.sales_multiple_branch_3,products.sales_multiple_branch_3), min_boxes=EXCLUDED.min_boxes,
         unit_price=EXCLUDED.unit_price, list_unit_price=EXCLUDED.list_unit_price,
         retail_unit_price=EXCLUDED.retail_unit_price, network_unit_price=EXCLUDED.network_unit_price,
         department_code=EXCLUDED.department_code, department=EXCLUDED.department,
         section_code=EXCLUDED.section_code, section=EXCLUDED.section, ean=EXCLUDED.ean,
         manufacturer_code=EXCLUDED.manufacturer_code, ncm_code=EXCLUDED.ncm_code,
         active=TRUE, price_date=EXCLUDED.price_date, updated_at=CURRENT_TIMESTAMP
       WHERE COALESCE(products.supplier_id,-1)<>COALESCE(EXCLUDED.supplier_id,-1)
          OR COALESCE(products.brand,'')<>COALESCE(EXCLUDED.brand,'') OR COALESCE(products.name,'')<>COALESCE(EXCLUDED.name,'')
          OR COALESCE(products.package,'')<>COALESCE(EXCLUDED.package,'') OR COALESCE(products.master_package,'')<>COALESCE(EXCLUDED.master_package,'')
          OR products.units_per_box<>EXCLUDED.units_per_box OR products.sales_multiple<>EXCLUDED.sales_multiple OR products.min_boxes<>EXCLUDED.min_boxes
          OR (EXCLUDED.sales_multiple_branch_1 IS NOT NULL AND products.sales_multiple_branch_1 IS DISTINCT FROM EXCLUDED.sales_multiple_branch_1)
          OR (EXCLUDED.sales_multiple_branch_3 IS NOT NULL AND products.sales_multiple_branch_3 IS DISTINCT FROM EXCLUDED.sales_multiple_branch_3)
          OR products.unit_price<>EXCLUDED.unit_price OR COALESCE(products.list_unit_price,-1)<>COALESCE(EXCLUDED.list_unit_price,-1)
          OR COALESCE(products.retail_unit_price,-1)<>COALESCE(EXCLUDED.retail_unit_price,-1)
          OR COALESCE(products.network_unit_price,-1)<>COALESCE(EXCLUDED.network_unit_price,-1)
          OR COALESCE(products.department_code,-1)<>COALESCE(EXCLUDED.department_code,-1)
          OR COALESCE(products.department,'')<>COALESCE(EXCLUDED.department,'')
          OR COALESCE(products.section_code,-1)<>COALESCE(EXCLUDED.section_code,-1)
          OR COALESCE(products.section,'')<>COALESCE(EXCLUDED.section,'')
          OR COALESCE(products.ean,'')<>COALESCE(EXCLUDED.ean,'')
          OR COALESCE(products.manufacturer_code,'')<>COALESCE(EXCLUDED.manufacturer_code,'')
          OR COALESCE(products.ncm_code,'')<>COALESCE(EXCLUDED.ncm_code,'') OR products.active<>EXCLUDED.active
          OR COALESCE(products.price_date,DATE '1900-01-01')<>COALESCE(EXCLUDED.price_date,DATE '1900-01-01')`,
    )
    // Pedidos dos últimos 30 dias: ordenação do catálogo. Atualizado à parte para não
    // contar como alteração cadastral do produto.
    if (fullSync) await client.query(
      `UPDATE products p SET orders_last_30_days=s.orders_last_30_days
       FROM ecommerce_product_stage s
       WHERE p.company=s.company AND p.external_id=s.external_id
         AND p.orders_last_30_days IS DISTINCT FROM s.orders_last_30_days`,
    )
    if (fullSync) await client.query(
      `UPDATE products SET active=FALSE, updated_at=CURRENT_TIMESTAMP
       WHERE company='Filial' AND active=TRUE
         AND external_id NOT IN (SELECT s.external_id FROM ecommerce_product_stage s WHERE s.company='Filial')`,
    )

    const stats = {
      sourceCount: uniqueProducts.length,
      insertedCount: Number(insertedResult.rows[0].count),
      updatedCount: Number(updatedResult.rows[0].count),
      deactivatedCount: Number(deactivatedResult.rows[0].count),
    }
    if (fullSync) await client.query(
      `INSERT INTO product_sync_runs
       (finished_at,source_count,inserted_count,updated_count,deactivated_count,status,details)
       VALUES (CURRENT_TIMESTAMP,$1,$2,$3,$4,'success','Sistema comercial via API HTTPS')`,
      [stats.sourceCount, stats.insertedCount, stats.updatedCount, stats.deactivatedCount],
    )
    if (fullSync || Number(insertedResult.rows[0].count) || Number(updatedResult.rows[0].count)) {
      await refreshManagedCampaignProducts(client)
    }
    await client.query('DROP TABLE ecommerce_product_stage')
    await client.query('COMMIT')
    return response.json({ synchronized: true, ...stats })
  } catch (error) {
    await client.query('ROLLBACK')
    return next(error)
  } finally {
    client.release()
  }
})

// Compatibilidade temporária com uma DAG antiga: não grava nem reativa campanhas.
app.post('/api/integrations/campaigns/sync', (request, response) => {
  if (!validIntegrationToken(request)) return response.status(401).json({ message: 'Credencial de integração inválida.' })
  return response.json({ synchronized: false, disabled: true, campaignCount: 0, productCount: 0, customerRestrictionCount: 0, skippedProducts: 0, deactivatedCount: 0 })
})

app.get('/api/integrations/customers', async (request, response) => {
  if (!validIntegrationToken(request)) return response.status(401).json({ message: 'Credencial de integração inválida.' })
  const result = await pool.query(
    `SELECT DISTINCT external_id FROM customers
     WHERE active=TRUE AND registration_status='approved' AND external_id IS NOT NULL
     ORDER BY external_id`,
  )
  return response.json({ externalIds: result.rows.map((row) => Number(row.external_id)) })
})

// Clientes aprovados nas últimas 24h ainda sem condições comerciais: o job de estoque
// (a cada minuto) usa esta lista para liberar os preços logo após o primeiro acesso.
app.get('/api/integrations/customers/pending', async (request, response) => {
  if (!validIntegrationToken(request)) return response.status(401).json({ message: 'Credencial de integração inválida.' })
  const result = await pool.query(
    `SELECT DISTINCT c.external_id FROM customers c
     LEFT JOIN customer_commercial_conditions cc ON cc.customer_id=c.id
     WHERE c.active=TRUE AND c.registration_status='approved' AND c.external_id IS NOT NULL
       AND cc.customer_id IS NULL AND c.created_at > CURRENT_TIMESTAMP - INTERVAL '1 day'
     ORDER BY c.external_id`,
  )
  return response.json({ externalIds: result.rows.map((row) => Number(row.external_id)) })
})

app.post('/api/integrations/customers/conditions', async (request, response, next) => {
  if (!validIntegrationToken(request)) return response.status(401).json({ message: 'Credencial de integração inválida.' })
  const parsed = customerConditionsSyncSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
  const client = await pool.connect()
  const authEmailChanges = []
  try {
    await client.query('BEGIN')
    if (process.env.DATABASE_URL) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('omega_ecommerce_customer_conditions_sync'))")
    }
    let updatedCount = 0
    for (const condition of parsed.data.customers) {
      const newerSnapshot = await client.query(
        `SELECT 1 FROM customers c JOIN customer_commercial_conditions cc ON cc.customer_id=c.id
         WHERE c.external_id=$1 AND cc.source_updated_at > $2::timestamptz LIMIT 1`,
        [condition.externalId, condition.sourceUpdatedAt],
      )
      if (newerSnapshot.rows.length) continue
      const currentCustomer = await client.query(
        'SELECT id, document, email, supabase_user_id FROM customers WHERE external_id=$1 AND active=TRUE LIMIT 1',
        [condition.externalId],
      )
      if (!currentCustomer.rows.length) continue
      if (digits(currentCustomer.rows[0].document) !== condition.document) {
        throw new RequestError(`O CPF/CNPJ do cliente ${condition.externalId} diverge do cadastro vinculado.`, 409)
      }
      const currentProfile = currentCustomer.rows[0]
      if (condition.email && currentProfile.supabase_user_id
        && currentProfile.email.toLowerCase() !== condition.email) {
        const [staffOwner, customerOwner, authOwner] = await Promise.all([
          client.query('SELECT id FROM staff_users WHERE LOWER(email)=LOWER($1) AND active=TRUE LIMIT 1', [condition.email]),
          client.query('SELECT id FROM customers WHERE LOWER(email)=LOWER($1) AND id<>$2 AND active=TRUE LIMIT 1', [condition.email, currentProfile.id]),
          findSupabaseUserByEmail(condition.email),
        ])
        if (staffOwner.rows.length || customerOwner.rows.length
          || (authOwner && authOwner.id !== currentProfile.supabase_user_id)) {
          throw new RequestError(`O e-mail oficial do cliente ${condition.externalId} já está vinculado a outra conta.`, 409)
        }
        await updateSupabaseUser(currentProfile.supabase_user_id, {
          email: condition.email,
          metadata: { account_type: 'customer', document: condition.document, external_id: condition.externalId },
        })
        authEmailChanges.push({ id: currentProfile.supabase_user_id, email: currentProfile.email })
      }
      await client.query(
        `UPDATE customers SET person_type=$2, legal_name=$3, trade_name=$4, phone=$5,
           email=CASE WHEN $6<>'' THEN $6 ELSE email END,
           postal_code=$7, address_line=$8, address_number=$9, address_complement=$10,
           neighborhood=$11, city=$12, state=$13, sales_channel=$14, source='erp',
           updated_at=CURRENT_TIMESTAMP
         WHERE id=$1`,
        [currentCustomer.rows[0].id, condition.personType, condition.legalName, condition.tradeName,
          condition.phone, condition.email, condition.postalCode, condition.addressLine,
          condition.addressNumber, condition.addressComplement, condition.neighborhood,
          condition.city, condition.state, condition.salesChannel],
      )
      const result = await client.query(
        `INSERT INTO customer_commercial_conditions
          (customer_id, credit_limit, open_titles_amount, open_orders_amount, price_region, stock_branch,
           invoice_branch, is_blocked, is_contribution_exempt, allow_sales_multiple,
           restricted_supplier_ids, payment_plans, source_updated_at)
         SELECT id,$2::numeric,$5::numeric,$6::numeric,$7::int,$9::int,
                $12::int,$10::boolean,$13::boolean,$11::boolean,
                $8::integer[],$3::jsonb,$4::timestamptz
         FROM customers WHERE external_id=$1 AND active=TRUE
         ON CONFLICT (customer_id) DO UPDATE SET credit_limit=EXCLUDED.credit_limit,
           open_titles_amount=EXCLUDED.open_titles_amount, open_orders_amount=EXCLUDED.open_orders_amount,
           price_region=COALESCE(EXCLUDED.price_region, customer_commercial_conditions.price_region),
           stock_branch=COALESCE(EXCLUDED.stock_branch, customer_commercial_conditions.stock_branch),
           invoice_branch=EXCLUDED.invoice_branch,
           is_blocked=EXCLUDED.is_blocked,
           is_contribution_exempt=EXCLUDED.is_contribution_exempt,
           allow_sales_multiple=EXCLUDED.allow_sales_multiple,
           restricted_supplier_ids=EXCLUDED.restricted_supplier_ids,
           payment_plans=EXCLUDED.payment_plans, source_updated_at=EXCLUDED.source_updated_at,
           updated_at=CURRENT_TIMESTAMP
         RETURNING customer_id`,
        [condition.externalId, condition.creditLimit, JSON.stringify(condition.paymentPlans), condition.sourceUpdatedAt || null,
          condition.openTitlesAmount, condition.openOrdersAmount, condition.priceRegion ?? null,
          postgresIntegerArray(condition.restrictedSupplierIds), condition.stockBranch ?? null, condition.isBlocked,
          condition.allowSalesMultiple, condition.invoiceBranch ?? null, condition.isContributionExempt],
      )
      updatedCount += result.rowCount
    }
    await client.query('COMMIT')
    return response.json({ updatedCount })
  } catch (error) {
    await client.query('ROLLBACK')
    for (const change of authEmailChanges.reverse()) {
      await updateSupabaseUser(change.id, { email: change.email }).catch(() => undefined)
    }
    return next(error)
  } finally {
    client.release()
  }
})

app.post('/api/integrations/prices/sync', async (request, response, next) => {
  if (!validIntegrationToken(request)) return response.status(401).json({ message: 'Credencial de integração inválida.' })
  const parsed = regionPricesSyncSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
  const fullSync = parsed.data.mode === 'full'
  const regions = [...new Set(parsed.data.regions)]
  const regionSet = new Set(regions)
  const rowMap = new Map()
  for (const row of parsed.data.prices) {
    if (regionSet.has(row[0])) rowMap.set(`${row[0]}:${row[1]}`, row)
  }
  const rows = [...rowMap.values()]
  const minimum = Math.max(1, Number(process.env.PRODUCT_SYNC_MIN_COUNT) || 100)
  if (fullSync && rows.length < minimum) {
    return response.status(409).json({ message: `Sincronização de preços cancelada: ${rows.length} preços recebidos, abaixo do mínimo de segurança (${minimum}).` })
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (process.env.DATABASE_URL) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('omega_ecommerce_price_sync'))")
    }
    await client.query('DROP TABLE IF EXISTS ecommerce_price_stage')
    await client.query(
      `CREATE TABLE ecommerce_price_stage (
        region INTEGER, external_id INTEGER,
        price_1 NUMERIC(14,6), price_2 NUMERIC(14,6), price_3 NUMERIC(14,6), price_4 NUMERIC(14,6),
        price_5 NUMERIC(14,6), price_6 NUMERIC(14,6), price_7 NUMERIC(14,6)
      )`,
    )
    for (let offset = 0; offset < rows.length; offset += 500) {
      const batch = rows.slice(offset, offset + 500)
      const params = []
      const values = batch.map((row) => `(${row.map((value) => { params.push(value); return `$${params.length}` }).join(',')})`)
      await client.query(`INSERT INTO ecommerce_price_stage VALUES ${values.join(',')}`, params)
    }
    const columns = PRICE_TABLES.map((table) => `price_${table}`)
    // Grava somente preços novos ou alterados.
    const changed = await client.query(
      `INSERT INTO region_prices (region, product_id, ${columns.join(', ')})
       SELECT s.region, p.id, ${columns.map((column) => `s.${column}`).join(', ')}
       FROM ecommerce_price_stage s
       JOIN products p ON p.company='Filial' AND p.external_id=s.external_id
       ON CONFLICT (region, product_id) DO UPDATE SET
         ${columns.map((column) => `${column}=EXCLUDED.${column}`).join(', ')}, updated_at=CURRENT_TIMESTAMP
       WHERE ${columns.map((column) => `COALESCE(region_prices.${column},-1)<>COALESCE(EXCLUDED.${column},-1)`).join(' OR ')}`,
    )
    // Remove regiões que nenhum cliente usa mais e preços excluídos no WinThor.
    let removedCount = 0
    if (fullSync) {
    const productIds = new Map((await client.query(
      "SELECT id, external_id FROM products WHERE company='Filial'",
    )).rows.map((product) => [Number(product.external_id), Number(product.id)]))
    const incoming = new Set(rows.map((row) => `${row[0]}:${productIds.get(row[1])}`))
    const staleByRegion = new Map()
    for (const current of (await client.query('SELECT region, product_id FROM region_prices')).rows) {
      const region = Number(current.region)
      const productId = Number(current.product_id)
      if (incoming.has(`${region}:${productId}`)) continue
      staleByRegion.set(region, [...(staleByRegion.get(region) || []), productId])
    }
    for (const [region, staleIds] of staleByRegion) {
      for (let offset = 0; offset < staleIds.length; offset += 1000) {
        const removed = await client.query(
          'DELETE FROM region_prices WHERE region=$1 AND product_id = ANY($2::bigint[])',
          [region, staleIds.slice(offset, offset + 1000)],
        )
        removedCount += removed.rowCount
      }
    }
    }
    await client.query('DROP TABLE ecommerce_price_stage')
    await client.query('COMMIT')
    return response.json({ regions: regions.length, sourceCount: rows.length, changedCount: changed.rowCount, removedCount })
  } catch (error) {
    await client.query('ROLLBACK')
    return next(error)
  } finally {
    client.release()
  }
})

app.post('/api/integrations/tax-adjustments/sync', async (request, response, next) => {
  if (!validIntegrationToken(request)) return response.status(401).json({ message: 'Credencial de integração inválida.' })
  const parsed = productTaxAdjustmentsSyncSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })

  const fullSync = parsed.data.mode === 'full'
  const branches = [...new Set(parsed.data.branches)].sort()
  const states = [...new Set(parsed.data.states.map((state) => state.toUpperCase()))].sort()
  const branchSet = new Set(branches)
  const stateSet = new Set(states)
  const rowMap = new Map()
  for (const row of parsed.data.adjustments) {
    if (!branchSet.has(row[1]) || !stateSet.has(row[2])) {
      return response.status(400).json({ message: 'Ajuste tributário fora da filial ou UF declarada na carga.' })
    }
    const key = `${row[0]}:${row[1]}:${row[2]}`
    const previous = rowMap.get(key)
    if (previous && (previous[3] !== row[3] || previous[4] !== row[4])) {
      return response.status(409).json({ message: `Ajustes tributários conflitantes para ${key}.` })
    }
    rowMap.set(key, row)
  }
  const rows = [...rowMap.values()]
  const minimum = Math.max(1, Number(process.env.PRODUCT_SYNC_MIN_COUNT) || 100)
  if (fullSync) {
    for (const branch of branches) {
      const count = rows.filter((row) => row[1] === branch).length
      if (count < minimum) {
        return response.status(409).json({
          message: `Sincronização tributária da filial ${branch} cancelada: ${count} itens, abaixo do mínimo de segurança (${minimum}).`,
        })
      }
    }
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (process.env.DATABASE_URL) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('omega_ecommerce_tax_adjustment_sync'))")
    }
    await client.query(`CREATE TEMP TABLE ecommerce_tax_adjustment_stage (
      external_id INTEGER NOT NULL, branch INTEGER NOT NULL, destination_state CHAR(2) NOT NULL,
      tax_code INTEGER NOT NULL, increase_percent NUMERIC(9,4) NOT NULL
    ) ON COMMIT DROP`)
    for (let offset = 0; offset < rows.length; offset += 500) {
      const batch = rows.slice(offset, offset + 500)
      const params = []
      const values = batch.map((row) => `(${row.map((value) => {
        params.push(value)
        return `$${params.length}`
      }).join(',')})`)
      await client.query(`INSERT INTO ecommerce_tax_adjustment_stage VALUES ${values.join(',')}`, params)
    }

    if (fullSync) {
      const matchedByBranch = new Map((await client.query(
        `SELECT s.branch,COUNT(*)::integer AS count
         FROM ecommerce_tax_adjustment_stage s
         JOIN products p ON p.company='Filial' AND p.external_id=s.external_id
         GROUP BY s.branch`,
      )).rows.map((row) => [Number(row.branch), Number(row.count)]))
      for (const branch of branches) {
        const count = matchedByBranch.get(branch) || 0
        if (count < minimum) {
          throw new RequestError(
            `Sincronização tributária da filial ${branch} cancelada: somente ${count} itens correspondem ao catálogo ativo.`,
            409,
          )
        }
      }
    }

    const changed = rows.length ? await client.query(
      `INSERT INTO product_tax_adjustments
        (product_id, branch, destination_state, tax_code, increase_percent, source_updated_at)
       SELECT p.id,s.branch,s.destination_state,s.tax_code,s.increase_percent,$1::timestamptz
       FROM ecommerce_tax_adjustment_stage s
       JOIN products p ON p.company='Filial' AND p.external_id=s.external_id
       ON CONFLICT (product_id,branch,destination_state) DO UPDATE SET
         tax_code=EXCLUDED.tax_code, increase_percent=EXCLUDED.increase_percent,
         source_updated_at=EXCLUDED.source_updated_at, updated_at=CURRENT_TIMESTAMP
       WHERE product_tax_adjustments.tax_code<>EXCLUDED.tax_code
          OR product_tax_adjustments.increase_percent<>EXCLUDED.increase_percent`,
      [parsed.data.sourceUpdatedAt],
    ) : { rowCount: 0 }

    let removedCount = 0
    if (fullSync) {
      const removed = await client.query(
        `DELETE FROM product_tax_adjustments pta
         WHERE pta.branch=ANY($1::integer[])
           AND TRIM(pta.destination_state)=ANY($2::text[])
           AND NOT EXISTS (
             SELECT 1 FROM ecommerce_tax_adjustment_stage s
             JOIN products p ON p.company='Filial' AND p.external_id=s.external_id
             WHERE p.id=pta.product_id AND s.branch=pta.branch
               AND s.destination_state=TRIM(pta.destination_state)
           )`,
        [branches, states],
      )
      removedCount = removed.rowCount
    }
    await client.query('COMMIT')
    return response.json({ sourceCount: rows.length, changedCount: changed.rowCount, removedCount })
  } catch (error) {
    await client.query('ROLLBACK')
    return next(error)
  } finally {
    client.release()
  }
})

app.post('/api/integrations/stocks/sync', async (request, response, next) => {
  if (!validIntegrationToken(request)) return response.status(401).json({ message: 'Credencial de integração inválida.' })
  const parsed = productStocksSyncSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })

  const uniqueRows = [...new Map(parsed.data.stocks.map((row) => [`${row[1]}:${row[0]}`, row])).values()]
  const branches = [...new Set(uniqueRows.map((row) => row[1]))].sort()
  if (branches.length !== 2 || branches[0] !== 1 || branches[1] !== 3) {
    return response.status(409).json({ message: 'A sincronização de estoque precisa conter as filiais 1 e 3.' })
  }
  const minimumPerBranch = Math.max(1, Number(process.env.STOCK_SYNC_MIN_COUNT) || 100)
  for (const branch of branches) {
    const count = uniqueRows.filter((row) => row[1] === branch).length
    if (count < minimumPerBranch) {
      return response.status(409).json({ message: `Sincronização da filial ${branch} cancelada: ${count} itens, abaixo do mínimo de segurança (${minimumPerBranch}).` })
    }
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (process.env.DATABASE_URL) await client.query("SELECT pg_advisory_xact_lock(hashtext('omega_ecommerce_stock_sync'))")
    const stockStageKind = process.env.DATABASE_URL ? 'TEMP ' : ''
    await client.query(`CREATE ${stockStageKind}TABLE ecommerce_stock_stage (
      external_id INTEGER NOT NULL, branch INTEGER NOT NULL,
      total_units NUMERIC(14,2) NOT NULL, reserved_units NUMERIC(14,2) NOT NULL,
      blocked_units NUMERIC(14,2) NOT NULL, available_units NUMERIC(14,2) NOT NULL
    )`)
    for (let offset = 0; offset < uniqueRows.length; offset += 500) {
      const batch = uniqueRows.slice(offset, offset + 500)
      const params = []
      const values = batch.map(([externalId, branch, total, reserved, blocked]) => {
        const available = Math.max(0, Number(total) - Number(reserved) - Number(blocked))
        return `(${[externalId, branch, total, reserved, blocked, available].map((value) => {
          params.push(value); return `$${params.length}`
        }).join(',')})`
      })
      await client.query(`INSERT INTO ecommerce_stock_stage VALUES ${values.join(',')}`, params)
    }
    const stockDifferenceOperator = process.env.DATABASE_URL ? 'IS DISTINCT FROM' : '<>'
    const changed = await client.query(
      `INSERT INTO product_stocks
        (product_id,branch,total_units,reserved_units,blocked_units,available_units,source_updated_at)
       SELECT p.id,s.branch,s.total_units,s.reserved_units,s.blocked_units,s.available_units,$1::timestamptz
       FROM ecommerce_stock_stage s
       JOIN products p ON p.company='Filial' AND p.external_id=s.external_id AND p.active=TRUE
       ON CONFLICT (product_id,branch) DO UPDATE SET
         total_units=EXCLUDED.total_units,reserved_units=EXCLUDED.reserved_units,
         blocked_units=EXCLUDED.blocked_units,available_units=EXCLUDED.available_units,
         source_updated_at=EXCLUDED.source_updated_at,updated_at=CURRENT_TIMESTAMP
       WHERE product_stocks.total_units ${stockDifferenceOperator} EXCLUDED.total_units
          OR product_stocks.reserved_units ${stockDifferenceOperator} EXCLUDED.reserved_units
          OR product_stocks.blocked_units ${stockDifferenceOperator} EXCLUDED.blocked_units
          OR product_stocks.available_units ${stockDifferenceOperator} EXCLUDED.available_units`,
      [parsed.data.sourceUpdatedAt],
    )
    const removed = process.env.DATABASE_URL
      ? await client.query(
        `DELETE FROM product_stocks ps
         WHERE ps.branch=ANY($1::integer[])
           AND NOT EXISTS (
             SELECT 1 FROM ecommerce_stock_stage s
             JOIN products p ON p.company='Filial' AND p.external_id=s.external_id AND p.active=TRUE
             WHERE p.id=ps.product_id AND s.branch=ps.branch
           )`,
        [branches],
      )
      : { rowCount: 0 }
    for (const branch of branches) {
      const sourceCount = uniqueRows.filter((row) => row[1] === branch).length
      await client.query(
        `INSERT INTO stock_sync_state(branch,source_updated_at,source_count)
         VALUES ($1,$2::timestamptz,$3)
         ON CONFLICT (branch) DO UPDATE SET source_updated_at=EXCLUDED.source_updated_at,
           source_count=EXCLUDED.source_count,updated_at=CURRENT_TIMESTAMP`,
        [branch, parsed.data.sourceUpdatedAt, sourceCount],
      )
    }
    await client.query('DROP TABLE ecommerce_stock_stage')
    await client.query('COMMIT')
    return response.json({ sourceCount: uniqueRows.length, changedCount: changed.rowCount, removedCount: removed.rowCount, branches })
  } catch (error) {
    await client.query('ROLLBACK')
    return next(error)
  } finally {
    client.release()
  }
})

app.post('/api/customer/quote', couponLimiter, async (request, response, next) => {
  if (rejectStaffPurchase(request, response)) return
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para calcular o pedido.' })
  const parsed = orderQuoteSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
  try {
    const pricing = await customerPricing(pool, request.customer)
    if (pricing.isBlocked) {
      return response.status(403).json({ message: 'Seu cadastro está bloqueado para compras. Fale com a equipe Ômega.' })
    }
    if (pricing.region == null || !pricing.plans.length) {
      return response.status(503).json({ message: 'As condições comerciais deste cadastro ainda estão sendo atualizadas.' })
    }
    const requested = parsed.data.paymentPlan
    if (requested && !pricing.plans.some((item) => item.code === requested)) {
      return response.status(400).json({ message: 'O plano de pagamento selecionado não está liberado para este cliente.' })
    }
    const quotes = []
    for (const plan of pricing.plans) {
      try {
        const priced = await priceCartItems(pool, pricing, plan, parsed.data.items, request.customer.external_id, request.customer.city)
        quotes.push({ plan, ...priced, ...(await applyCoupon(pool, parsed.data.couponCode, priced.lines, request.customer.id, { isNetworkCustomer: pricing.isNetworkCustomer })) })
      } catch (error) {
        if (!(error instanceof RequestError)) throw error
        quotes.push({ plan, error })
      }
    }
    const available = quotes.filter((quote) => !quote.error).sort((a, b) => a.total - b.total)
    // Sem plano escolhido: o de menor total entre os que atingem o proprio pedido minimo.
    const reachable = available.filter((quote) => quote.subtotal >= quote.plan.minOrder)
    const selected = requested ? quotes.find((quote) => quote.plan.code === requested) : reachable[0] || available[0] || quotes[0]
    if (selected.error) {
      markInvalidCoupon(response, selected.error)
      return response.status(selected.error.status).json({ message: selected.error.message })
    }
    const cashback = await cashbackQuote(pool, {
      lines: selected.lines, customer: request.customer, isNetwork: pricing.isNetworkCustomer,
      coupon: selected.coupon, total: selected.total, maxDiscountPercent: await cashbackDiscountLimit(),
    })
    return response.json({
      paymentPlan: { code: selected.plan.code, label: selected.plan.label, minOrder: selected.plan.minOrder },
      items: selected.lines.map((line) => ({
        productId: Number(line.product.id), units: line.units, baseUnitPrice: line.baseUnitPrice,
        unitPrice: line.unitPrice, lineTotal: line.lineTotal, discountPercent: line.discountPercent, isGift: Boolean(line.isGift),
        campaignCode: line.campaignCode, campaignDescription: line.campaignDescription,
        campaignRuleType: line.campaignRuleType || null, discountAmount: line.discountAmount || 0,
      })),
      subtotal: selected.subtotal,
      coupon: selected.coupon,
      cashback,
      total: selected.total,
      planTotals: quotes.map((quote) => ({
        code: quote.plan.code, label: quote.plan.label, minOrder: quote.plan.minOrder,
        subtotal: quote.error ? null : quote.subtotal, total: quote.error ? null : quote.total,
      })),
    })
  } catch (error) {
    if (error instanceof RequestError) return response.status(error.status).json({ message: error.message })
    return next(error)
  }
})

// Checagem antecipada para alterações no carrinho. Ela não reserva unidades:
// a validação definitiva continua sendo feita dentro da transação do pedido.
app.post('/api/customer/stock-check', async (request, response, next) => {
  if (rejectStaffPurchase(request, response)) return
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para adicionar produtos.' })
  if ((request.customer.registration_status || 'approved') !== 'approved') {
    return response.status(403).json({ message: 'Seu cadastro ainda está em análise.' })
  }
  const parsed = stockCheckSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
  try {
    const pricing = await customerPricing(pool, request.customer)
    if (pricing.isBlocked) {
      return response.status(403).json({ message: 'Seu cadastro está bloqueado para compras. Fale com a equipe Ômega.' })
    }
    const productResult = await pool.query(
      `SELECT id, external_id, supplier_id, name, units_per_box, sales_multiple, sales_multiple_branch_1, sales_multiple_branch_3
       FROM products WHERE id=$1 AND active=TRUE LIMIT 1`,
      [parsed.data.productId],
    )
    const product = productResult.rows[0]
    if (!product || pricing.restrictedSupplierIds.includes(Number(product.supplier_id))) {
      throw new RequestError('Este produto não está disponível para o seu cadastro.', 404)
    }
    const salesMultiple = purchaseMultiple(pricing, product)
    if (parsed.data.quantity < salesMultiple || parsed.data.quantity % salesMultiple !== 0) {
      throw new RequestError(`A quantidade do produto ${product.external_id} deve ser um múltiplo de ${salesMultiple} unidades.`)
    }
    await validateOrderStock(pool, pricing.stockBranch, [{ product, units: parsed.data.quantity }])
    return response.json({ available: true })
  } catch (error) {
    if (error instanceof RequestError) return response.status(error.status).json({ message: error.message })
    return next(error)
  }
})

app.get('/api/customer/cart', async (request, response, next) => {
  if (rejectStaffPurchase(request, response)) return
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para consultar o carrinho.' })
  try {
    const pricing = await customerPricing(pool, request.customer)
    const priceTables = pricing?.region != null ? pricing.priceTables : []
    const priceColumns = priceTables.map((table) => `, rp.${priceColumn(table)}`).join('')
    const restrictedSupplierIds = pricing?.restrictedSupplierIds || []
    const result = await pool.query(
      `SELECT p.id,p.external_id,p.supplier_id,p.brand,p.name,p.package,p.master_package,
              p.units_per_box,p.sales_multiple,p.sales_multiple_branch_1,p.sales_multiple_branch_3,p.min_boxes,p.department_code,p.department,
              p.section_code,p.section,p.image_path,p.image_data IS NOT NULL AS image_uploaded,
              p.image_hidden,p.image_updated_at,p.ean,p.manufacturer_code,p.ncm_code,
              p.price_date,p.orders_last_30_days,cci.quantity,cc.updated_at AS cart_updated_at${priceColumns},
              (SELECT pta.increase_percent FROM product_tax_adjustments pta
                WHERE pta.product_id=p.id AND pta.branch=$4 AND pta.destination_state=$5) AS tax_increase_percent
       FROM customer_cart_items cci
       JOIN customer_carts cc ON cc.customer_id=cci.customer_id
       JOIN products p ON p.id=cci.product_id AND p.active=TRUE
       LEFT JOIN region_prices rp ON rp.product_id=p.id AND rp.region=$2
       WHERE cci.customer_id=$1
         AND ($3::integer[]='{}'::integer[] OR NOT (p.supplier_id=ANY($3::integer[])))
       ORDER BY cci.created_at, p.name`,
      [request.customer.id, priceTables.length ? pricing.region : -1, postgresIntegerArray(restrictedSupplierIds),
        pricing.invoiceBranch ?? -1, pricing.destinationState || ''],
    )
    const campaignOffers = await activeCampaignOffers(
      pool,
      result.rows.map((row) => Number(row.id)),
      request.customer.external_id,
      request.customer.city,
      false,
      pricing.isNetworkCustomer,
      pricing.restrictedSupplierIds,
    )
    const paidLines = result.rows.map((row) => ({ product: row, units: Number(row.quantity) }))
    const gifts = await eligibleCartGifts(pool, pricing, paidLines, request.customer.external_id, request.customer.city)
    return response.json({
      updatedAt: result.rows[0]?.cart_updated_at || null,
      items: [...result.rows.map((row) => {
        const customerPrice = lowestPlanPrice(row, priceTables, pricing)
        return {
          id: Number(row.id), code: Number(row.external_id), supplierId: Number(row.supplier_id || 0),
          brand: row.brand, name: row.name, package: row.package || '', masterPackage: row.master_package || '',
          unitsPerBox: Number(row.units_per_box), salesMultiple: purchaseMultiple(pricing, row), minBoxes: Number(row.min_boxes),
          unitPrice: customerPrice, listUnitPrice: customerPrice,
          category: row.section || 'Sem seção', categories: row.section ? [row.section] : [],
          departmentCode: Number(row.department_code || 0), department: row.department || '',
          sectionCode: Number(row.section_code || 0), section: row.section || '',
          image: productImageUrl(row), priceDate: row.price_date, ordersLast30Days: Number(row.orders_last_30_days || 0),
          ean: row.ean || '', manufacturerCode: row.manufacturer_code || '', ncm: row.ncm_code || '',
          campaignOffers: campaignOffers.get(Number(row.id)) || [], quantity: Number(row.quantity),
        }
      }), ...gifts.map((gift) => ({
        id: Number(gift.product.id), code: Number(gift.product.external_id), supplierId: Number(gift.product.supplier_id || 0),
        brand: gift.product.brand, name: gift.product.name, package: gift.product.package || '', masterPackage: gift.product.master_package || '',
        unitsPerBox: Number(gift.product.units_per_box), salesMultiple: purchaseMultiple(pricing, gift.product), minBoxes: Number(gift.product.min_boxes),
        unitPrice: 0, listUnitPrice: 0, category: gift.product.section || 'Sem seção', categories: gift.product.section ? [gift.product.section] : [],
        departmentCode: Number(gift.product.department_code || 0), department: gift.product.department || '', sectionCode: Number(gift.product.section_code || 0), section: gift.product.section || '',
        image: productImageUrl(gift.product), priceDate: gift.product.price_date, ordersLast30Days: Number(gift.product.orders_last_30_days || 0),
        ean: gift.product.ean || '', manufacturerCode: gift.product.manufacturer_code || '', ncm: gift.product.ncm_code || '',
        quantity: gift.quantity, isGift: true, giftCampaignCode: gift.campaignCode, giftCampaignName: gift.campaignName,
      }))],
    })
  } catch (error) {
    return next(error)
  }
})

app.put('/api/customer/cart/:productId', async (request, response, next) => {
  if (rejectStaffPurchase(request, response)) return
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para alterar o carrinho.' })
  if ((request.customer.registration_status || 'approved') !== 'approved') {
    return response.status(403).json({ message: 'Seu cadastro ainda está em análise.' })
  }
  const parsed = cartQuantitySchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
  const productId = Number(request.params.productId)
  if (!Number.isSafeInteger(productId) || productId < 1) return response.status(400).json({ message: 'Produto inválido.' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const pricing = await customerPricing(client, request.customer)
    if (!pricing || pricing.isBlocked) throw new RequestError('Seu cadastro está bloqueado para compras. Fale com a equipe Ômega.', 403)
    const productResult = await client.query(
      'SELECT id,external_id,supplier_id,name,units_per_box,sales_multiple,sales_multiple_branch_1,sales_multiple_branch_3 FROM products WHERE id=$1 AND active=TRUE LIMIT 1',
      [productId],
    )
    const product = productResult.rows[0]
    if (!product || pricing.restrictedSupplierIds.includes(Number(product.supplier_id))) {
      throw new RequestError('Este produto não está disponível para o seu cadastro.', 404)
    }
    const salesMultiple = purchaseMultiple(pricing, product)
    if (parsed.data.quantity < salesMultiple || parsed.data.quantity % salesMultiple !== 0) {
      throw new RequestError(`A quantidade do produto ${product.external_id} deve ser um múltiplo de ${salesMultiple} unidades.`)
    }
    await validateOrderStock(client, pricing.stockBranch, [{ product, units: parsed.data.quantity }])
    await client.query(
      `INSERT INTO customer_carts(customer_id,reminder_sent_at,updated_at) VALUES ($1,NULL,CURRENT_TIMESTAMP)
       ON CONFLICT (customer_id) DO UPDATE SET reminder_sent_at=NULL,updated_at=CURRENT_TIMESTAMP`,
      [request.customer.id],
    )
    const previousCart = await client.query('SELECT quantity FROM customer_cart_items WHERE customer_id=$1 AND product_id=$2', [request.customer.id, productId])
    await client.query(
      `INSERT INTO customer_cart_items(customer_id,product_id,quantity) VALUES ($1,$2,$3)
       ON CONFLICT (customer_id,product_id) DO UPDATE SET quantity=EXCLUDED.quantity,updated_at=CURRENT_TIMESTAMP`,
      [request.customer.id, productId, parsed.data.quantity],
    )
    if (pricing.plans.length && pricing.region != null) {
      const cartRows = await client.query('SELECT product_id,quantity FROM customer_cart_items WHERE customer_id=$1', [request.customer.id])
      const cartItems = cartRows.rows.map((row) => ({ productId: Number(row.product_id), quantity: Number(row.quantity) }))
      for (const plan of pricing.plans) {
        try {
          await priceCartItems(client, pricing, plan, cartItems, request.customer.external_id, request.customer.city,
            productId, Number(previousCart.rows[0]?.quantity || 0))
          break
        } catch (error) {
          if (!(error instanceof RequestError) || error.code === 'CAMPAIGN_LIMIT') throw error
        }
      }
    }
    await client.query('COMMIT')
    return response.json({ productId, quantity: parsed.data.quantity })
  } catch (error) {
    await client.query('ROLLBACK')
    if (error instanceof RequestError) return response.status(error.status).json({ message: error.message })
    return next(error)
  } finally {
    client.release()
  }
})

app.delete('/api/customer/cart/:productId', async (request, response, next) => {
  if (rejectStaffPurchase(request, response)) return
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para alterar o carrinho.' })
  const productId = Number(request.params.productId)
  if (!Number.isSafeInteger(productId) || productId < 1) return response.status(400).json({ message: 'Produto inválido.' })
  try {
    await pool.query('DELETE FROM customer_cart_items WHERE customer_id=$1 AND product_id=$2', [request.customer.id, productId])
    await pool.query(
      `INSERT INTO customer_carts(customer_id,reminder_sent_at,updated_at) VALUES ($1,NULL,CURRENT_TIMESTAMP)
       ON CONFLICT (customer_id) DO UPDATE SET reminder_sent_at=NULL,updated_at=CURRENT_TIMESTAMP`,
      [request.customer.id],
    )
    return response.status(204).end()
  } catch (error) {
    return next(error)
  }
})

app.delete('/api/customer/cart', async (request, response, next) => {
  if (rejectStaffPurchase(request, response)) return
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para alterar o carrinho.' })
  try {
    await pool.query('DELETE FROM customer_cart_items WHERE customer_id=$1', [request.customer.id])
    await pool.query(
      `INSERT INTO customer_carts(customer_id,reminder_sent_at,updated_at) VALUES ($1,NULL,CURRENT_TIMESTAMP)
       ON CONFLICT (customer_id) DO UPDATE SET reminder_sent_at=NULL,updated_at=CURRENT_TIMESTAMP`,
      [request.customer.id],
    )
    return response.status(204).end()
  } catch (error) {
    return next(error)
  }
})

app.get('/api/campaigns', async (request, response, next) => {
  try {
    const staffView = Boolean(request.staff)
    const pricing = staffView ? null : await customerPricing(pool, request.customer)
    const restrictedSupplierIds = pricing?.restrictedSupplierIds || []
    const customerExternalId = Number(request.customer?.external_id) || null
    const result = await pool.query(
      `SELECT dc.external_id,dc.name AS campaign_name,dc.description,dc.starts_on,dc.ends_on,dc.rule_type,dc.reward_product_codes,dc.reward_items,dc.allow_repeat,
              dc.discount_value,dc.threshold_basis,dc.threshold_quantity,dc.buy_quantity,dc.free_quantity,
              p.id AS product_id,p.external_id AS product_code,p.name,p.brand,p.supplier_id,
              p.image_path,p.image_data IS NOT NULL AS image_uploaded,p.image_hidden,p.image_updated_at,
              dcp.min_quantity,dcp.max_quantity,dcp.discount_percent,dcp.discount_type
       FROM discount_campaigns dc
       JOIN discount_campaign_products dcp ON dcp.campaign_id=dc.id
       JOIN products p ON p.id=dcp.product_id AND p.active=TRUE
       WHERE dc.origin='ecommerce' AND dc.active=TRUE AND dc.starts_on<=$1::date AND dc.ends_on>=$1::date
         AND ($2::integer[]='{}'::integer[] OR NOT (p.supplier_id=ANY($2::integer[])))
         AND ($5::boolean OR dc.allowed_customer_ids='{}'::integer[] OR $3::integer=ANY(dc.allowed_customer_ids))
         AND ($5::boolean OR dc.allowed_cities='{}'::text[] OR $4::text=ANY(dc.allowed_cities))
         AND ($5::boolean OR NOT dc.exclude_network_customers OR NOT $6::boolean)
       ORDER BY dc.starts_on DESC,dc.external_id,p.orders_last_30_days DESC,p.name,dcp.discount_percent DESC`,
      [currentBrasiliaDate(), postgresIntegerArray(restrictedSupplierIds), customerExternalId, normalizedCity(request.customer?.city), staffView, Boolean(pricing?.isNetworkCustomer)],
    )
    const visibleCodes = staffView ? null : await availableCampaignCodes(pool, result.rows.map((row) => Number(row.external_id)), customerExternalId, restrictedSupplierIds)
    const campaigns = new Map()
    for (const row of result.rows) {
      const code = Number(row.external_id)
      if (visibleCodes && !visibleCodes.has(code)) continue
      const campaign = campaigns.get(code) || {
        code, name: row.campaign_name, description: row.description, startsOn: row.starts_on, endsOn: row.ends_on,
        ruleType: row.rule_type, discountValue: Number(row.discount_value),
        thresholdBasis: row.threshold_basis, thresholdQuantity: Number(row.threshold_quantity),
        buyQuantity: Number(row.buy_quantity), freeQuantity: Number(row.free_quantity),
        rewardProductCodes: (row.reward_product_codes || []).map(Number), rewardItems: row.reward_items || [], allowRepeat: Boolean(row.allow_repeat), products: [], rewards: [],
      }
      let product = campaign.products.find((item) => item.id === Number(row.product_id))
      if (!product) {
        product = {
          id: Number(row.product_id), code: Number(row.product_code), name: row.name, brand: row.brand,
          supplierId: Number(row.supplier_id || 0), image: productImageUrl(row), offers: [],
        }
        campaign.products.push(product)
      }
      product.offers.push({
        minQuantity: Number(row.min_quantity), maxQuantity: row.max_quantity == null ? null : Number(row.max_quantity),
        discountPercent: Number(row.discount_percent), discountType: row.discount_type || '',
      })
      campaigns.set(code, campaign)
    }
    const rewardCodes = [...new Set([...campaigns.values()].flatMap((campaign) => campaign.rewardProductCodes))]
    let byCodeForCampaigns = new Map()
    if (rewardCodes.length) {
      const rewards = await pool.query(
        `SELECT id,external_id AS code,name,brand,supplier_id,units_per_box,sales_multiple,image_path,image_data IS NOT NULL AS image_uploaded,image_hidden,image_updated_at
         FROM products WHERE active=TRUE AND external_id=ANY($1::integer[])
           AND ($2::integer[]='{}'::integer[] OR NOT (supplier_id=ANY($2::integer[])))`,
        [rewardCodes, postgresIntegerArray(restrictedSupplierIds)],
      )
      const byCode = new Map(rewards.rows.map((product) => [Number(product.code), product]))
      byCodeForCampaigns = byCode
      for (const campaign of campaigns.values()) {
        campaign.rewards = campaign.rewardProductCodes.flatMap((code) => {
          const product = byCode.get(code)
          return product ? [{ id: Number(product.id), code, name: product.name, brand: product.brand,
            supplierId: Number(product.supplier_id), image: productImageUrl(product) }] : []
        })
      }
    }
    return response.json({ campaigns: [...campaigns.values()].filter((campaign) => campaign.ruleType !== 'buy_get' || (
      campaign.rewardItems.length > 0 && campaign.rewards.length === campaign.rewardItems.length &&
      campaign.rewardItems.every((item) => {
        const reward = byCodeForCampaigns.get(Number(item.code))
        return Boolean(reward) && Number.isSafeInteger(Number(item.quantity)) && Number(item.quantity) > 0
      })
    )) })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/products', async (request, response, next) => {
  try {
    const search = String(request.query.search ?? '').trim()
    const supplier = Number(request.query.supplier)
    const department = Number(request.query.department)
    const section = Number(request.query.section)
    const campaign = Number(request.query.campaign)
    const sort = request.query.sort === 'bestsellers' ? 'bestsellers' : 'featured'
    const limit = Math.min(Math.max(Number(request.query.limit) || 180, 1), 5000)
    const params = []
    const conditions = ['p.active = TRUE']
    if (request.query.featured === '1') conditions.push('fp.position IS NOT NULL')
    const customerExternalId = Number(request.customer?.external_id) || null
    if (search) {
      params.push(`%${search}%`)
      conditions.push(`(p.name ILIKE $${params.length} OR p.brand ILIKE $${params.length} OR p.external_id::text ILIKE $${params.length})`)
    }
    if (Number.isSafeInteger(supplier) && supplier > 0) {
      params.push(supplier)
      conditions.push(`p.supplier_id = $${params.length}`)
    }
    if (Number.isSafeInteger(department) && department > 0) {
      params.push(department)
      conditions.push(`p.department_code = $${params.length}`)
    }
    if (Number.isSafeInteger(section) && section > 0) {
      params.push(section)
      conditions.push(`p.section_code = $${params.length}`)
    }
    const cashbackAward = Number(request.query.cashback)
    if (Number.isSafeInteger(cashbackAward) && cashbackAward > 0) {
      if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para consultar estes produtos.' })
      const award = await pool.query(`SELECT rules_snapshot FROM cashback_awards
        WHERE id=$1 AND customer_id=$2 AND status='available' AND remaining_amount>0 AND expires_at>CURRENT_TIMESTAMP`,
      [cashbackAward, request.customer.id])
      if (!award.rows.length) return response.status(404).json({ message: 'Este saldo não está mais disponível.' })
      const rules = award.rows[0].rules_snapshot
      const columns = { products: 'p.external_id', suppliers: 'p.supplier_id', departments: 'p.department_code', sections: 'p.section_code' }
      if (rules.spendScope !== 'all') {
        const column = columns[rules.spendScope]
        if (!column) return response.status(400).json({ message: 'Restrição de cashback inválida.' })
        params.push((rules.spendValues || []).map(Number))
        conditions.push(`${column}=ANY($${params.length}::integer[])`)
      }
    }
    if (Number.isSafeInteger(campaign) && campaign > 0) {
      const staffView = Boolean(request.staff)
      const selectedCampaign = await pool.query(
        `SELECT dcf.id,dcpf.product_id
         FROM discount_campaigns dcf
         LEFT JOIN discount_campaign_products dcpf ON dcpf.campaign_id=dcf.id
         WHERE dcf.external_id=$1 AND dcf.origin='ecommerce' AND dcf.active=TRUE
           AND dcf.starts_on<=$2::date AND dcf.ends_on>=$2::date
           AND ($5::boolean OR dcf.allowed_customer_ids='{}'::integer[] OR $3::integer=ANY(dcf.allowed_customer_ids))
           AND ($5::boolean OR dcf.allowed_cities='{}'::text[] OR $4::text=ANY(dcf.allowed_cities))
           AND ($5::boolean OR NOT dcf.exclude_network_customers OR NOT $6::boolean)`,
        [campaign, currentBrasiliaDate(), customerExternalId, normalizedCity(request.customer?.city), staffView, request.customer?.sales_channel === 'Redes'],
      )
      const selected = [...new Set(selectedCampaign.rows.map((row) => Number(row.product_id)).filter(Boolean))]
      if (selected.length && !staffView) {
        const visible = await availableCampaignCodes(pool, [campaign], customerExternalId)
        if (!visible.has(campaign)) selected.length = 0
      }
      if (selected.length) {
        const first = params.length
        params.push(...selected)
        conditions.push(`p.id IN (${selected.map((_, index) => `$${first + index + 1}`).join(',')})`)
      } else conditions.push('FALSE')
    }
    const pricing = request.staff ? null : await customerPricing(pool, request.customer)
    if (pricing?.restrictedSupplierIds?.length) {
      params.push(postgresIntegerArray(pricing.restrictedSupplierIds))
      conditions.push(`NOT (p.supplier_id = ANY($${params.length}::integer[]))`)
    }
    const priceTables = pricing?.region != null ? pricing.priceTables : []
    params.push(priceTables.length ? pricing.region : -1)
    const regionParam = params.length
    params.push(pricing?.invoiceBranch ?? -1)
    const taxBranchParam = params.length
    params.push(pricing?.destinationState || '')
    const destinationStateParam = params.length
    const priceColumns = priceTables.map((table) => `, rp.${priceColumn(table)}`).join('')
    const staffPriceColumns = request.staff ? ', staff_price.min_price AS staff_min_price, staff_price.max_price AS staff_max_price' : ''
    const taxAdjustmentColumn = process.env.DATABASE_URL
      ? `(SELECT pta.increase_percent FROM product_tax_adjustments pta
                WHERE pta.product_id=p.id AND pta.branch=$${taxBranchParam}
                  AND pta.destination_state=$${destinationStateParam}) AS tax_increase_percent`
      : 'NULL AS tax_increase_percent'
    const staffPriceJoin = request.staff
      ? `LEFT JOIN LATERAL (
           SELECT MIN(value.price) AS min_price,MAX(value.price) AS max_price
           FROM region_prices staff_rp
           CROSS JOIN LATERAL (VALUES ${PRICE_TABLES.map((table) => `(staff_rp.price_${table})`).join(',')}) value(price)
           WHERE staff_rp.product_id=p.id AND value.price>0
         ) staff_price ON TRUE`
      : ''
    params.push(limit)

    const hasImage = `(p.image_hidden=FALSE AND (p.image_data IS NOT NULL OR p.image_path IS NOT NULL))`
    // Todas as listagens da loja seguem o número de pedidos dos últimos 30 dias no WinThor.
    const orderBy = `p.orders_last_30_days DESC, ${hasImage} DESC, p.name`

    const result = await pool.query(
      `SELECT p.id, p.external_id, p.supplier_id, p.brand, p.name, p.package, p.master_package, fp.position AS featured_position,
              p.units_per_box, p.sales_multiple, p.sales_multiple_branch_1, p.sales_multiple_branch_3, p.min_boxes, p.unit_price, p.list_unit_price,
              p.retail_unit_price, p.network_unit_price,
              p.category, p.department_code, p.department, p.section_code, p.section, p.image_path,
              p.image_data IS NOT NULL AS image_uploaded, p.image_hidden, p.image_updated_at, p.ean,
              p.manufacturer_code, p.ncm_code,
              p.price_date, p.orders_last_30_days${priceColumns}${staffPriceColumns},
              ${taxAdjustmentColumn}
       FROM products p
       LEFT JOIN site_featured_products fp ON fp.product_id = p.id
       LEFT JOIN region_prices rp ON rp.product_id = p.id AND rp.region = $${regionParam}
       ${staffPriceJoin}
       WHERE ${conditions.join(' AND ')}
       ORDER BY ${request.query.featured === '1' ? 'fp.position' : orderBy}
       LIMIT $${params.length}`,
      params,
    )

    const availability = request.staff ? new Map() : await productAvailability(pool, result.rows, pricing)
    const campaignOffers = await activeCampaignOffers(
      pool,
      result.rows.map((row) => Number(row.id)),
      customerExternalId,
      request.customer?.city,
      Boolean(request.staff),
      Boolean(pricing?.isNetworkCustomer),
      pricing?.restrictedSupplierIds || [],
    )
    const cashbackOffers = await cashbackOffersForProducts(pool, result.rows, request.customer, pricing)
    response.json({
      products: result.rows.map((row) => {
        const customerPrice = request.customer ? lowestPlanPrice(row, priceTables, pricing) : null
        return {
        id: row.id,
        featuredPosition: row.featured_position == null ? null : Number(row.featured_position),
        code: row.external_id,
        supplierId: row.supplier_id,
        brand: row.brand,
        name: row.name,
        package: row.package,
        masterPackage: row.master_package,
        unitsPerBox: Number(row.units_per_box),
        salesMultiple: purchaseMultiple(pricing, row),
        availableForPurchase: availability.get(Number(row.id)) ?? false,
        minBoxes: Number(row.min_boxes),
        unitPrice: customerPrice,
        listUnitPrice: customerPrice,
        category: row.section || 'Sem seção',
        categories: row.section ? [row.section] : [],
        departmentCode: Number(row.department_code || 0),
        department: row.department,
        sectionCode: Number(row.section_code || 0),
        section: row.section,
        image: productImageUrl(row),
        ean: row.ean || '',
        manufacturerCode: row.manufacturer_code || '',
        ncm: row.ncm_code || '',
        priceDate: row.price_date,
        ordersLast30Days: Number(row.orders_last_30_days),
        campaignOffers: campaignOffers.get(Number(row.id)) || [],
        cashbackOffers: cashbackOffers.get(Number(row.id)) || [],
        ...(request.staff ? { staffPriceRange: row.staff_min_price == null ? null : {
          min: Number(row.staff_min_price), max: Number(row.staff_max_price),
        } } : {}),
      }}),
      sort,
      count: result.rows.length,
    })
  } catch (error) {
    next(error)
  }
})

const partnerLogoBySupplier = new Map([
  [117, '/assets/partners/117.png'],
  [967, '/assets/partners/967.png'],
  [1481, '/assets/partners/1481.png'],
  [1630, '/assets/partners/1630.png'],
  [4698, '/assets/partners/4698.png'],
])
async function supplierLogoMap() {
  const logos = new Map(partnerLogoBySupplier)
  const result = await pool.query('SELECT supplier_id, image_data IS NOT NULL AS uploaded, updated_at FROM supplier_logos')
  for (const row of result.rows) {
    if (row.uploaded) logos.set(Number(row.supplier_id), `/api/suppliers/${row.supplier_id}/image?v=${new Date(row.updated_at).getTime()}`)
    else logos.delete(Number(row.supplier_id))
  }
  return logos
}

app.get('/api/suppliers/:id/image', async (request, response, next) => {
  try {
    const id = Number(request.params.id)
    if (!Number.isSafeInteger(id) || id < 1) return response.status(400).end()
    const result = await pool.query('SELECT image_data FROM supplier_logos WHERE supplier_id=$1', [id])
    if (!result.rows[0]?.image_data) return response.status(404).end()
    response.set('Cache-Control', 'public, max-age=300')
    return response.type('image/webp').send(result.rows[0].image_data)
  } catch (error) { return next(error) }
})

async function changeSupplierLogo(request, response, next) {
  const id = Number(request.params.id)
  if (!Number.isSafeInteger(id) || id < 1) return response.status(400).json({ message: 'Código de fornecedor inválido.' })
  try {
    const exists = await pool.query('SELECT id FROM products WHERE supplier_id=$1 AND active=TRUE LIMIT 1', [id])
    if (!exists.rows.length) return response.status(404).json({ message: 'Fornecedor não encontrado no catálogo ativo.' })
    let data = null
    if (request.method === 'PUT') {
      try { data = decodeProductImage(request.body?.imageDataUrl).data }
      catch (error) { return response.status(400).json({ message: error.message }) }
    }
    const onlyMissing = request.method === 'PUT' && request.body?.onlyMissing === true
    // Static logos count as existing unless explicitly removed by a stored override.
    if (onlyMissing) {
      const override = await pool.query('SELECT image_data IS NOT NULL AS uploaded FROM supplier_logos WHERE supplier_id=$1', [id])
      if (override.rows[0]?.uploaded || (!override.rows.length && partnerLogoBySupplier.has(id))) return response.json({ skipped: true })
    }
    const result = await pool.query(
      `INSERT INTO supplier_logos (supplier_id,image_data) VALUES ($1,$2)
       ON CONFLICT (supplier_id) DO UPDATE SET image_data=EXCLUDED.image_data,updated_at=CURRENT_TIMESTAMP
       WHERE $3=FALSE OR supplier_logos.image_data IS NULL RETURNING updated_at`,
      [id, data, onlyMissing],
    )
    if (!result.rows.length) return response.json({ skipped: true })
    return response.json({ image: data ? `/api/suppliers/${id}/image?v=${new Date(result.rows[0].updated_at).getTime()}` : null })
  } catch (error) { return next(error) }
}
app.put('/api/staff/suppliers/:id/image', requireMarketingAccess, changeSupplierLogo)
app.delete('/api/staff/suppliers/:id/image', requireMarketingAccess, changeSupplierLogo)

app.get('/api/catalog/navigation', async (request, response, next) => {
  try {
    const pricing = request.staff ? null : await customerPricing(pool, request.customer)
    const restrictedSupplierIds = pricing?.restrictedSupplierIds || []
    const taxonomyResult = await pool.query(
      `SELECT department_code, department, section_code, section, COUNT(*)::int AS product_count
       FROM products
       WHERE active=TRUE
         AND ($1::integer[] = '{}'::integer[] OR NOT (supplier_id = ANY($1::integer[])))
         AND COALESCE(department,'') <> '' AND COALESCE(section,'') <> ''
       GROUP BY department_code, department, section_code, section
       ORDER BY department, section`,
      [postgresIntegerArray(restrictedSupplierIds)],
    )
    const departmentMap = new Map()
    for (const row of taxonomyResult.rows) {
      const code = Number(row.department_code || 0)
      const productCount = Number(row.product_count)
      const departmentKey = code > 0 ? `code:${code}` : `name:${row.department}`
      const department = departmentMap.get(departmentKey) || {
        code,
        name: row.department,
        productCount: 0,
        sections: [],
      }
      department.productCount += productCount
      department.sections.push({
        code: Number(row.section_code),
        name: row.section,
        productCount,
      })
      departmentMap.set(departmentKey, department)
    }
    const departments = [...departmentMap.values()].sort((a, b) =>
      a.name.localeCompare(b.name, 'pt-BR'),
    )

    const logos = await supplierLogoMap()
    const supplierIds = [...logos.keys()].filter((id) => !restrictedSupplierIds.includes(id))
    const partnerResult = await pool.query(
      `SELECT supplier_id, MIN(brand) AS name, COUNT(*)::int AS product_count
       FROM products
       WHERE active=TRUE AND supplier_id = ANY($1::int[])
         AND ($2::integer[] = '{}'::integer[] OR NOT (supplier_id = ANY($2::integer[])))
       GROUP BY supplier_id
       ORDER BY MIN(brand)`,
      [supplierIds, postgresIntegerArray(restrictedSupplierIds)],
    )
    const partnerData = new Map(partnerResult.rows.map((row) => [Number(row.supplier_id), row]))
    const partners = supplierIds.map((supplierId) => {
      const row = partnerData.get(supplierId)
      return {
        supplierId,
        name: row?.name || `Fornecedor ${supplierId}`,
        productCount: Number(row?.product_count || 0),
        logo: logos.get(supplierId),
      }
    })
    return response.json({ departments, partners })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/products/:code', async (request, response, next) => {
  try {
    const code = Number(request.params.code)
    if (!Number.isSafeInteger(code) || code < 1) return response.status(400).json({ message: 'Código de produto inválido.' })
    const result = await pool.query(
      `SELECT id, external_id, supplier_id, brand, name, package, master_package, units_per_box,
              sales_multiple, sales_multiple_branch_1, sales_multiple_branch_3, min_boxes, unit_price, list_unit_price, retail_unit_price,
              network_unit_price, category, department_code, department, section_code, section, image_path,
              image_data IS NOT NULL AS image_uploaded, image_hidden, image_updated_at,
              ean, manufacturer_code, ncm_code, price_date
       FROM products WHERE external_id=$1 AND active=TRUE LIMIT 1`,
      [code],
    )
    if (!result.rows.length) return response.status(404).json({ message: 'Produto não encontrado ou indisponível.' })
    const row = result.rows[0]
    const pricing = request.staff ? null : await customerPricing(pool, request.customer)
    if (pricing?.restrictedSupplierIds?.includes(Number(row.supplier_id))) {
      return response.status(404).json({ message: 'Produto não encontrado ou indisponível.' })
    }
    let unitPrice = null
    let planPrices = []
    if (pricing?.region != null && pricing.plans.length) {
      const priceResult = await pool.query(
        `SELECT ${PRICE_TABLES.map((table) => `rp.price_${table}`).join(', ')},pta.increase_percent AS tax_increase_percent
         FROM products product
         LEFT JOIN region_prices rp ON rp.product_id=product.id AND rp.region=$1
         LEFT JOIN product_tax_adjustments pta ON pta.product_id=product.id AND pta.branch=$3 AND pta.destination_state=$4
         WHERE product.id=$2`,
        [pricing.region, row.id, pricing.invoiceBranch ?? -1, pricing.destinationState || ''],
      )
      const prices = priceResult.rows[0]
      const priceFor = (table) => lowestPlanPrice(prices, [table], pricing)
      planPrices = pricing.plans
        .map((plan) => ({ code: plan.code, label: plan.label, unitPrice: priceFor(plan.priceTable) }))
        .filter((plan) => plan.unitPrice !== null)
        .sort((a, b) => a.unitPrice - b.unitPrice)
      unitPrice = planPrices[0]?.unitPrice ?? null
    }
    let staffStocks = []
    let staffPricing = null
    if (request.staff) {
      const [stocksResult, pricingResult] = await Promise.all([
        pool.query(
          `SELECT b.branch,ps.total_units,ps.reserved_units,ps.blocked_units,ps.available_units,ss.source_updated_at
           FROM (VALUES (1),(3)) AS b(branch)
           LEFT JOIN product_stocks ps ON ps.branch=b.branch AND ps.product_id=$1
           LEFT JOIN stock_sync_state ss ON ss.branch=b.branch
           ORDER BY b.branch`,
          [row.id],
        ),
        staffProductPricing(pool, row.id),
      ])
      staffStocks = stocksResult.rows.map((stock) => ({
        branch: Number(stock.branch),
        totalUnits: stock.total_units == null ? null : Number(stock.total_units),
        reservedUnits: stock.reserved_units == null ? null : Number(stock.reserved_units),
        blockedUnits: stock.blocked_units == null ? null : Number(stock.blocked_units),
        availableUnits: stock.available_units == null ? null : Number(stock.available_units),
        updatedAt: stock.source_updated_at || null,
      }))
      staffPricing = pricingResult
    }
    const availability = request.staff ? new Map() : await productAvailability(pool, [row], pricing)
    const campaignOffers = await activeCampaignOffers(pool, [Number(row.id)], request.customer?.external_id, request.customer?.city, Boolean(request.staff), Boolean(pricing?.isNetworkCustomer), pricing?.restrictedSupplierIds || [])
    const cashbackOffers = await cashbackOffersForProducts(pool, [row], request.customer, pricing)
    return response.json({ product: {
      id: Number(row.id), code: Number(row.external_id), supplierId: Number(row.supplier_id || 0),
      brand: row.brand, name: row.name, package: row.package || '', masterPackage: row.master_package || '',
      unitsPerBox: Number(row.units_per_box), salesMultiple: purchaseMultiple(pricing, row), minBoxes: Number(row.min_boxes),
      availableForPurchase: availability.get(Number(row.id)) ?? false,
      unitPrice, listUnitPrice: unitPrice, planPrices,
      category: row.category || 'Sem categoria', categories: [],
      departmentCode: Number(row.department_code || 0), department: row.department || '',
      sectionCode: Number(row.section_code || 0), section: row.section || '',
      image: productImageUrl(row), priceDate: row.price_date, ordersLast30Days: Number(row.orders_last_30_days || 0),
      ean: row.ean || '', manufacturerCode: row.manufacturer_code || '', ncm: row.ncm_code || '',
      campaignOffers: campaignOffers.get(Number(row.id)) || [],
      cashbackOffers: cashbackOffers.get(Number(row.id)) || [],
      ...(request.staff ? { stocks: staffStocks, staffPricing } : {}),
    } })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/customer/favorites', async (request, response, next) => {
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para consultar seus favoritos.' })
  try {
    const pricing = await customerPricing(pool, request.customer)
    const priceTables = pricing?.region != null ? pricing.priceTables : []
    const priceColumns = priceTables.map((table) => `, rp.${priceColumn(table)}`).join('')
    const restrictedSupplierIds = pricing?.restrictedSupplierIds || []
    const result = await pool.query(
      `SELECT p.id, p.external_id, p.supplier_id, p.brand, p.name, p.package, p.master_package,
              p.units_per_box, p.sales_multiple, p.sales_multiple_branch_1, p.sales_multiple_branch_3, p.min_boxes, p.department_code, p.department,
              p.section_code, p.section, p.image_path, p.image_data IS NOT NULL AS image_uploaded,
              p.image_hidden, p.image_updated_at, p.ean, p.manufacturer_code, p.ncm_code,
              p.price_date, cf.created_at AS favorited_at${priceColumns},
              (SELECT pta.increase_percent FROM product_tax_adjustments pta
                WHERE pta.product_id=p.id AND pta.branch=$4 AND pta.destination_state=$5) AS tax_increase_percent
       FROM customer_favorites cf
       JOIN products p ON p.id=cf.product_id AND p.active=TRUE
       LEFT JOIN region_prices rp ON rp.product_id=p.id AND rp.region=$2
       WHERE cf.customer_id=$1
         AND ($3::integer[] = '{}'::integer[] OR NOT (p.supplier_id = ANY($3::integer[])))
       ORDER BY cf.created_at DESC`,
      [request.customer.id, priceTables.length ? pricing.region : -1, postgresIntegerArray(restrictedSupplierIds),
        pricing.invoiceBranch ?? -1, pricing.destinationState || ''],
    )
    return response.json({ favorites: result.rows.map((row) => {
      const customerPrice = lowestPlanPrice(row, priceTables, pricing)
      return {
        id: Number(row.id), code: Number(row.external_id), supplierId: Number(row.supplier_id || 0),
        brand: row.brand, name: row.name, package: row.package || '', masterPackage: row.master_package || '',
        unitsPerBox: Number(row.units_per_box), salesMultiple: purchaseMultiple(pricing, row), minBoxes: Number(row.min_boxes),
        unitPrice: customerPrice, listUnitPrice: customerPrice,
        category: row.section || 'Sem seção', categories: row.section ? [row.section] : [],
        departmentCode: Number(row.department_code || 0), department: row.department || '',
        sectionCode: Number(row.section_code || 0), section: row.section || '',
        image: productImageUrl(row), priceDate: row.price_date, ordersLast30Days: Number(row.orders_last_30_days || 0),
        ean: row.ean || '', manufacturerCode: row.manufacturer_code || '', ncm: row.ncm_code || '',
        favoritedAt: row.favorited_at,
      }
    }) })
  } catch (error) {
    return next(error)
  }
})

app.put('/api/customer/favorites/:productId', async (request, response, next) => {
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para favoritar produtos.' })
  try {
    const productId = Number(request.params.productId)
    if (!Number.isSafeInteger(productId) || productId < 1) return response.status(400).json({ message: 'Produto inválido.' })
    const [productResult, pricing] = await Promise.all([
      pool.query('SELECT id, supplier_id FROM products WHERE id=$1 AND active=TRUE LIMIT 1', [productId]),
      customerPricing(pool, request.customer),
    ])
    if (!productResult.rows.length || pricing?.restrictedSupplierIds?.includes(Number(productResult.rows[0].supplier_id))) {
      return response.status(404).json({ message: 'Produto não encontrado ou indisponível.' })
    }
    await pool.query(
      `INSERT INTO customer_favorites(customer_id,product_id) VALUES ($1,$2)
       ON CONFLICT (customer_id,product_id) DO NOTHING`,
      [request.customer.id, productId],
    )
    return response.status(201).json({ productId, favorite: true })
  } catch (error) {
    return next(error)
  }
})

app.delete('/api/customer/favorites/:productId', async (request, response, next) => {
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para alterar seus favoritos.' })
  try {
    const productId = Number(request.params.productId)
    if (!Number.isSafeInteger(productId) || productId < 1) return response.status(400).json({ message: 'Produto inválido.' })
    await pool.query('DELETE FROM customer_favorites WHERE customer_id=$1 AND product_id=$2', [request.customer.id, productId])
    return response.status(204).end()
  } catch (error) {
    return next(error)
  }
})

// Confere o codigo de indicacao digitado no checkout e devolve o nome do vendedor.
app.post('/api/customer/referral-code', referralLimiter, async (request, response, next) => {
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para usar um código de indicação.' })
  if ((request.customer.registration_status || 'approved') !== 'approved') {
    return response.status(403).json({ message: 'Seu cadastro está em análise.' })
  }
  try {
    const seller = await lookupReferralSeller(request.body?.code)
    return response.json({ referral: { code: `OMEGA-${seller.code}`, sellerCode: seller.code, sellerName: seller.name } })
  } catch (error) {
    if (error instanceof RequestError && error.status === 503) {
      const code = parseReferralCode(request.body?.code)
      if (code && code !== DEFAULT_ORDER_SELLER_CODE) {
        return response.json({ referral: { code: `OMEGA-${code}`, sellerCode: code, sellerName: '', pending: true } })
      }
    }
    if (error instanceof RequestError) return response.status(error.status).json({ message: error.message, code: error.code })
    return next(error)
  }
})

app.get('/api/customer/commercial-conditions', async (request, response, next) => {
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para consultar as condições comerciais.' })
  try {
    const summary = await customerCreditSummary(pool, request.customer.id)
    if (!summary) {
      return response.status(503).json({ message: 'As condições comerciais deste cadastro ainda estão sendo atualizadas.' })
    }
    return response.json(summary)
  } catch (error) {
    return next(error)
  }
})

app.get('/api/address/cep/:postalCode', postalCodeLimiter, async (request, response, next) => {
  try {
    const address = await fetchPostalAddress(request.params.postalCode)
    response.set('Cache-Control', 'public, max-age=86400')
    return response.json(address)
  } catch (error) {
    if (error instanceof RequestError) return response.status(error.status).json({ message: error.message })
    return next(error)
  }
})

app.post('/api/customers/lookup', firstAccessLimiter, async (request, response, next) => {
  try {
    const parsed = lookupSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const localResult = await pool.query(
      `SELECT id, external_id, registration_status, supabase_user_id, email
       FROM customers WHERE document=$1 AND active=TRUE LIMIT 1`,
      [parsed.data.document],
    )
    const localCustomer = localResult.rows[0]
    // Um cadastro iniciado pelo site continua sob análise até que a equipe informe o CODCLI.
    if (localCustomer?.registration_status === 'pending' && localCustomer.supabase_user_id) {
      return response.json({ found: true, pending: true })
    }

    const official = await fetchWinthorCustomerByDocument(parsed.data.document)
    if (!official) return response.json({ found: false, document: parsed.data.document, personType: parsed.data.personType })
    if (!official.email) {
      return response.json({ found: true, contactRequired: true })
    }
    // O cadastro no e-commerce só é criado quando o cliente define a senha do primeiro acesso.
    if (localCustomer?.supabase_user_id) {
      return response.json({ found: true, hasAccess: true })
    }
    const staffConflict = await pool.query(
      'SELECT id FROM staff_users WHERE LOWER(email)=LOWER($1) AND active=TRUE LIMIT 1',
      [official.email],
    )
    if (staffConflict.rows.length) {
      return response.status(409).json({ message: 'Este e-mail pertence a uma conta interna. Fale com a equipe Ômega para regularizar o acesso.' })
    }
    const conflictingCustomer = await pool.query(
      `SELECT external_id=$1 AS same_code FROM customers
       WHERE active=TRUE AND (external_id=$1 OR LOWER(email)=LOWER($2)) AND document<>$3
       ORDER BY (external_id=$1) DESC
       LIMIT 1`,
      [official.code, official.email, official.document],
    )
    if (conflictingCustomer.rows.length) {
      // Cada e-mail é o login de uma única conta: o e-mail do WinThor precisa ser exclusivo.
      return response.status(409).json({
        message: conflictingCustomer.rows[0].same_code
          ? 'Este CPF/CNPJ já está ligado a outra conta de acesso. Fale com a equipe Ômega.'
          : `O e-mail cadastrado (${maskEmail(official.email)}) já é usado por outro cliente no e-commerce. Fale com a equipe Ômega para corrigir o e-mail do seu cadastro.`,
      })
    }

    // Enquanto o primeiro acesso não é concluído (sem cadastro vinculado), um novo pedido
    // invalida os convites enviados para e-mails anteriores do mesmo CPF/CNPJ — por exemplo,
    // quando o e-mail do WinThor estava errado e foi corrigido.
    for (const invite of await findCustomerInvitesByDocument(official.document)) {
      if (String(invite.email || '').toLowerCase() === official.email.toLowerCase()) continue
      const linked = await pool.query('SELECT 1 FROM customers WHERE supabase_user_id=$1 LIMIT 1', [invite.id])
      if (!linked.rows.length) await removeSupabaseUser(invite.id)
    }

    const authUser = await findSupabaseUserByEmail(official.email)
    if (authUser) {
      if (authUser.user_metadata?.account_type === 'staff') {
        return response.status(409).json({ message: 'Este e-mail pertence a uma conta interna. Fale com a equipe Ômega para regularizar o acesso.' })
      }
      const linkedCustomer = await pool.query('SELECT id FROM customers WHERE supabase_user_id=$1 LIMIT 1', [authUser.id])
      if (linkedCustomer.rows.length) {
        return response.status(409).json({ message: 'Este CPF/CNPJ já está ligado a outra conta de acesso. Fale com a equipe Ômega.' })
      }
      // Conta de autenticação sem cadastro vinculado: um primeiro acesso anterior não foi
      // concluído. O convite só pode ser reenviado para contas ainda não confirmadas.
      if (authUser.email_confirmed_at) await removeSupabaseUser(authUser.id)
    }
    await inviteSupabaseUser(official.email, {
      account_type: 'customer', document: official.document, external_id: official.code,
    })
    return response.json({ found: true, accessEmailSent: true, maskedEmail: maskEmail(official.email) })
  } catch (error) {
    if (error instanceof OmegaApiError) return response.status(error.status).json({ message: error.message })
    if (error?.status) return response.status(error.status).json({ message: error.message })
    next(error)
  }
})

app.post('/api/customers', (_request, response) => response.status(410).json({
  message: 'Faça seu cadastro pela página de login da loja.',
}))

app.get('/api/orders', async (request, response, next) => {
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para consultar seus pedidos.' })
  try {
    return response.json({ orders: await listOrders('WHERE o.customer_id = $1', [request.customer.id]) })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/orders/history', async (request, response, next) => {
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para consultar seus pedidos.' })
  if (!Number.isSafeInteger(Number(request.customer.external_id)) || Number(request.customer.external_id) < 1) {
    return response.json({ orders: [], hasMore: false, nextOffset: 0 })
  }
  const offset = Number(request.query.offset || 0)
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) return response.status(400).json({ message: 'Página inválida.' })
  try {
    const history = await fetchWinthorOrderHistory(Number(request.customer.external_id), offset)
    const source = history.pedidos
    const numbers = source.map((order) => Number(order.numped)).filter(Number.isSafeInteger)
    const linked = numbers.length ? await pool.query(
      'SELECT winthor_order_number FROM orders WHERE customer_id=$1 AND winthor_order_number=ANY($2::bigint[])',
      [request.customer.id, numbers],
    ) : { rows: [] }
    const linkedNumbers = new Set(linked.rows.map((row) => Number(row.winthor_order_number)))
    const codes = [...new Set(source.flatMap((order) => order.itens || []).map((item) => Number(item.codigo)).filter(Number.isSafeInteger))]
    const catalog = codes.length ? await pool.query(
      `SELECT id,external_id,image_path,image_data IS NOT NULL AS image_uploaded,image_hidden,image_updated_at
       FROM products WHERE active=TRUE AND external_id=ANY($1::integer[])`, [codes],
    ) : { rows: [] }
    const images = new Map(catalog.rows.map((product) => [Number(product.external_id), product]))
    const orders = source.filter((order) => !linkedNumbers.has(Number(order.numped))).map((order) => {
      const number = Number(order.numped)
      const createdAt = winthorLocalTime(order.registradoEm) || new Date(0).toISOString()
      return {
        id: -number, number: String(number), status: customerOrderStatuses.has(order.status) ? order.status : 'analysis',
        winthorOrderNumber: number, winthorStatusCode: String(order.posicao || ''), winthorStatusLabel: String(order.statusReal || ''),
        statusUpdatedAt: null, deliveryDate: deliveryForecast(order.previsaoEntrega),
        releasedAt: winthorLocalTime(order.liberadoEm), invoicedAt: winthorLocalTime(order.faturadoEm),
        enteredAt: null, enteredBy: '', paymentPlan: String(order.planoPagamento || ''), total: Number(order.total || 0),
        coupon: null, notes: '', createdAt, updatedAt: createdAt, cancelledAt: winthorLocalTime(order.canceladoEm),
        cancelledBy: '', canCancel: false, origin: 'winthor',
        customer: { id: Number(request.customer.id), legalName: request.customer.legal_name, tradeName: request.customer.trade_name,
          document: request.customer.document, email: request.customer.email, phone: request.customer.phone },
        items: (order.itens || []).map((item, index) => {
          const product = images.get(Number(item.codigo))
          return { id: -(number * 1000 + index + 1), productId: product ? Number(product.id) : 0,
            code: Number(item.codigo), name: String(item.nome || `Produto ${item.codigo}`),
            image: product ? productImageUrl(product) : null, boxes: 0, units: Number(item.quantidade),
            unitsPerBox: 0, unitPrice: Number(item.precoUnitario), lineTotal: Number(item.total) }
        }),
      }
    })
    return response.json({ orders, hasMore: history.hasMore, nextOffset: offset + source.length })
  } catch (error) { return next(error) }
})

app.post('/api/orders/:id/cancel', async (request, response, next) => {
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para cancelar o pedido.' })
  const orderId = Number(request.params.id)
  if (!Number.isSafeInteger(orderId) || orderId < 1) return response.status(400).json({ message: 'Pedido inválido.' })
  try {
    await cancelOrder(orderId, { customerId: request.customer.id, cancelledBy: 'Cliente' })
    const orders = await listOrders('WHERE o.id = $1', [orderId])
    return response.json({ order: orders[0] })
  } catch (error) {
    if (error instanceof RequestError) return response.status(error.status).json({ message: error.message })
    return next(error)
  }
})

app.post('/api/staff/orders/:id/cancel', requireCommercialAccess, async (request, response, next) => {
  const orderId = Number(request.params.id)
  if (!Number.isSafeInteger(orderId) || orderId < 1) return response.status(400).json({ message: 'Pedido do e-commerce inválido.' })
  try {
    await cancelOrder(orderId, { cancelledBy: String(request.staff.name || 'Equipe Ômega').slice(0, 160) })
    const orders = await listOrders('WHERE o.id = $1', [orderId])
    return response.json({ order: orders[0] })
  } catch (error) {
    if (error instanceof RequestError) return response.status(error.status).json({ message: error.message })
    return next(error)
  }
})

app.get('/api/staff/customers', requireCustomerAccess, async (request, response, next) => {
  try {
    const status = request.query.status === 'approved' ? 'approved' : 'pending'
    const search = String(request.query.q || '').trim().slice(0, 120)
    const recent = Math.min(20, Math.max(0, Number(request.query.recent) || 0))
    const params = [status]
    let filter = ''
    if (status === 'approved' && search) {
      params.push(`%${search}%`, `%${digits(search)}%`)
      filter = ` AND (
        CONCAT_WS(' ',legal_name,trade_name,email,phone,address_line,address_number,address_complement,neighborhood,city,state) ILIKE $2
        OR ($3 <> '%%' AND (REGEXP_REPLACE(document,'[^0-9]','','g') LIKE $3
          OR COALESCE(external_id::text,'') LIKE $3))
      )`
    }
    const limit = status === 'approved' ? (search ? 30 : (recent || 5)) : 100
    params.push(limit)
    const result = await pool.query(
      `SELECT id, external_id, document, person_type, legal_name, trade_name, phone, email,
              postal_code, address_line, address_number, address_complement, neighborhood,
              city, state, sales_channel, registration_status, created_at, approved_at
       FROM customers
       WHERE active=TRUE AND registration_status=$1${filter}
       ORDER BY ${status === 'approved' ? 'approved_at DESC NULLS LAST, updated_at DESC' : 'created_at ASC'}
       LIMIT $${params.length}`,
      params,
    )
    return response.json({
      customers: result.rows.map((customer) => ({
        ...customerJson(customer),
        createdAt: customer.created_at,
        approvedAt: customer.approved_at,
      })),
    })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/staff/customers/:id/link-preview', requireCustomerAccess, async (request, response, next) => {
  try {
    const customerId = Number(request.params.id)
    if (!Number.isSafeInteger(customerId) || customerId < 1) {
      return response.status(400).json({ message: 'Cliente inválido.' })
    }
    const parsed = staffCustomerApproveSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const { official } = await prepareCustomerLink(customerId, parsed.data.externalId)
    return response.json({ customer: official })
  } catch (error) {
    if (error instanceof RequestError || error instanceof OmegaApiError) {
      return response.status(error.status).json({ message: error.message })
    }
    return next(error)
  }
})

app.post('/api/staff/customers', requireCustomerAccess, (_request, response) => response.status(410).json({
  message: 'Novos acessos devem ser iniciados pelo CPF/CNPJ na área do cliente e vinculados pela equipe após o cadastro comercial.',
}))

// Exclui cliente. Sem pedidos: remove o registro. Com pedidos: desativa e libera e-mail e CPF/CNPJ,
// preservando o histórico. Em ambos os casos o acesso no Supabase é removido.
app.delete('/api/staff/customers/:id', requireAdmin, async (request, response, next) => {
  const customerId = Number(request.params.id)
  if (!Number.isSafeInteger(customerId) || customerId < 1) return response.status(400).json({ message: 'Cliente inválido.' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const current = await client.query(
      'SELECT id, legal_name, trade_name, supabase_user_id FROM customers WHERE id=$1 AND active=TRUE FOR UPDATE',
      [customerId],
    )
    if (!current.rows.length) {
      await client.query('ROLLBACK')
      return response.status(404).json({ message: 'Cliente não encontrado.' })
    }
    const customer = current.rows[0]
    if (customer.supabase_user_id) await removeSupabaseUser(customer.supabase_user_id)
    const orders = await client.query('SELECT COUNT(*)::int AS count FROM orders WHERE customer_id=$1', [customerId])
    const orderCount = Number(orders.rows[0].count)
    if (orderCount === 0) {
      await client.query('DELETE FROM customers WHERE id=$1', [customerId])
    } else {
      await client.query('DELETE FROM sessions WHERE customer_id=$1', [customerId])
      await client.query('DELETE FROM customer_commercial_conditions WHERE customer_id=$1', [customerId])
      await client.query(
        `UPDATE customers SET active=FALSE, supabase_user_id=NULL, password_hash=NULL,
           email=$2, document=$3, updated_at=CURRENT_TIMESTAMP
         WHERE id=$1`,
        [customerId, `removido-${customerId}@cliente-removido.invalid`, `REM${customerId}`.slice(0, 14)],
      )
    }
    await client.query('COMMIT')
    return response.json({ removed: true, orderCount, name: customer.trade_name || customer.legal_name })
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    if (error instanceof Error && /acesso do cliente|não está configurada/.test(error.message)) {
      return response.status(502).json({ message: error.message })
    }
    return next(error)
  } finally {
    client.release()
  }
})

app.post('/api/staff/customers/:id/approve', requireCustomerAccess, async (request, response, next) => {
  try {
    const customerId = Number(request.params.id)
    if (!Number.isSafeInteger(customerId) || customerId < 1) {
      return response.status(400).json({ message: 'Cliente inválido.' })
    }
    const parsed = staffCustomerApproveSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const { current: linkedCustomer, official: winthorCustomer } = await prepareCustomerLink(
      customerId,
      parsed.data.externalId,
    )
    if (linkedCustomer.supabase_user_id) {
      const emailChanged = linkedCustomer.email.toLowerCase() !== winthorCustomer.email
      if (emailChanged) {
        const emailOwner = await findSupabaseUserByEmail(winthorCustomer.email)
        if (emailOwner && emailOwner.id !== linkedCustomer.supabase_user_id) {
          return response.status(409).json({ message: 'O e-mail oficial já pertence a outra conta de acesso.' })
        }
      }
      await updateSupabaseUser(linkedCustomer.supabase_user_id, {
        email: emailChanged ? winthorCustomer.email : undefined,
        metadata: { account_type: 'customer', document: winthorCustomer.document, external_id: winthorCustomer.code },
      })
    }
    const result = await pool.query(
      `UPDATE customers SET external_id=$2, document=$3, person_type=$4, legal_name=$5, trade_name=$6,
         phone=$7, email=$8, postal_code=$9, address_line=$10, address_number=$11,
         address_complement=$12, neighborhood=$13, city=$14, state=$15, sales_channel=$16,
         registration_status='approved', approved_at=CURRENT_TIMESTAMP,
         approved_by_staff_user_id=$17,
         source='erp',
         updated_at=CURRENT_TIMESTAMP
       WHERE id=$1 AND registration_status IN ('pending','approved')
       RETURNING id, external_id, document, person_type, legal_name, trade_name, phone, email,
                 postal_code, address_line, address_number, address_complement, neighborhood,
                 city, state, sales_channel, registration_status, approved_at`,
      [
        customerId, winthorCustomer.code, winthorCustomer.document, winthorCustomer.personType, winthorCustomer.name,
        winthorCustomer.tradeName, winthorCustomer.phone, winthorCustomer.email,
        winthorCustomer.postalCode, winthorCustomer.addressLine, winthorCustomer.addressNumber,
        winthorCustomer.addressComplement, winthorCustomer.neighborhood, winthorCustomer.city,
        winthorCustomer.state, winthorCustomer.salesChannel, request.staff.id,
      ],
    )
    if (linkedCustomer.external_id != null && Number(linkedCustomer.external_id) !== winthorCustomer.code) {
      await pool.query('DELETE FROM customer_commercial_conditions WHERE customer_id=$1', [customerId])
    }
    return response.json({
      customer: { ...customerJson(result.rows[0]), approvedAt: result.rows[0].approved_at },
      winthorCustomer,
      relinked: linkedCustomer.registration_status === 'approved',
    })
  } catch (error) {
    if (error instanceof RequestError || error instanceof OmegaApiError) return response.status(error.status).json({ message: error.message })
    if (error?.status) return response.status(error.status).json({ message: error.message })
    return next(error)
  }
})

app.get('/api/staff/orders', requireCommercialAccess, async (_request, response, next) => {
  try {
    return response.json({ orders: await listOrders() })
  } catch (error) {
    return next(error)
  }
})

// Indicacoes: vendedores com mais vendas pelo codigo de indicacao (sem cancelados e sem bonificacao).
function referralPeriodStart(value) {
  const days = { '30': 30, '90': 90, '365': 365 }[String(value || '')]
  return days ? new Date(Date.now() - days * 86_400_000) : null
}

app.get('/api/staff/referrals', requireCommercialAccess, async (request, response, next) => {
  try {
    const since = referralPeriodStart(request.query.period)
    const result = await pool.query(
      `SELECT o.referral_seller_code AS code, MAX(o.referral_seller_name) AS name,
              SUM(o.total) AS total, COUNT(*) AS orders, MAX(o.created_at) AS last_order_at
       FROM orders o
       WHERE o.referral_seller_code IS NOT NULL AND o.status <> 'cancelled' AND o.sale_type = 1
         ${since ? 'AND o.created_at >= $1' : ''}
       GROUP BY o.referral_seller_code
       ORDER BY SUM(o.total) DESC, COUNT(*) DESC`,
      since ? [since] : [],
    )
    return response.json({
      sellers: result.rows.map((row) => ({
        code: Number(row.code), name: formatPersonName(row.name), total: Number(row.total),
        orders: Number(row.orders), lastOrderAt: row.last_order_at,
      })),
    })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/staff/referrals/:code/orders', requireCommercialAccess, async (request, response, next) => {
  try {
    const code = Number(request.params.code)
    if (!Number.isSafeInteger(code) || code < 1) return response.status(400).json({ message: 'Vendedor inválido.' })
    const since = referralPeriodStart(request.query.period)
    const orders = await listOrders(
      `WHERE o.referral_seller_code = $1 AND o.sale_type = 1 ${since ? 'AND o.created_at >= $2' : ''}`,
      since ? [code, since] : [code],
      { limit: 30 },
    )
    return response.json({ orders })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/staff/abandoned-carts', requireTelevendasAccess, async (request, response, next) => {
  try {
    let customerCodes = null
    if (request.staff.role === 'TELEVENDAS') {
      if (request.staff.televendas_code == null) {
        return response.json({ carts: [], minimumIdleMinutes: 1440, scopeConfigured: false })
      }
      const scope = await televendasScope(request.staff.televendas_code)
      customerCodes = scope.customerCodes
      if (!customerCodes.length) {
        return response.json({ carts: [], minimumIdleMinutes: 1440, scopeConfigured: true })
      }
    }
    const scopeFilter = customerCodes == null ? '' : 'AND c.external_id=ANY($1::integer[])'
    const scopeParams = customerCodes == null ? [] : [customerCodes]
    const carts = await pool.query(
      `SELECT cc.customer_id,cc.updated_at,c.external_id,c.legal_name,c.trade_name,c.document,c.email,c.phone,
              c.postal_code,c.address_line,c.address_number,c.address_complement,c.neighborhood,c.city,c.state,
              ccc.price_region,ccc.payment_plans,ccc.restricted_supplier_ids,
              ccc.invoice_branch,ccc.is_contribution_exempt
       FROM customer_carts cc JOIN customers c ON c.id=cc.customer_id
       LEFT JOIN customer_commercial_conditions ccc ON ccc.customer_id=c.id
       WHERE cc.updated_at<=CURRENT_TIMESTAMP-INTERVAL '1 day' AND c.active=TRUE
         ${scopeFilter}
         AND EXISTS(SELECT 1 FROM customer_cart_items ci JOIN products p ON p.id=ci.product_id AND p.active=TRUE WHERE ci.customer_id=cc.customer_id)
       ORDER BY cc.updated_at DESC LIMIT 100`, scopeParams,
    )
    if (!carts.rows.length) return response.json({ carts: [], minimumIdleMinutes: 1440, scopeConfigured: true })
    const ids = carts.rows.map((cart) => Number(cart.customer_id))
    const items = await pool.query(
      `SELECT ci.customer_id,ci.quantity,p.id,p.external_id,p.name,p.supplier_id,p.image_path,
              p.image_data IS NOT NULL AS image_uploaded,p.image_hidden,p.image_updated_at,
              rp.price_1,rp.price_2,rp.price_3,rp.price_4,rp.price_5,rp.price_6,rp.price_7,
              pta.increase_percent AS tax_increase_percent
       FROM customer_cart_items ci JOIN products p ON p.id=ci.product_id AND p.active=TRUE
       JOIN customers c ON c.id=ci.customer_id
       LEFT JOIN customer_commercial_conditions ccc ON ccc.customer_id=c.id
       LEFT JOIN region_prices rp ON rp.product_id=p.id AND rp.region=ccc.price_region
       LEFT JOIN product_tax_adjustments pta ON pta.product_id=p.id AND pta.branch=ccc.invoice_branch AND pta.destination_state=UPPER(c.state)
       WHERE ci.customer_id=ANY($1::bigint[]) ORDER BY ci.customer_id,ci.created_at`, [ids],
    )
    const grouped = new Map()
    for (const item of items.rows) {
      const id = Number(item.customer_id)
      if (!grouped.has(id)) grouped.set(id, [])
      grouped.get(id).push(item)
    }
    const output = carts.rows.map((cart) => {
      const plans = sellablePlans(cart.payment_plans)
      const tables = [...new Set(plans.map((plan) => priceTableOf(plan.priceTable)))]
      const cartPricing = { isContributionExempt: Boolean(cart.is_contribution_exempt) }
      const restricted = new Set((cart.restricted_supplier_ids || []).map(Number))
      const visible = (grouped.get(Number(cart.customer_id)) || []).filter((item) => !restricted.has(Number(item.supplier_id)))
      let subtotal = 0
      let pricesAvailable = true
      const cartItems = visible.map((item) => {
        const unitPrice = lowestPlanPrice(item, tables, cartPricing)
        if (unitPrice == null) pricesAvailable = false
        else subtotal += unitPrice * Number(item.quantity)
        return { code: Number(item.external_id), name: item.name, quantity: Number(item.quantity), unitPrice,
          lineTotal: unitPrice == null ? null : money2(unitPrice * Number(item.quantity)), image: productImageUrl(item) }
      })
      return { customerId: Number(cart.customer_id), customerCode: cart.external_id == null ? null : Number(cart.external_id),
        name: cart.trade_name || cart.legal_name, legalName: cart.legal_name, document: cart.document,
        email: cart.email, phone: cart.phone, postalCode: cart.postal_code, addressLine: cart.address_line,
        addressNumber: cart.address_number, addressComplement: cart.address_complement,
        neighborhood: cart.neighborhood, city: cart.city, state: cart.state, updatedAt: cart.updated_at,
        items: cartItems, subtotal: pricesAvailable ? money2(subtotal) : null }
    }).filter((cart) => cart.items.length)
    return response.json({ carts: output, minimumIdleMinutes: 1440, scopeConfigured: true })
  } catch (error) {
    if (error instanceof RequestError || error instanceof OmegaApiError) return response.status(error.status).json({ message: error.message })
    return next(error)
  }
})

// Grava o NUMPED no pedido do e-commerce depois de confirmar o pedido no WinThor.
// Retorna false quando o pedido do e-commerce nao existe mais ou foi cancelado.
async function linkOrderToWinthor(orderId, winthorOrderNumber, staffId) {
  const statuses = await fetchWinthorOrderStatuses([winthorOrderNumber])
  const winthorStatus = statuses.get(winthorOrderNumber)
  if (!winthorStatus) throw new RequestError('Número do pedido não encontrado no sistema comercial.', 404)
  const linkClient = await pool.connect()
  let result
  try {
    await linkClient.query('BEGIN')
    const previous = await linkClient.query('SELECT status FROM orders WHERE id=$1 FOR UPDATE', [orderId])
    result = await linkClient.query(
      `UPDATE orders SET winthor_order_number=$2, status=$3,
         winthor_status_code=$4, winthor_status_label=$5,
         winthor_status_checked_at=CURRENT_TIMESTAMP, winthor_delivery_date=$7::date,
         winthor_released_at=$8::timestamptz, winthor_invoiced_at=$9::timestamptz,
         winthor_entered_by_staff_user_id=$6,
         winthor_entered_at=CURRENT_TIMESTAMP,
         updated_at=CURRENT_TIMESTAMP
       WHERE id=$1 AND status <> 'cancelled' RETURNING id`,
      [orderId, winthorOrderNumber, winthorStatus.status || 'analysis', winthorStatus.code, winthorStatus.label, staffId,
        winthorStatus.deliveryDate, winthorStatus.releasedAt, winthorStatus.invoicedAt],
    )
    if (result.rows.length && isForwardStage(previous.rows[0]?.status, winthorStatus.status || 'analysis')) {
      await queueOrderStage(linkClient, orderId, winthorStatus.status)
    }
    await linkClient.query('COMMIT')
  } catch (error) {
    await linkClient.query('ROLLBACK')
    throw error
  } finally { linkClient.release() }
  return result.rows.length > 0
}

const BONUS_PLAN_CODE = Number(process.env.OMEGA_BONUS_PLAN_CODE) || 8

// Monta o pedido no formato da rota /v1/winthor/pedidos/enviar da API Omega.
// O preco vai com o acrescimo tributario dos clientes isentos e com o cupom rateado entre os itens;
// a API confere tudo de novo no WinThor antes de gravar.
async function buildWinthorSendRequest(orderId) {
  const orderResult = await pool.query(
    `SELECT o.id, o.status, o.winthor_order_number, o.payment_plan, o.charging_code, o.stock_branch, o.sale_type,
            o.referral_seller_code, po.winthor_seller_code AS parent_seller_code,
            po.winthor_order_number AS parent_winthor_order_number,
            c.external_id, cc.invoice_branch, COALESCE(oc.discount_amount, 0) AS coupon_discount
     FROM orders o
     JOIN customers c ON c.id=o.customer_id
     LEFT JOIN customer_commercial_conditions cc ON cc.customer_id=o.customer_id
     LEFT JOIN orders po ON po.id=o.parent_order_id
     LEFT JOIN order_coupons oc ON oc.order_id=o.id
     WHERE o.id=$1`,
    [orderId],
  )
  const order = orderResult.rows[0]
  if (!order) throw new RequestError('Pedido do e-commerce não encontrado.', 404)
  if (order.status !== 'analysis' || order.winthor_order_number != null) {
    throw new RequestError('Só pedidos em análise e sem NUMPED podem ser enviados.', 409)
  }
  if (order.external_id == null) throw new RequestError('O cliente deste pedido não tem código no WinThor.', 409)
  const isBonus = Number(order.sale_type) === 5
  if (isBonus && order.parent_winthor_order_number == null) {
    throw new RequestError('Envie primeiro o pedido de origem desta bonificação.', 409)
  }
  if (!isBonus && (!order.charging_code || !/^\d+$/.test(String(order.payment_plan)))) {
    throw new RequestError('Pedido anterior às regras de envio automático: libere digitando o NUMPED.', 409)
  }
  const items = await pool.query(
    `SELECT p.external_id, oi.units, oi.line_total, oi.tax_increase_percent,
            COALESCE(cod.amount,0) AS cashback_discount
     FROM order_items oi JOIN products p ON p.id=oi.product_id
     LEFT JOIN cashback_order_discounts cod ON cod.order_item_id=oi.id
     WHERE oi.order_id=$1 ORDER BY oi.id`,
    [orderId],
  )
  if (!items.rows.length) throw new RequestError('Pedido sem itens.', 409)
  const subtotal = items.rows.reduce((sum, item) => sum + Number(item.line_total), 0)
  const couponDiscount = Number(order.coupon_discount) || 0
  let couponLeft = couponDiscount
  const requestItems = items.rows.map((item, index) => {
    if (isBonus) return { productId: Number(item.external_id), quantity: Number(item.units), sellPrice: '0' }
    // Cupom rateado proporcionalmente; o ultimo item recebe a sobra do arredondamento.
    const lineTotal = Number(item.line_total)
    const share = index === items.rows.length - 1 ? couponLeft : money2(couponDiscount * lineTotal / (subtotal || 1))
    couponLeft = money2(couponLeft - share)
    // O preco vai COM o acrescimo de cliente isento: pela API o WinThor nao o aplica sozinho
    // (so na digitacao pela rotina 316). A API Omega confere contra a tabela com acrescimo.
    const unitPrice = (lineTotal - share - Number(item.cashback_discount || 0)) / Number(item.units)
    return { productId: Number(item.external_id), quantity: Number(item.units), sellPrice: unitPrice.toFixed(6) }
  })
  const stockBranch = String(order.stock_branch || 1)
  // Vendedor: a bonificacao segue o vendedor que a venda recebeu; a venda usa a indicacao, se houver.
  // Sem vendedor pedido, a API Omega usa o CODUSUR1 do cliente (ou o vendedor padrao, se ele estiver bloqueado).
  const preferredSeller = isBonus ? order.parent_seller_code : order.referral_seller_code
  return {
    ...(preferredSeller == null ? {} : { preferredSeller: Number(preferredSeller) }),
    hubId: `ECOMMERCE-${order.id}`,
    customerId: Number(order.external_id),
    branchId: String([1, 3].includes(Number(order.invoice_branch)) ? order.invoice_branch : stockBranch),
    warehouseBranchId: stockBranch,
    saleType: isBonus ? 5 : 1,
    paymentPlanId: isBonus ? BONUS_PLAN_CODE : Number(order.payment_plan),
    chargingId: isBonus ? 'BNF' : order.charging_code,
    observation: `ECOM ${order.id}`.slice(0, 25),
    items: requestItems,
  }
}

async function postOrderToOmega(body) {
  return postOmegaOrderAction('/v1/winthor/pedidos/enviar', body)
}

async function postOmegaOrderAction(path, body) {
  const config = omegaApiConfig()
  const orderKey = String(process.env.OMEGA_ORDER_API_KEY || '').trim()
  if (!config || orderKey.length < 32) throw new RequestError('O envio de pedidos ao WinThor não está configurado.', 503)
  let response
  try {
    response = await fetch(`${config.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Order-API-Key': orderKey, 'X-Client-Name': 'omega-ecommerce' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(150_000),
    })
  } catch {
    throw new RequestError('Não foi possível falar com o WinThor agora. Confira o pedido antes de tentar de novo.', 503)
  }
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const detail = typeof data.detail === 'string' ? data.detail
      : Array.isArray(data.detail) ? data.detail.map((item) => item.msg).join('; ') : ''
    throw new RequestError(detail || 'O WinThor recusou a operação.', response.status >= 500 ? 502 : response.status === 409 ? 409 : 422)
  }
  return data
}

// Envia um pedido (e, se for o pedido pago, a bonificacao ligada a ele) e grava o NUMPED.
async function sendOrderToWinthor(orderId, staffId) {
  const claim = await pool.query(
    `UPDATE orders SET winthor_send_status='sending', winthor_send_error=NULL, winthor_send_started_at=CURRENT_TIMESTAMP
     WHERE id=$1 AND status='analysis' AND winthor_order_number IS NULL
       AND (winthor_send_status IS DISTINCT FROM 'sending' OR winthor_send_started_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes')
     RETURNING id`,
    [orderId],
  )
  if (!claim.rows.length) throw new RequestError('Este pedido já está sendo enviado ou não pode mais ser enviado.', 409)
  try {
    await resolvePendingOrderReferral(orderId, pool, lookupReferralSeller)
    const body = await buildWinthorSendRequest(orderId)
    const sent = await postOrderToOmega(body)
    const numped = Number(sent.numped)
    if (!Number.isSafeInteger(numped) || numped < 1) throw new RequestError('O WinThor não devolveu o número do pedido.', 502)
    await linkOrderToWinthor(orderId, numped, staffId)
    const sellerCode = Number(sent.seller)
    await pool.query(
      `UPDATE orders SET winthor_send_status='sent', winthor_send_error=NULL, winthor_retry_at=NULL,
         winthor_seller_code=COALESCE($2, winthor_seller_code), winthor_seller_reason=COALESCE($3, winthor_seller_reason)
       WHERE id=$1`,
      [orderId, Number.isSafeInteger(sellerCode) && sellerCode > 0 ? sellerCode : null,
        typeof sent.sellerReason === 'string' ? sent.sellerReason.slice(0, 40) : null],
    )
    return numped
  } catch (error) {
    const message = error instanceof RequestError || error instanceof OmegaApiError ? error.message : 'Falha inesperada no envio.'
    const retryable = (error instanceof RequestError || error instanceof OmegaApiError)
      && [502, 503, 504].includes(error.status)
    await pool.query(
      `UPDATE orders SET winthor_send_status='error', winthor_send_error=$2,
         winthor_retry_at=CASE WHEN $3::boolean THEN CURRENT_TIMESTAMP + INTERVAL '2 minutes' ELSE NULL END
       WHERE id=$1`,
      [orderId, message.slice(0, 500), retryable],
    )
    throw error
  }
}

// Envio automatico logo apos o fechamento do pedido: primeiro o pedido pago, depois a bonificacao.
// Falhas ficam registradas no pedido (winthor_send_status='error') para a gestao informar o NUMPED.
function autoSendOrderToWinthor(orderId) {
  setImmediate(async () => {
    try {
      await sendOrderToWinthor(orderId, null)
      const bonus = await pool.query(
        `SELECT id FROM orders WHERE parent_order_id=$1 AND status='analysis' AND winthor_order_number IS NULL`, [orderId],
      )
      for (const row of bonus.rows) await sendOrderToWinthor(Number(row.id), null).catch(() => undefined)
    } catch (error) {
      console.warn(`[pedidos] envio automatico do pedido ${orderId} ao WinThor falhou: ${error instanceof Error ? error.message : error}`)
    }
  })
}

function startOrderSendRetryWorker() {
  let running = false
  const retry = async () => {
    if (running) return
    running = true
    try {
      const pending = await pool.query(
        `SELECT o.id FROM orders o
         LEFT JOIN orders parent ON parent.id=o.parent_order_id
         WHERE o.status='analysis' AND o.winthor_order_number IS NULL
           AND o.winthor_retry_at <= CURRENT_TIMESTAMP
           AND (o.winthor_send_status IS DISTINCT FROM 'sending'
                OR o.winthor_send_started_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes')
           AND (o.parent_order_id IS NULL OR parent.winthor_order_number IS NOT NULL)
         ORDER BY o.winthor_retry_at, o.id LIMIT 10`,
      )
      for (const order of pending.rows) {
        await sendOrderToWinthor(Number(order.id), null).catch((error) => {
          console.warn(`[pedidos] nova tentativa do pedido ${order.id} falhou: ${error.message}`)
        })
      }
    } catch (error) {
      console.warn('[pedidos] verificação de reenvio adiada:', error.message)
    } finally {
      running = false
    }
  }
  setInterval(retry, 60_000).unref()
  retry()
}

app.put('/api/staff/orders/:id/winthor', requireCommercialAccess, async (request, response, next) => {
  try {
    const orderId = Number(request.params.id)
    if (!Number.isSafeInteger(orderId) || orderId < 1) return response.status(400).json({ message: 'Pedido do e-commerce inválido.' })
    const parsed = staffOrderLinkSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const winthorOrderNumber = parsed.data.winthorOrderNumber
    const statuses = await fetchWinthorOrderStatuses([winthorOrderNumber])
    const winthorStatus = statuses.get(winthorOrderNumber)
    if (!winthorStatus) return response.status(404).json({ message: 'Número do pedido não encontrado no sistema comercial.' })
    const linkClient = await pool.connect()
    let result
    try {
      await linkClient.query('BEGIN')
      const previous = await linkClient.query('SELECT status FROM orders WHERE id=$1 FOR UPDATE', [orderId])
      result = await linkClient.query(
      `UPDATE orders SET winthor_order_number=$2, status=$3,
         winthor_status_code=$4, winthor_status_label=$5,
         winthor_status_checked_at=CURRENT_TIMESTAMP, winthor_delivery_date=$7::date,
         winthor_released_at=$8::timestamptz, winthor_invoiced_at=$9::timestamptz,
         winthor_entered_by_staff_user_id=$6,
         winthor_entered_at=CURRENT_TIMESTAMP,
         updated_at=CURRENT_TIMESTAMP
       WHERE id=$1 AND status <> 'cancelled' RETURNING id`,
      [orderId, winthorOrderNumber, winthorStatus.status || 'analysis', winthorStatus.code, winthorStatus.label, request.staff.id,
        winthorStatus.deliveryDate, winthorStatus.releasedAt, winthorStatus.invoicedAt],
      )
      if (result.rows.length && isForwardStage(previous.rows[0]?.status, winthorStatus.status || 'analysis')) {
        await queueOrderStage(linkClient, orderId, winthorStatus.status)
      }
      await linkClient.query('COMMIT')
    } catch (error) {
      await linkClient.query('ROLLBACK')
      throw error
    } finally { linkClient.release() }
    if (!result.rows.length) {
      const exists = await pool.query('SELECT 1 FROM orders WHERE id=$1', [orderId])
      return exists.rows.length
        ? response.status(409).json({ message: 'Este pedido foi cancelado e não pode mais ser vinculado.' })
        : response.status(404).json({ message: 'Pedido do e-commerce não encontrado.' })
    }
    const orders = await listOrders('WHERE o.id = $1', [orderId])
    return response.json({ order: orders[0] })
  } catch (error) {
    if (error?.code === '23505') return response.status(409).json({ message: 'Este NUMPED já está vinculado a outro pedido do e-commerce.' })
    if (error instanceof OmegaApiError) return response.status(error.status).json({ message: error.message })
    return next(error)
  }
})

app.get('/api/staff/users', requireAdmin, async (_request, response, next) => {
  try {
    const result = await pool.query(
      'SELECT id, name, email, role, televendas_code, active, created_at FROM staff_users ORDER BY name',
    )
    return response.json({ users: result.rows.map((user) => ({
      ...staffJson(user), active: user.active, createdAt: user.created_at,
    })) })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/staff/users', requireAdmin, async (request, response, next) => {
  try {
    const parsed = staffUserSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const user = parsed.data
    const customerOwner = await pool.query(
      'SELECT id FROM customers WHERE LOWER(email)=LOWER($1) AND active=TRUE LIMIT 1',
      [user.email],
    )
    if (customerOwner.rows.length) {
      return response.status(409).json({ message: 'Este e-mail já pertence a uma conta de cliente e não pode ser usado na gestão.' })
    }
    const authOwner = await findSupabaseUserByEmail(user.email)
    if (authOwner) {
      return response.status(409).json({ message: 'Este e-mail já possui uma conta de autenticação e não pode ser usado na gestão.' })
    }
    if (user.role === 'TELEVENDAS') await televendasScope(user.televendasCode, { refresh: true })
    const result = await pool.query(
      `INSERT INTO staff_users (name, email, password_hash, role, televendas_code)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (email) DO NOTHING
       RETURNING id, name, email, role, televendas_code, active, created_at`,
      [user.name, user.email, hashPassword(user.password), user.role, user.role === 'TELEVENDAS' ? user.televendasCode : null],
    )
    if (!result.rows.length) return response.status(409).json({ message: 'Já existe um usuário com este e-mail.' })
    return response.status(201).json({ user: { ...staffJson(result.rows[0]), active: true, createdAt: result.rows[0].created_at } })
  } catch (error) {
    return next(error)
  }
})

app.put('/api/staff/users/:id/televendas-code', requireAdmin, async (request, response, next) => {
  try {
    const userId = Number(request.params.id)
    if (!Number.isSafeInteger(userId) || userId < 1) return response.status(400).json({ message: 'Usuário inválido.' })
    const parsed = staffTelevendasCodeSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const scope = await televendasScope(parsed.data.televendasCode, { refresh: true })
    const result = await pool.query(
      `UPDATE staff_users
          SET televendas_code=$2,updated_at=CURRENT_TIMESTAMP
        WHERE id=$1 AND role='TELEVENDAS'
        RETURNING id,name,email,role,televendas_code,active,created_at`,
      [userId, parsed.data.televendasCode],
    )
    if (!result.rows.length) return response.status(404).json({ message: 'Usuário de televendas não encontrado.' })
    return response.json({
      user: { ...staffJson(result.rows[0]), active: result.rows[0].active, createdAt: result.rows[0].created_at },
      sellerCodes: scope.sellerCodes,
    })
  } catch (error) {
    if (error instanceof RequestError || error instanceof OmegaApiError) return response.status(error.status).json({ message: error.message })
    return next(error)
  }
})

app.all(/^\/api\/staff\/categories(?:\/.*)?$/, requireStaff, (_request, response) => (
  response.status(410).json({ message: 'As categorias manuais foram desativadas. Use os departamentos e seções disponíveis no catálogo.' })
))

app.get('/api/staff/categories', requireMarketingAccess, async (_request, response, next) => {
  try {
    const categoriesResult = await pool.query(
      `SELECT id, name, position, active, created_at, updated_at
       FROM catalog_categories ORDER BY position, name`,
    )
    const assignmentsResult = await pool.query(
      `SELECT pc.category_id, pc.product_id
       FROM product_categories pc JOIN products p ON p.id=pc.product_id
       WHERE p.active=TRUE ORDER BY pc.product_id`,
    )
    const productMap = new Map()
    for (const item of assignmentsResult.rows) {
      const ids = productMap.get(Number(item.category_id)) || []
      ids.push(Number(item.product_id))
      productMap.set(Number(item.category_id), ids)
    }
    return response.json({ categories: categoriesResult.rows.map((category) => ({
      id: Number(category.id), name: category.name, position: Number(category.position),
      active: category.active, productIds: productMap.get(Number(category.id)) || [],
    })) })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/staff/categories', requireMarketingAccess, async (request, response, next) => {
  try {
    const parsed = categorySchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const duplicate = await pool.query('SELECT id FROM catalog_categories WHERE LOWER(name)=LOWER($1) LIMIT 1', [parsed.data.name])
    if (duplicate.rows.length) return response.status(409).json({ message: 'Já existe uma categoria com este nome.' })
    const positionResult = await pool.query('SELECT COALESCE(MAX(position),0)+1 AS position FROM catalog_categories')
    const position = parsed.data.position || Number(positionResult.rows[0].position)
    const result = await pool.query(
      `INSERT INTO catalog_categories (name,position,created_by)
       VALUES ($1,$2,$3) RETURNING id,name,position,active`,
      [parsed.data.name, position, request.staff.id],
    )
    return response.status(201).json({ category: { ...result.rows[0], id: Number(result.rows[0].id), productIds: [] } })
  } catch (error) {
    return next(error)
  }
})

app.delete('/api/staff/categories/:id', requireMarketingAccess, async (request, response, next) => {
  try {
    const result = await pool.query('DELETE FROM catalog_categories WHERE id=$1 RETURNING id', [request.params.id])
    if (!result.rows.length) return response.status(404).json({ message: 'Categoria não encontrada.' })
    return response.status(204).end()
  } catch (error) {
    return next(error)
  }
})

app.put('/api/staff/categories/:id/products', requireMarketingAccess, async (request, response, next) => {
  const parsed = categoryProductsSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
  const productIds = [...new Set(parsed.data.productIds)]
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const category = await client.query('SELECT id FROM catalog_categories WHERE id=$1 FOR UPDATE', [request.params.id])
    if (!category.rows.length) {
      await client.query('ROLLBACK')
      return response.status(404).json({ message: 'Categoria não encontrada.' })
    }
    await client.query('DELETE FROM product_categories WHERE category_id=$1', [request.params.id])
    if (productIds.length) {
      const placeholders = productIds.map((_, index) => `$${index + 3}`).join(',')
      await client.query(
        `INSERT INTO product_categories (product_id,category_id,assigned_by)
         SELECT id,$1::bigint,$2::bigint FROM products WHERE active=TRUE AND id IN (${placeholders})`,
        [request.params.id, request.staff.id, ...productIds],
      )
    }
    await client.query('UPDATE catalog_categories SET updated_at=CURRENT_TIMESTAMP WHERE id=$1', [request.params.id])
    await client.query('COMMIT')
    return response.json({ saved: true, productCount: productIds.length })
  } catch (error) {
    await client.query('ROLLBACK')
    return next(error)
  } finally {
    client.release()
  }
})

app.get('/api/staff/featured-products', requireMarketingAccess, async (_request, response, next) => {
  try {
    const result = await pool.query('SELECT fp.product_id FROM site_featured_products fp JOIN products p ON p.id=fp.product_id AND p.active=TRUE ORDER BY fp.position')
    return response.json({ productIds: result.rows.map((row) => Number(row.product_id)) })
  } catch (error) { return next(error) }
})

app.put('/api/staff/featured-products', requireMarketingAccess, async (request, response, next) => {
  const productIds = request.body?.productIds
  if (!Array.isArray(productIds) || productIds.length > 30 || new Set(productIds).size !== productIds.length ||
      !productIds.every((id) => Number.isSafeInteger(id) && id > 0)) {
    return response.status(400).json({ message: 'Selecione até 30 produtos distintos.' })
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (process.env.DATABASE_URL) await client.query('SELECT pg_advisory_xact_lock(74321855)')
    if (productIds.length) {
      const found = await client.query('SELECT id FROM products WHERE active=TRUE AND id=ANY($1::integer[])', [productIds])
      if (found.rows.length !== productIds.length) {
        await client.query('ROLLBACK')
        return response.status(400).json({ message: 'Um dos produtos selecionados não está disponível no catálogo.' })
      }
    }
    await client.query('DELETE FROM site_featured_products')
    for (let index = 0; index < productIds.length; index++) {
      await client.query('INSERT INTO site_featured_products(position,product_id) VALUES ($1,$2)', [index + 1, productIds[index]])
    }
    await client.query('COMMIT')
    return response.json({ productIds })
  } catch (error) {
    await client.query('ROLLBACK')
    return next(error)
  } finally { client.release() }
})

app.get('/api/staff/catalog-products', requireMarketingAccess, async (request, response, next) => {
  try {
    const search = String(request.query.search || '').trim()
    const supplierId = Number(request.query.supplierId || 0)
    const params = []
    const conditions = ['p.active=TRUE']
    if (supplierId > 0) {
      params.push(supplierId)
      conditions.push(`p.supplier_id=$${params.length}`)
    }
    if (search) {
      const tokens = search.split(/[\s,;]+/).filter(Boolean).slice(0, 8)
      for (const token of tokens) {
        params.push(`%${token}%`)
        conditions.push(`(p.name ILIKE $${params.length} OR p.brand ILIKE $${params.length} OR p.external_id::text ILIKE $${params.length} OR COALESCE(p.ean,'') ILIKE $${params.length})`)
      }
    }
    const result = await pool.query(
      `SELECT p.id,p.external_id,p.supplier_id,p.section_code,p.brand,p.name,p.package,p.units_per_box,p.sales_multiple,p.sales_multiple_branch_1,p.image_path,
              p.image_data IS NOT NULL AS image_uploaded,p.image_hidden,p.image_updated_at
       FROM products p WHERE ${conditions.join(' AND ')}
       ORDER BY (p.image_hidden=FALSE AND (p.image_data IS NOT NULL OR p.image_path IS NOT NULL)) DESC,p.brand,p.name LIMIT 20000`,
      params,
    )
    const suppliersResult = await pool.query(
      `SELECT supplier_id,MIN(brand) AS name,COUNT(*)::int AS product_count
       FROM products WHERE active=TRUE AND supplier_id IS NOT NULL
       GROUP BY supplier_id ORDER BY MIN(brand)`,
    )
    const logos = await supplierLogoMap()
    return response.json({
      products: result.rows.map((product) => ({
        id: Number(product.id), code: Number(product.external_id), supplierId: Number(product.supplier_id),
        brand: product.brand, name: product.name, package: product.package,
        unitsPerBox: Number(product.units_per_box), salesMultiple: Number(product.sales_multiple),
        salesMultipleBranch1: Number(product.sales_multiple_branch_1 || product.sales_multiple || 1), sectionCode: Number(product.section_code || 0),
        image: productImageUrl(product),
      })),
      suppliers: suppliersResult.rows.map((supplier) => ({
        id: Number(supplier.supplier_id), name: supplier.name, productCount: Number(supplier.product_count),
        logo: logos.get(Number(supplier.supplier_id)) || null,
      })),
    })
  } catch (error) {
    return next(error)
  }
})

app.put('/api/staff/products/:id/image', requireMarketingAccess, async (request, response, next) => {
  try {
    let image
    try { image = decodeProductImage(request.body?.imageDataUrl) } catch (error) {
      return response.status(400).json({ message: error.message })
    }
    const result = await pool.query(
      `UPDATE products SET image_data=$1,image_mime=$2,image_path=NULL,image_hidden=FALSE,
         image_updated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
       WHERE id=$3 AND active=TRUE
         AND ($4=FALSE OR image_hidden=TRUE OR (image_data IS NULL AND image_path IS NULL))
       RETURNING id,image_updated_at`,
      [image.data, image.mime, request.params.id, request.body?.onlyMissing === true],
    )
    if (!result.rows.length && request.body?.onlyMissing === true) {
      const existing = await pool.query('SELECT id FROM products WHERE id=$1 AND active=TRUE', [request.params.id])
      if (existing.rows.length) return response.json({ skipped: true })
    }
    if (!result.rows.length) return response.status(404).json({ message: 'Produto não encontrado ou inativo.' })
    const version = new Date(result.rows[0].image_updated_at).getTime()
    return response.json({ image: `/api/products/${result.rows[0].id}/image?v=${version}` })
  } catch (error) {
    return next(error)
  }
})

app.delete('/api/staff/products/:id/image', requireMarketingAccess, async (request, response, next) => {
  try {
    const result = await pool.query(
      `UPDATE products SET image_data=NULL,image_mime=NULL,image_path=NULL,image_hidden=TRUE,
         image_updated_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
       WHERE id=$1 AND active=TRUE RETURNING id`,
      [request.params.id],
    )
    if (!result.rows.length) return response.status(404).json({ message: 'Produto não encontrado ou inativo.' })
    return response.json({ deleted: true })
  } catch (error) {
    return next(error)
  }
})

app.get('/api/staff/banners', requireMarketingAccess, async (_request, response, next) => {
  try {
    const result = await pool.query(
      `SELECT b.id, b.title, b.alt_text, b.image_path, b.image_data IS NOT NULL AS uploaded,
              b.mobile_image_path, b.mobile_image_data IS NOT NULL AS mobile_uploaded,
              b.target_url, b.section_code, b.destination_type, b.destination_values, b.navigation_path,
              b.position, b.active, b.placement,
              b.starts_at, b.ends_at, b.updated_at,
              tx.section_name, tx.department_code, tx.department_name
       FROM banners b
       LEFT JOIN (
         SELECT section_code, MIN(section) AS section_name,
                MIN(department_code) AS department_code, MIN(department) AS department_name
         FROM products
         WHERE active=TRUE AND section_code IS NOT NULL
         GROUP BY section_code
       ) tx ON tx.section_code=b.section_code
       ORDER BY b.position, b.id`,
    )
    return response.json({ banners: result.rows.map((banner) => ({
      id: Number(banner.id), title: banner.title, altText: banner.alt_text,
      imageUrl: banner.uploaded ? `/api/banners/${banner.id}/image?v=${new Date(banner.updated_at).getTime()}` : banner.image_path,
      mobileImageUrl: banner.mobile_uploaded
        ? `/api/banners/${banner.id}/mobile-image?v=${new Date(banner.updated_at).getTime()}`
        : (banner.mobile_image_path || (banner.uploaded ? `/api/banners/${banner.id}/image?v=${new Date(banner.updated_at).getTime()}` : banner.image_path)),
      targetUrl: banner.target_url, position: Number(banner.position), active: banner.active, placement: banner.placement,
      sectionCode: banner.section_code === null ? null : Number(banner.section_code),
      destinationType: banner.destination_type,
      destinationValues: Array.isArray(banner.destination_values) ? banner.destination_values.map(Number) : [],
      navigationPath: banner.navigation_path,
      sectionName: banner.section_name || '', departmentCode: banner.department_code === null ? null : Number(banner.department_code),
      departmentName: banner.department_name || '',
      startsAt: banner.starts_at, endsAt: banner.ends_at,
    })) })
  } catch (error) {
    return next(error)
  }
})

function couponJson(row) {
  return {
    id: Number(row.id), code: row.code, description: row.description,
    discountType: row.discount_type, discountValue: Number(row.discount_value),
    maxUses: row.max_uses == null ? null : Number(row.max_uses),
    maxUsesPerCustomer: row.max_uses_per_customer == null ? null : Number(row.max_uses_per_customer),
    firstOrderOnly: Boolean(row.first_order_only), excludeNetworkCustomers: Boolean(row.exclude_network_customers),
    scopeType: row.scope_type, targetValues: (row.target_values || row.targets || []).map(Number),
    active: Boolean(row.active), startsAt: row.starts_at || null, endsAt: row.ends_at || null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

app.get('/api/staff/coupons', requireCommercialAccess, async (_request, response, next) => {
  try {
    const [result, targets] = await Promise.all([
      pool.query('SELECT * FROM coupons ORDER BY active DESC,updated_at DESC,code'),
      pool.query('SELECT coupon_id,target_value FROM coupon_targets ORDER BY target_value'),
    ])
    const targetsByCoupon = new Map()
    for (const target of targets.rows) targetsByCoupon.set(Number(target.coupon_id), [...(targetsByCoupon.get(Number(target.coupon_id)) || []), Number(target.target_value)])
    return response.json({ coupons: result.rows.map((row) => couponJson({ ...row, target_values: targetsByCoupon.get(Number(row.id)) || [] })) })
  } catch (error) { return next(error) }
})

async function saveCoupon(request, response, next) {
  const parsed = couponSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
  const content = parsed.data
  const couponId = request.params.id ? Number(request.params.id) : null
  if (couponId !== null && (!Number.isSafeInteger(couponId) || couponId < 1)) return response.status(400).json({ message: 'Cupom inválido.' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const uniqueTargets = [...new Set(content.targetValues)]
    if (content.scopeType !== 'order') {
      const column = content.scopeType === 'products' ? 'external_id' : content.scopeType === 'suppliers' ? 'supplier_id' : 'section_code'
      const validTargets = await client.query(`SELECT DISTINCT ${column} AS value FROM products WHERE active=TRUE AND ${column}=ANY($1::integer[])`, [postgresIntegerArray(uniqueTargets)])
      if (validTargets.rows.length !== uniqueTargets.length) throw new RequestError('Um ou mais itens selecionados não estão disponíveis no catálogo ativo.')
    }
    const values = [content.code, content.description, content.discountType, content.discountValue, content.scopeType, content.active, content.startsAt || null, content.endsAt || null, content.maxUses, content.maxUsesPerCustomer, content.firstOrderOnly, content.excludeNetworkCustomers]
    const saved = couponId === null
      ? await client.query(
        `INSERT INTO coupons (code,description,discount_type,discount_value,scope_type,active,starts_at,ends_at,max_uses,max_uses_per_customer,first_order_only,exclude_network_customers,created_by_staff_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`, [...values, request.staff.id])
      : await client.query(
        `UPDATE coupons SET code=$1,description=$2,discount_type=$3,discount_value=$4,scope_type=$5,active=$6,starts_at=$7,ends_at=$8,max_uses=$9,max_uses_per_customer=$10,first_order_only=$11,exclude_network_customers=$12,updated_at=CURRENT_TIMESTAMP
         WHERE id=$13 RETURNING *`, [...values, couponId])
    if (!saved.rows.length) throw new RequestError('Cupom não encontrado.', 404)
    const id = Number(saved.rows[0].id)
    await client.query('DELETE FROM coupon_targets WHERE coupon_id=$1', [id])
    if (content.scopeType !== 'order') {
      for (const target of uniqueTargets) {
        await client.query('INSERT INTO coupon_targets (coupon_id,target_value) VALUES ($1,$2)', [id, target])
      }
    }
    await client.query('COMMIT')
    return response.status(couponId === null ? 201 : 200).json({ coupon: couponJson({ ...saved.rows[0], target_values: content.scopeType === 'order' ? [] : uniqueTargets }) })
  } catch (error) {
    await client.query('ROLLBACK')
    if (error?.code === '23505') return response.status(409).json({ message: 'Já existe um cupom com este código.' })
    if (error instanceof RequestError) return response.status(error.status).json({ message: error.message })
    return next(error)
  } finally { client.release() }
}

app.post('/api/staff/coupons', requireCommercialAccess, saveCoupon)
app.put('/api/staff/coupons/:id', requireCommercialAccess, saveCoupon)
app.delete('/api/staff/coupons/:id', requireCommercialAccess, async (request, response, next) => {
  try {
    const result = await pool.query('UPDATE coupons SET active=FALSE,updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING id', [request.params.id])
    if (!result.rows.length) return response.status(404).json({ message: 'Cupom não encontrado.' })
    return response.status(204).end()
  } catch (error) { return next(error) }
})

registerCampaignRoutes(app, pool, requireMarketingAccess)

app.put('/api/staff/banners', requireMarketingAccess, async (request, response, next) => {
  const parsed = bannersBulkSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const missingDestination = await findMissingBannerDestination(client, parsed.data.banners)
    if (missingDestination) {
      await client.query('ROLLBACK')
      return response.status(400).json({ message: `O ${missingDestination.label} ${missingDestination.code} não está disponível no catálogo ativo.` })
    }
    if (parsed.data.deletedIds.length) {
      await client.query('DELETE FROM banners WHERE id = ANY($1::bigint[])', [parsed.data.deletedIds])
    }
    for (const banner of parsed.data.banners) {
      let image = null
      let mobileImage = null
      try { image = decodeBannerImage(banner.imageDataUrl, banner.placement === 'hero', 10) } catch (error) {
        await client.query('ROLLBACK')
        return response.status(400).json({ message: error.message })
      }
      try { mobileImage = decodeBannerImage(banner.mobileImageDataUrl, banner.placement === 'hero', 10) } catch (error) {
        await client.query('ROLLBACK')
        return response.status(400).json({ message: `Imagem mobile: ${error.message}` })
      }
      if (banner.id) {
        const result = await client.query(
          `UPDATE banners SET title=$1, alt_text=$2, target_url=$3, section_code=$4,
             destination_type=$5, destination_values=$6, navigation_path=$7,
             position=$8, active=$9, placement=$10,
             starts_at=$11, ends_at=$12, image_data=COALESCE($13, image_data), image_mime=COALESCE($14, image_mime),
             image_path=CASE WHEN $13::bytea IS NOT NULL THEN NULL ELSE image_path END,
             mobile_image_data=COALESCE($15, mobile_image_data), mobile_image_mime=COALESCE($16, mobile_image_mime),
             mobile_image_path=CASE WHEN $15::bytea IS NOT NULL THEN NULL ELSE mobile_image_path END,
             updated_at=CURRENT_TIMESTAMP
           WHERE id=$17 RETURNING id`,
          [banner.title, banner.altText, bannerDestinationUrl(banner),
            banner.destinationType === 'sections' ? banner.destinationValues[0] : null,
            banner.destinationType, postgresIntegerArray(banner.destinationValues), banner.navigationPath,
            banner.position, banner.active, banner.placement, banner.startsAt || null, banner.endsAt || null,
            image?.data ?? null, image?.mime ?? null, mobileImage?.data ?? null, mobileImage?.mime ?? null, banner.id],
        )
        if (!result.rows.length) throw new Error('Um dos banners editados não existe mais.')
      } else {
        if (!image) {
          await client.query('ROLLBACK')
          return response.status(400).json({ message: `Selecione a imagem para desktop do banner “${banner.title}”.` })
        }
        const inserted = await client.query(
          `INSERT INTO banners (title, alt_text, image_data, image_mime, mobile_image_data, mobile_image_mime, target_url, section_code,
             destination_type, destination_values, navigation_path, position, active, placement, starts_at, ends_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
          [banner.title, banner.altText, image.data, image.mime, mobileImage?.data ?? null, mobileImage?.mime ?? null, bannerDestinationUrl(banner),
            banner.destinationType === 'sections' ? banner.destinationValues[0] : null,
            banner.destinationType, postgresIntegerArray(banner.destinationValues), banner.navigationPath,
            banner.position, banner.active, banner.placement, banner.startsAt || null, banner.endsAt || null],
        )
        await client.query('UPDATE banners SET target_url=$2 WHERE id=$1', [inserted.rows[0].id, bannerDestinationUrl({ ...banner, id: inserted.rows[0].id })])
      }
    }
    await client.query('COMMIT')
    return response.json({ saved: true })
  } catch (error) {
    await client.query('ROLLBACK')
    return next(error)
  } finally {
    client.release()
  }
})

app.put('/api/staff/banners/:id', requireMarketingAccess, async (request, response, next) => {
  try {
    const parsed = bannerSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const missingDestination = await findMissingBannerDestination(pool, [parsed.data])
    if (missingDestination) return response.status(400).json({ message: `O ${missingDestination.label} ${missingDestination.code} não está disponível no catálogo ativo.` })
    let image = null
    let mobileImage = null
    try { image = decodeBannerImage(parsed.data.imageDataUrl, parsed.data.placement === 'hero', 10) } catch (error) {
      return response.status(400).json({ message: error.message })
    }
    try { mobileImage = decodeBannerImage(parsed.data.mobileImageDataUrl, parsed.data.placement === 'hero', 10) } catch (error) {
      return response.status(400).json({ message: `Imagem mobile: ${error.message}` })
    }
    const values = [
      parsed.data.title, parsed.data.altText, bannerDestinationUrl({ ...parsed.data, id: Number(request.params.id) }),
      parsed.data.destinationType === 'sections' ? parsed.data.destinationValues[0] : null,
      parsed.data.destinationType, postgresIntegerArray(parsed.data.destinationValues), parsed.data.navigationPath,
      parsed.data.position, parsed.data.active, parsed.data.placement,
      parsed.data.startsAt || null, parsed.data.endsAt || null, image?.data ?? null, image?.mime ?? null,
      mobileImage?.data ?? null, mobileImage?.mime ?? null,
      request.params.id,
    ]
    const result = await pool.query(
      `UPDATE banners SET title=$1, alt_text=$2, target_url=$3, section_code=$4,
         destination_type=$5, destination_values=$6, navigation_path=$7,
         position=$8, active=$9, placement=$10,
         starts_at=$11, ends_at=$12,
         image_data=COALESCE($13, image_data), image_mime=COALESCE($14, image_mime),
         image_path=CASE WHEN $13::bytea IS NOT NULL THEN NULL ELSE image_path END,
         mobile_image_data=COALESCE($15, mobile_image_data), mobile_image_mime=COALESCE($16, mobile_image_mime),
         mobile_image_path=CASE WHEN $15::bytea IS NOT NULL THEN NULL ELSE mobile_image_path END,
         updated_at=CURRENT_TIMESTAMP
       WHERE id=$17 RETURNING id`,
      values,
    )
    if (!result.rows.length) return response.status(404).json({ message: 'Banner não encontrado.' })
    return response.json({ saved: true })
  } catch (error) {
    return next(error)
  }
})

app.post('/api/staff/banners', requireMarketingAccess, async (request, response, next) => {
  try {
    const parsed = bannerSchema.safeParse(request.body)
    if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
    const missingDestination = await findMissingBannerDestination(pool, [parsed.data])
    if (missingDestination) return response.status(400).json({ message: `O ${missingDestination.label} ${missingDestination.code} não está disponível no catálogo ativo.` })
    let image
    let mobileImage
    try { image = decodeBannerImage(parsed.data.imageDataUrl, parsed.data.placement === 'hero', 10) } catch (error) {
      return response.status(400).json({ message: error.message })
    }
    try { mobileImage = decodeBannerImage(parsed.data.mobileImageDataUrl, parsed.data.placement === 'hero', 10) } catch (error) {
      return response.status(400).json({ message: `Imagem mobile: ${error.message}` })
    }
    if (!image) return response.status(400).json({ message: 'Selecione a imagem para desktop do novo banner.' })
    const result = await pool.query(
      `INSERT INTO banners (title, alt_text, image_data, image_mime, mobile_image_data, mobile_image_mime, target_url, section_code,
         destination_type, destination_values, navigation_path, position, active, placement, starts_at, ends_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [parsed.data.title, parsed.data.altText, image.data, image.mime, mobileImage?.data ?? null, mobileImage?.mime ?? null, bannerDestinationUrl(parsed.data),
        parsed.data.destinationType === 'sections' ? parsed.data.destinationValues[0] : null,
        parsed.data.destinationType, postgresIntegerArray(parsed.data.destinationValues), parsed.data.navigationPath,
        parsed.data.position, parsed.data.active, parsed.data.placement,
        parsed.data.startsAt || null, parsed.data.endsAt || null],
    )
    await pool.query('UPDATE banners SET target_url=$2 WHERE id=$1', [result.rows[0].id, bannerDestinationUrl({ ...parsed.data, id: result.rows[0].id })])
    return response.status(201).json({ id: Number(result.rows[0].id), saved: true })
  } catch (error) {
    return next(error)
  }
})

app.delete('/api/staff/banners/:id', requireMarketingAccess, async (request, response, next) => {
  try {
    const result = await pool.query('DELETE FROM banners WHERE id=$1 RETURNING id', [request.params.id])
    if (!result.rows.length) return response.status(404).json({ message: 'Banner não encontrado.' })
    return response.status(204).end()
  } catch (error) {
    return next(error)
  }
})

app.post('/api/orders', couponLimiter, async (request, response, next) => {
  if (rejectStaffPurchase(request, response)) return
  if (!request.customer) return response.status(401).json({ message: 'Entre na sua conta para finalizar o pedido.' })
  if ((request.customer.registration_status || 'approved') !== 'approved') {
    return response.status(403).json({ message: 'Seu cadastro está em análise. Os pedidos serão liberados após a aprovação da equipe Ômega.' })
  }
  const parsed = orderSchema.safeParse(request.body)
  if (!parsed.success) return response.status(400).json({ message: parsed.error.issues[0].message })
  // Codigo de indicacao conferido de novo no fechamento (fora da transacao: consulta externa).
  let referral = null
  let referralPendingCode = null
  if (parsed.data.referralCode) {
    const code = parseReferralCode(parsed.data.referralCode)
    if (!code || code === DEFAULT_ORDER_SELLER_CODE) {
      return response.status(400).json({ message: INVALID_REFERRAL_MESSAGE, code: 'INVALID_REFERRAL' })
    }
    try {
      const captured = await captureReferralForCheckout(code, lookupReferralSeller)
      referral = captured.seller
      referralPendingCode = captured.pendingCode
    } catch (error) {
      if (error instanceof RequestError) return response.status(error.status).json({ message: error.message, code: error.code })
      return next(error)
    }
  }

  const redemptionDiscountLimit = parsed.data.cashbackAmount > 0 ? await cashbackDiscountLimit({ fresh: true }) : null
  if (parsed.data.cashbackAmount > 0 && redemptionDiscountLimit == null) {
    return response.status(503).json({ message: 'Não foi possível conferir o limite de uso do cashback agora. Tente novamente em instantes.' })
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (Number(parsed.data.customerId) !== Number(request.customer.id)) {
      await client.query('ROLLBACK')
      return response.status(403).json({ message: 'O cliente do pedido não corresponde à sessão atual.' })
    }

    const conditions = await customerCreditSummary(client, request.customer.id, { lock: true })
    if (!conditions) {
      await client.query('ROLLBACK')
      return response.status(503).json({ message: 'As condições comerciais deste cadastro ainda estão sendo atualizadas.' })
    }
    const commercialMaxAgeMinutes = Math.max(5, Number(process.env.CUSTOMER_CONDITIONS_MAX_AGE_MINUTES) || 45)
    const commercialUpdatedAt = new Date(conditions.updatedAt).getTime()
    if (!Number.isFinite(commercialUpdatedAt) || Date.now() - commercialUpdatedAt > commercialMaxAgeMinutes * 60 * 1000) {
      await client.query('ROLLBACK')
      return response.status(503).json({ message: 'Estamos atualizando as condições do seu cadastro. Tente finalizar o pedido novamente em alguns instantes.' })
    }
    if (conditions.isBlocked) {
      await client.query('ROLLBACK')
      return response.status(403).json({ message: 'Seu cadastro está bloqueado para compras. Fale com a equipe Ômega.' })
    }
    const pricing = await customerPricing(client, request.customer)
    if (pricing.region == null) {
      await client.query('ROLLBACK')
      return response.status(503).json({ message: 'As condições comerciais deste cadastro ainda estão sendo atualizadas.' })
    }
    const selectedPlan = pricing.plans.find((plan) => plan.code === parsed.data.paymentPlan)
    if (!selectedPlan) {
      await client.query('ROLLBACK')
      return response.status(400).json({ message: 'O plano de pagamento selecionado não está liberado para este cliente.' })
    }
    const charging = chargingForPlan(selectedPlan)
    // Serialize all limited campaigns before reading their ledger. The lock lasts
    // through the order and usage inserts, including checkouts from other branches.
    if (process.env.DATABASE_URL) await client.query(`SELECT id FROM discount_campaigns
      WHERE origin='ecommerce' AND active=TRUE AND (customer_limit IS NOT NULL OR total_limit IS NOT NULL)
      ORDER BY id FOR UPDATE`)
    const priced = await priceCartItems(client, pricing, selectedPlan, parsed.data.items, request.customer.external_id, request.customer.city)
    const appliedCampaignCodes = new Set(priced.lines.map((line) => Number(line.campaignCode)).filter((code) => code > 0))
    const missingOffers = parsed.data.expectedCampaignCodes.filter((code) => !appliedCampaignCodes.has(code))
    if (missingOffers.length) {
      const found = await client.query(`SELECT external_id,name,customer_limit,customer_limit_basis,total_limit,total_limit_basis
        FROM discount_campaigns WHERE external_id=ANY($1::integer[])`, [missingOffers])
      const used = await campaignUsage(client, missingOffers, request.customer.external_id)
      const first = found.rows[0]
      if (first) {
        const remaining = campaignRemaining(first, used.get(Number(first.external_id)))
        const detail = [Number.isFinite(remaining.customer) ? `${remaining.customer.toLocaleString('pt-BR')} ${first.customer_limit_basis === 'boxes' ? 'caixas' : 'unidades'} para este cliente` : null,
          Number.isFinite(remaining.total) ? `${remaining.total.toLocaleString('pt-BR')} ${first.total_limit_basis === 'boxes' ? 'caixas' : 'unidades'} no total` : null].filter(Boolean).join(' e ')
        throw new RequestError(`A disponibilidade da oferta ${first.name} mudou${detail ? `: restam ${detail}` : ''}. Revise o carrinho antes de confirmar o pedido.`, 409)
      }
      throw new RequestError('A disponibilidade de uma oferta mudou. Revise o carrinho antes de confirmar o pedido.', 409)
    }
    const { subtotal, total, coupon } = await applyCoupon(client, parsed.data.couponCode, priced.lines, request.customer.id, { lock: true, isNetworkCustomer: pricing.isNetworkCustomer })
    const { lines } = priced
    const orderTotal = money2(total - parsed.data.cashbackAmount)
    if (orderTotal <= 0) throw new RequestError('O cashback não pode abater o pedido inteiro.', 409)

    // Pedido minimo do plano escolhido (PCPLPAG.VLMINPEDIDO), sobre o subtotal antes do cupom.
    const minimumOrder = planMinimumOrder(selectedPlan)
    if (subtotal < minimumOrder) {
      await client.query('ROLLBACK')
      const brl = (value) => value.toFixed(2).replace('.', ',')
      return response.status(400).json({
        code: 'BELOW_PLAN_MINIMUM',
        message: `O pedido mínimo no plano ${selectedPlan.label} é R$ ${brl(minimumOrder)}. Adicione mais R$ ${brl(minimumOrder - subtotal)} ou escolha outro plano.`,
      })
    }
    if (orderTotal > conditions.availableCredit) {
      await client.query('ROLLBACK')
      return response.status(400).json({
        message: `O total do pedido excede o limite de crédito disponível de R$ ${conditions.availableCredit.toFixed(2).replace('.', ',')}.`,
      })
    }

    if (pricing.stockBranch == null) {
      await client.query('ROLLBACK')
      return response.status(503).json({ message: 'A filial de atendimento deste cadastro ainda está sendo atualizada.' })
    }
    // Uma trava curta por filial serializa checkouts concorrentes. Assim, o segundo
    // pedido ja enxerga a reserva local criada pelo primeiro antes de validar o saldo.
    if (process.env.DATABASE_URL) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`omega_ecommerce_checkout_stock_${pricing.stockBranch}`])
    }
    await validateOrderStock(client, pricing.stockBranch, lines)

    // Itens gratis (brinde de campanha ou item zerado por desconto) vao num pedido de bonificacao.
    const paidLines = lines.filter((line) => !line.isGift && line.lineTotal > 0)
    const bonusLines = lines.filter((line) => line.isGift || line.lineTotal <= 0)
    const orderResult = await client.query(
      `INSERT INTO orders (customer_id, status, payment_plan, payment_plan_label, stock_branch, total, notes, charging_code, charging_label,
         referral_seller_code, referral_seller_name, referral_pending_code, winthor_retry_at)
       VALUES ($1,'analysis',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CURRENT_TIMESTAMP + INTERVAL '2 minutes') RETURNING id, created_at`,
      [request.customer.id, parsed.data.paymentPlan, String(selectedPlan.label).slice(0, 160), pricing.stockBranch, orderTotal.toFixed(2), parsed.data.notes,
        charging.code, charging.label, referral?.code ?? null, referral?.rawName ?? null, referralPendingCode],
    )
    const order = orderResult.rows[0]
    const orderItemIds = new Map()
    const insertLines = async (orderId, orderLines) => {
      for (const line of orderLines) {
        const insertedItem = await client.query(
          `INSERT INTO order_items (order_id, product_id, boxes, units, units_per_box, unit_price, line_total, is_gift, campaign_code,
             table_unit_price, tax_increase_percent)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
          [orderId, line.product.id, line.boxes, line.units, line.product.units_per_box, line.unitPrice, line.lineTotal.toFixed(2),
            Boolean(line.isGift) || line.lineTotal <= 0, line.campaignCode,
            line.isGift ? null : line.tablePrice, line.isGift ? null : line.taxIncreasePercent],
        )
        orderItemIds.set(line, Number(insertedItem.rows[0].id))
        const consumedCodes = new Set([...(line.giftCampaignCodes || []),
          ...(!line.isGift && line.campaignCode && Number(line.discountAmount) > 0 ? [line.campaignCode] : [])])
        for (const code of consumedCodes) {
          await client.query(`INSERT INTO discount_campaign_usage
            (order_item_id,order_id,campaign_code,customer_external_id,quantity_units,units_per_box,discount_amount)
            VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (order_item_id,campaign_code) DO NOTHING`,
          [insertedItem.rows[0].id, orderId, code, request.customer.external_id,
            line.units, line.product.units_per_box, code === line.campaignCode ? money2(line.baseUnitPrice * line.units - line.lineTotal) : 0])
        }
      }
    }
    await insertLines(order.id, paidLines)
    let bonusOrderId = null
    if (bonusLines.length) {
      const bonusResult = await client.query(
        `INSERT INTO orders (customer_id, status, payment_plan, payment_plan_label, stock_branch, total, notes, sale_type, parent_order_id, winthor_retry_at)
         VALUES ($1,'analysis','bonificacao','Bonificação',$2,0,'',5,$3,CURRENT_TIMESTAMP + INTERVAL '2 minutes') RETURNING id`,
        [request.customer.id, pricing.stockBranch, order.id],
      )
      bonusOrderId = Number(bonusResult.rows[0].id)
      await insertLines(bonusOrderId, bonusLines)
    }
    if (coupon) {
      await client.query(
        `INSERT INTO order_coupons (order_id,coupon_id,code,description,discount_type,discount_value,eligible_subtotal,discount_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [order.id, coupon.id, coupon.code, coupon.description, coupon.discountType, coupon.discountValue, coupon.eligibleSubtotal, coupon.discountAmount],
      )
    }
    const cashback = await reserveCashbackCheckout(client, {
      orderId: order.id, customer: request.customer, lines, itemIds: orderItemIds,
      isNetwork: pricing.isNetworkCustomer, coupon, total,
      requestedAmount: parsed.data.cashbackAmount, maxDiscountPercent: redemptionDiscountLimit,
      expectedCampaigns: parsed.data.expectedCashbackCampaigns,
    })
    if (cashback.earning + 0.001 < parsed.data.expectedCashbackEarning) {
      throw new RequestError('A oferta de cashback mudou. Revise o pedido antes de confirmar.', 409)
    }
    await queueOrderStage(client, order.id, 'analysis')
    await client.query('DELETE FROM customer_cart_items WHERE customer_id=$1', [request.customer.id])
    await client.query(
      `INSERT INTO customer_carts(customer_id,reminder_sent_at,updated_at) VALUES ($1,NULL,CURRENT_TIMESTAMP)
       ON CONFLICT (customer_id) DO UPDATE SET reminder_sent_at=NULL,updated_at=CURRENT_TIMESTAMP`,
      [request.customer.id],
    )
    await client.query('COMMIT')
    autoSendOrderToWinthor(Number(order.id))
    return response.status(201).json({
      order: {
        id: Number(order.id),
        number: 'Pedido pendente',
        total: orderTotal,
        cashback,
        paymentPlan: parsed.data.paymentPlan,
        paymentPlanLabel: selectedPlan.label,
        chargingLabel: charging.label,
        bonusOrderId,
        bonusItems: bonusLines.length,
        createdAt: order.created_at,
      },
    })
  } catch (error) {
    await client.query('ROLLBACK')
    markInvalidCoupon(response, error)
    if (error instanceof RequestError || error?.status === 409) return response.status(error.status).json({ message: error.message })
    next(error)
  } finally {
    client.release()
  }
})

registerOrderReportRoute(app, pool)
registerCashbackRoutes(app, pool, requireCommercialAccess, async () => (await cashbackDiscountLimit({ fresh: true })) != null)

if (existsSync(distDir)) {
  app.use(express.static(distDir, {
    index: false,
    setHeaders: (response, filePath) => {
      const isVersionedBuildAsset = /[\\/]assets[\\/]index-[A-Za-z0-9_-]+\.(?:js|css)$/.test(filePath)
      response.setHeader('Cache-Control', isVersionedBuildAsset
        ? 'public, max-age=31536000, immutable'
        : 'no-cache')
    },
  }))
  app.use((request, response, next) => {
    if (request.method === 'GET' && !request.path.startsWith('/api/')) {
      response.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
      return response.sendFile(resolve(distDir, 'index.html'))
    }
    return next()
  })
}

app.use((error, _request, response, _next) => {
  if (error?.type === 'entity.too.large') {
    return response.status(413).json({ message: 'Os dados enviados são grandes demais. Reduza o tamanho e tente novamente.' })
  }
  if (error?.type === 'entity.parse.failed') {
    return response.status(400).json({ message: 'Dados inválidos.' })
  }
  console.error(error)
  response.status(500).json({ message: 'Não foi possível concluir a operação. Tente novamente.' })
})

initializeDatabase()
  .then(() => {
    app.listen(port, '0.0.0.0', () => console.info(`[api] disponível em http://localhost:${port}`))
    startOrderEmailWorker()
    startOrderSendRetryWorker()
    if (omegaApiConfig()) {
      let cashbackChecking = false
      const checkCashback = async () => {
        if (cashbackChecking) return
        cashbackChecking = true
        try {
          await reconcileCashback(pool, (numpeds) => postOmegaOrderAction('/v1/winthor/pedidos/faturamento', { numpeds }))
        } catch (error) { console.warn('[cashback] conferência de faturamento adiada:', error.message) }
        finally { cashbackChecking = false }
      }
      setInterval(checkCashback, 10 * 60_000).unref()
      void checkCashback()
    }
    if (omegaApiConfig()) {
      let checking = false
      const check = async () => {
        if (checking) return
        checking = true
        try {
          const result = await pool.query(
            `SELECT id,status,winthor_order_number,winthor_status_checked_at,
                    winthor_released_at,winthor_invoiced_at,cancelled_at,cancelled_by
             FROM orders WHERE winthor_order_number IS NOT NULL
               AND status IN ('analysis','released','sent')
               AND (winthor_status_checked_at IS NULL OR winthor_status_checked_at < CURRENT_TIMESTAMP - ($1::integer * INTERVAL '1 millisecond'))
             ORDER BY winthor_status_checked_at NULLS FIRST LIMIT 100`, [orderStatusCacheMs],
          )
          await refreshStaleOrderStatuses(result.rows)
        } catch (error) { console.warn('[orders] atualização automática adiada:', error.message) }
        finally { checking = false }
      }
      setInterval(check, 60000).unref()
      check()
    }
  })
  .catch((error) => {
    console.error('[api] falha ao iniciar', error)
    process.exit(1)
  })
