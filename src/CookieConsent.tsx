import { useEffect, useState } from 'react'
import { analyticsAvailable, analyticsChoice, initializeAnalytics, saveAnalyticsChoice } from './analytics'

export const cookiePreferencesEvent = 'omega-cookie-preferences'

export default function CookieConsent() {
  const [open, setOpen] = useState(() => analyticsAvailable && analyticsChoice() === null)

  useEffect(() => {
    if (!analyticsAvailable) return
    initializeAnalytics()
    const showPreferences = () => setOpen(true)
    window.addEventListener(cookiePreferencesEvent, showPreferences)
    return () => window.removeEventListener(cookiePreferencesEvent, showPreferences)
  }, [])

  if (!analyticsAvailable || !open) return null

  function decide(choice: 'accepted' | 'rejected') {
    saveAnalyticsChoice(choice)
    setOpen(false)
  }

  return <div className="cookie-consent" role="dialog" aria-modal="false" aria-label="Preferências de cookies">
    <div>
      <strong>Sua privacidade importa</strong>
      <p>Usamos recursos essenciais para a loja funcionar. Com sua permissão, também usamos cookies de análise para entender a navegação e melhorar a experiência. Você pode mudar sua escolha a qualquer momento.</p>
      <a href="/privacidade">Política de Privacidade</a>
    </div>
    <div className="cookie-consent-actions">
      <button type="button" className="cookie-reject" onClick={() => decide('rejected')}>Recusar análise</button>
      <button type="button" className="cookie-accept" onClick={() => decide('accepted')}>Aceitar análise</button>
    </div>
  </div>
}
