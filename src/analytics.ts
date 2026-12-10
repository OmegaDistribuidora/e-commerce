import type { Product } from './types'

type Choice = 'accepted' | 'rejected'
type AnalyticsItem = { item_id: string; item_name: string; item_brand?: string; price?: number; quantity: number }

const consentKey = 'omega-analytics-consent-v1'
const measurementId = String(import.meta.env.VITE_GA_MEASUREMENT_ID || '').trim()
const validMeasurementId = /^G-[A-Z0-9]+$/.test(measurementId)
let initialized = false
let memoryChoice: Choice | null = null

declare global {
  interface Window {
    dataLayer?: unknown[]
    gtag?: (...args: unknown[]) => void
  }
}

export const analyticsAvailable = validMeasurementId

export function analyticsChoice(): Choice | null {
  if (memoryChoice) return memoryChoice
  try {
    const stored = localStorage.getItem(consentKey)
    return stored === 'accepted' || stored === 'rejected' ? stored : null
  } catch { return null }
}

function allowed() {
  return validMeasurementId && analyticsChoice() === 'accepted' && window.location.pathname !== '/gestao'
}

function startAnalytics() {
  if (!allowed() || initialized) return
  initialized = true
  window.dataLayer = window.dataLayer || []
  window.gtag = function () { window.dataLayer!.push(arguments) }
  window.gtag('consent', 'default', {
    analytics_storage: 'granted',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  })
  window.gtag('set', 'send_page_view', false)
  window.gtag('js', new Date())
  window.gtag('config', measurementId, { send_page_view: false, cookie_domain: window.location.hostname })
  const script = document.createElement('script')
  script.async = true
  script.src = `https://www.googletagmanager.com/gtag/js?id=${measurementId}`
  document.head.appendChild(script)
  trackPageView()
}

function removeAnalyticsCookies() {
  const names = document.cookie.split(';').map((part) => part.trim().split('=')[0])
    .filter((name) => name === '_ga' || name.startsWith('_ga_'))
  const domains = ['', window.location.hostname, `.${window.location.hostname}`]
  if (window.location.hostname.endsWith('.omegadistribuidora.com.br')) {
    domains.push('.omegadistribuidora.com.br')
  }
  for (const name of names) for (const domain of domains) {
    document.cookie = `${name}=; Max-Age=0; path=/; SameSite=Lax${domain ? `; domain=${domain}` : ''}`
  }
}

export function saveAnalyticsChoice(choice: Choice) {
  memoryChoice = choice
  try { localStorage.setItem(consentKey, choice) } catch { /* A escolha ainda vale nesta página. */ }
  if (choice === 'accepted') startAnalytics()
  else if (initialized) {
    window.gtag?.('consent', 'update', { analytics_storage: 'denied' })
    removeAnalyticsCookies()
    initialized = false
    window.location.reload()
  }
}

export function initializeAnalytics() { startAnalytics() }

export function trackPageView() {
  if (!allowed() || !initialized) return
  // Nunca inclui busca, tokens de acesso ou outros parâmetros da URL.
  const path = window.location.pathname
  window.gtag?.('event', 'page_view', { page_location: `${window.location.origin}${path}`, page_path: path, page_referrer: '' })
}

function event(name: string, parameters: Record<string, unknown>) {
  if (!allowed() || !initialized) return
  window.gtag?.('event', name, parameters)
}

export function analyticsItem(product: Product, quantity: number, price = product.unitPrice): AnalyticsItem {
  return {
    item_id: String(product.code), item_name: product.name,
    ...(product.brand ? { item_brand: product.brand } : {}),
    ...(price != null ? { price: Number(price) } : {}), quantity,
  }
}

export function trackViewItem(product: Product) {
  event('view_item', { currency: 'BRL', items: [analyticsItem(product, 1)] })
}

export function trackCartChange(product: Product, quantityChange: number) {
  if (!quantityChange) return
  event(quantityChange > 0 ? 'add_to_cart' : 'remove_from_cart', {
    currency: 'BRL', items: [analyticsItem(product, Math.abs(quantityChange))],
  })
}

export function trackViewCart(items: AnalyticsItem[], value: number) {
  event('view_cart', { currency: 'BRL', value, items })
}

export function trackBeginCheckout(items: AnalyticsItem[], value: number) {
  event('begin_checkout', { currency: 'BRL', value, items })
}

export function trackPurchase(transactionId: number, value: number, items: AnalyticsItem[], coupon?: string) {
  if (!Number.isSafeInteger(transactionId) || transactionId < 1) return
  event('purchase', { transaction_id: `ECOMMERCE-${transactionId}`, currency: 'BRL', value,
    items, ...(coupon ? { coupon } : {}) })
}
