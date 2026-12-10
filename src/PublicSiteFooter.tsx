import { CalendarDays, Headset, LockKeyhole, MessageCircle, ShieldCheck, Truck } from 'lucide-react'
import { analyticsAvailable } from './analytics'
import { cookiePreferencesEvent } from './CookieConsent'

const whatsappUrl = `https://wa.me/558532185888?text=${encodeURIComponent('Olá! Venho do e-Commerce da Ômega Distribuidora e preciso de atendimento!')}`

export default function PublicSiteFooter() {
  return <footer className="site-footer">
    <div className="container site-footer-main">
      <div className="site-footer-brand"><a href="/" aria-label="Voltar para a página inicial da Ômega Distribuidora"><img src="/assets/omega-logo-white.png" alt="Ômega Distribuidora" /></a><p>Distribuindo mais do que produtos:<br /><b>parcerias de sucesso.</b></p></div>
      <nav className="site-footer-column" aria-label="Links institucionais"><h2><ShieldCheck size={17} /> Institucional</h2><a href="/sobre">Sobre a Ômega</a><a href="/parceiros">Nossos parceiros</a><a href="/privacidade">Política de Privacidade</a><a href="/termos-de-uso">Termos de Uso</a>{analyticsAvailable && <button type="button" className="site-footer-cookie-link" onClick={() => window.dispatchEvent(new Event(cookiePreferencesEvent))}>Preferências de cookies</button>}</nav>
      <div className="site-footer-column site-footer-contact"><h2><Headset size={17} /> Atendimento</h2><span><CalendarDays size={15} /> Segunda a sexta, 8h às 17h</span><a className="site-footer-whatsapp" href={whatsappUrl} target="_blank" rel="noreferrer"><MessageCircle size={16} /> Falar no WhatsApp</a></div>
      <div className="site-footer-column site-footer-security"><h2><ShieldCheck size={17} /> Compra protegida</h2><span><LockKeyhole size={17} /> Ambiente seguro para seus pedidos.</span></div>
      <div className="site-footer-column site-footer-social"><h2>Siga a Ômega</h2><div className="site-footer-social-links">
        <a href="https://www.instagram.com/omegadistribuidora" target="_blank" rel="noopener noreferrer" aria-label="Instagram da Ômega Distribuidora"><svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="18" cy="6" r="1" fill="currentColor" stroke="none"/></svg></a>
        <a href="https://www.facebook.com/p/%C3%94mega-Distribuidora-de-Alimentos-100095117037910/" target="_blank" rel="noopener noreferrer" aria-label="Facebook da Ômega Distribuidora"><svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M17 3h-3a4 4 0 0 0-4 4v3H7v4h3v7h4v-7h3l.5-4H14V7h3V3Z"/></svg></a>
        <a href="https://br.linkedin.com/company/%C3%B4mega-distribuidora-de-alimentos" target="_blank" rel="noopener noreferrer" aria-label="LinkedIn da Ômega Distribuidora"><svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="2"/><path d="M6 10v8m0-11v.1M10 18v-8m0 3a3 3 0 0 1 6 0v5"/></svg></a>
      </div></div>
    </div>
    <div className="container site-footer-bottom"><span>© {new Date().getFullYear()} Ômega Distribuidora de Alimentos LTDA. Todos os direitos reservados.</span><span><Truck size={15} /> Preços unitários sujeitos à confirmação comercial.</span></div>
  </footer>
}
