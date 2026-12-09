import { useEffect, useState } from 'react'
import { CircleUserRound, Headset, LogOut, MapPin, Menu, ShoppingCart } from 'lucide-react'
import { authenticatedFetch } from './api'
import { cartTotalValue, money } from './data'
import DepartmentDrawer from './DepartmentDrawer'
import DepartmentNavMenu from './DepartmentNavMenu'
import SearchBox from './SearchBox'
import { supabase } from './supabase'
import type { Customer, StaffUser } from './types'

const whatsappUrl = `https://wa.me/558532185888?text=${encodeURIComponent('Olá! Venho do e-Commerce da Ômega Distribuidora e preciso de atendimento!')}`

export default function PublicSiteHeader({ active }: { active?: 'about' | 'partners' | 'privacy' }) {
  const [departmentsOpen, setDepartmentsOpen] = useState(false)
  const [customer, setCustomer] = useState<Customer | null>(null)
  const [staffUser, setStaffUser] = useState<StaffUser | null>(null)
  const [ready, setReady] = useState(false)
  const [cartCount, setCartCount] = useState(0)
  const [cartTotal, setCartTotal] = useState(0)
  const [search, setSearch] = useState('')

  useEffect(() => {
    authenticatedFetch('/api/auth/me').then(async (response) => response.ok ? response.json() : null).then(async (account) => {
      setCustomer(account?.accountType === 'customer' ? account.customer : null)
      setStaffUser(account?.accountType === 'staff' ? account.user : null)
      if (account?.accountType === 'customer' && account.customer?.canOrder) {
        const response = await authenticatedFetch('/api/customer/cart')
        const data = await response.json().catch(() => ({ items: [] }))
        const items = response.ok && Array.isArray(data.items) ? data.items : []
        setCartCount(items.length)
        setCartTotal(cartTotalValue(items))
      }
    }).catch(() => undefined).finally(() => setReady(true))
  }, [])

  async function logout() {
    await Promise.all([
      supabase.auth.signOut(),
      fetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined),
      fetch('/api/staff/auth/logout', { method: 'POST' }).catch(() => undefined),
    ])
    window.location.reload()
  }

  return <>
    <div className="topbar"><div className="container topbar-inner"><p aria-busy={!ready}>{!ready ? <>&nbsp;</> : customer ? <>Bem-vindo(a), <strong>{customer.tradeName || customer.legalName}</strong></> : staffUser ? <>Sessão de gestão: <strong>{staffUser.name}</strong></> : <>Tudo o que você precisa, <strong>sempre por perto.</strong></>}</p><div className="topbar-links"><span><MapPin size={15} /> Entregamos em todo o Ceará</span><a href={whatsappUrl} target="_blank" rel="noreferrer">Central de ajuda</a></div></div></div>
    <header className="site-header">
      <div className="container header-main">
        <button className="mobile-menu-btn icon-btn" type="button" aria-label="Abrir departamentos" onClick={() => setDepartmentsOpen(true)}><Menu /></button>
        <a className="logo" href="/"><img src="/assets/omega-logo.png" alt="Ômega Distribuidora" /></a>
        <SearchBox value={search} onChange={setSearch} />
        <a className="account-button" href={staffUser ? '/gestao' : customer ? '/pedidos' : '/conta'}><CircleUserRound /><span><small>{staffUser ? 'Painel interno' : customer ? 'Meus pedidos' : 'Área do cliente'}</small><strong>{staffUser ? `${staffUser.name} · ${staffUser.role}` : customer ? `Bem-vindo(a), ${customer.tradeName || customer.legalName}` : 'Entrar ou cadastrar'}</strong></span></a>
        {(customer || staffUser) && <button className="logout-button" onClick={logout}><LogOut size={19} /><span>Sair</span></button>}
        {!staffUser && <a className="cart-button" href="/?carrinho=1"><span className="cart-icon"><ShoppingCart />{cartCount > 0 && <b>{cartCount}</b>}</span><span><small>Meu carrinho</small><strong>{money.format(cartTotal)}</strong></span></a>}
      </div>
      <nav className="main-nav"><div className="container nav-inner content-page-nav"><DepartmentNavMenu /><a href="/#produtos">Produtos</a><a className="nav-campaigns" href="/campanhas"><ShoppingCart size={16} /> Clube de Ofertas</a><a className={active === 'partners' ? 'active' : ''} href="/parceiros">Parceiros</a><a className={active === 'about' ? 'active' : ''} href="/sobre">Sobre a Ômega</a><a className="nav-support" href={whatsappUrl} target="_blank" rel="noreferrer"><Headset size={16} /> Atendimento</a></div></nav>
      {departmentsOpen && <DepartmentDrawer onClose={() => setDepartmentsOpen(false)} />}
    </header>
  </>
}
