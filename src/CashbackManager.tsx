import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Coins, Copy, LoaderCircle, Pencil, Plus, Search, X } from 'lucide-react'
import { authenticatedFetch } from './api'
import { money } from './data'
import { messageDialog } from './ConfirmDialog'
import type { CatalogDepartment, CatalogSupplier, StaffCatalogProduct } from './types'

type Scope = 'all' | 'products' | 'suppliers' | 'departments' | 'sections'
type EarnType = 'percent' | 'per_order' | 'per_unit' | 'per_box'
type State = 'draft' | 'active' | 'paused' | 'ended'
type Campaign = {
  id?: number; internalName: string; title: string; budget: number; budgetUsed?: number;
  startsAt: string; endsAt: string; state: State; customerCodes: number[];
  earnScope: Scope; earnValues: number[]; excludedProductCodes: number[];
  excludeNetworkCustomers: boolean; excludeClubDiscount: boolean; excludeCoupon: boolean;
  earnType: EarnType; earnValue: number; minimumQuantity: number; minimumScope: 'eligible' | 'cart';
  capPerOrder: number | null; capPerCustomer: number | null; delayDays: number;
  boxFractional: boolean; combineSkus: boolean; allowStack: boolean; validityDays: number;
  spendScope: Scope; spendValues: number[]; minRedeemOrder: number; maxRedeemPercent: number; maxRedeemAmount: number | null;
}
type Option = { code: number; label: string; detail?: string }
type ManualReview = { id: number; customer_code: number; customer_name: string; order_id: number; amount: number; reason: string }
const stages = ['Identificação e verba', 'Quem e o que participa', 'Como ganha', 'Como usa', 'Revisão e publicação']
const scopeLabels: Record<Scope, string> = { all: 'Toda a loja', products: 'Produtos', suppliers: 'Fornecedores', departments: 'Departamentos', sections: 'Seções' }
const earnLabels: Record<EarnType, string> = { percent: 'Percentual da compra', per_order: 'Valor por pedido', per_unit: 'Valor por unidade', per_box: 'Valor por caixa' }
const localDate = (days = 0) => {
  const date = new Date(Date.now() + days * 86400000)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}T${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
const dateInput = (value: string) => { const date = new Date(value); return Number.isFinite(date.getTime()) ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}T${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}` : value }
function blankCampaign(): Campaign {
  return { internalName: '', title: '', budget: 1000, startsAt: localDate(), endsAt: localDate(30), state: 'draft',
    customerCodes: [], earnScope: 'all', earnValues: [], excludedProductCodes: [], excludeNetworkCustomers: true,
    excludeClubDiscount: true, excludeCoupon: true, earnType: 'percent', earnValue: 5, minimumQuantity: 1,
    minimumScope: 'eligible', capPerOrder: null, capPerCustomer: null, delayDays: 15, boxFractional: false,
    combineSkus: false, allowStack: false, validityDays: 90, spendScope: 'all', spendValues: [],
    minRedeemOrder: 0, maxRedeemPercent: 20, maxRedeemAmount: null }
}
function checkResponse(response: Response, data: { message?: string }) { if (!response.ok) throw new Error(data.message || 'Não foi possível salvar o cashback.') }

export default function CashbackManager({ products, suppliers, departments }: {
  products: StaffCatalogProduct[]; suppliers: CatalogSupplier[]; departments: CatalogDepartment[]
}) {
  const [campaigns, setCampaigns] = useState<Campaign[]>([])
  const [reviews, setReviews] = useState<ManualReview[]>([])
  const [editing, setEditing] = useState<Campaign | null>(null)
  const [stage, setStage] = useState(0)
  const [search, setSearch] = useState('')
  const [clientSearch, setClientSearch] = useState('')
  const [clients, setClients] = useState<Option[]>([])
  const [clientNames, setClientNames] = useState<Record<number, string>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [simulationLines, setSimulationLines] = useState([{ code: '', quantity: 1, price: 10 }])
  const [filter, setFilter] = useState<'active' | 'inactive'>('active')
  const refresh = async () => {
    const [response, reviewResponse] = await Promise.all([
      authenticatedFetch('/api/staff/cashback/campaigns', { cache: 'no-store' }),
      authenticatedFetch('/api/staff/cashback/reviews', { cache: 'no-store' }),
    ])
    const [data, reviewData] = await Promise.all([response.json(), reviewResponse.json()])
    checkResponse(response, data)
    checkResponse(reviewResponse, reviewData)
    setCampaigns(data.campaigns || [])
    setReviews(reviewData.reviews || [])
  }
  const resolveReview = async (id: number) => {
    setLoading(true)
    try {
      const response = await authenticatedFetch(`/api/staff/cashback/reviews/${id}/resolve`, { method: 'POST' })
      const data = await response.json(); checkResponse(response, data)
      await refresh(); void messageDialog('Ajuste marcado como tratado.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Não foi possível concluir o ajuste.') }
    finally { setLoading(false) }
  }
  useEffect(() => { void refresh().catch((reason) => setError(reason.message)) }, [])
  useEffect(() => {
    if (clientSearch.trim().length < 2) { setClients([]); return }
    let active = true
    const timer = window.setTimeout(async () => {
      try {
        const response = await authenticatedFetch(`/api/staff/campaigns/options?kind=clients&q=${encodeURIComponent(clientSearch.trim())}`)
        const data = await response.json()
        if (active && response.ok) setClients((data.options || []).map((item: { code: number; name: string; city?: string }) => ({ code: item.code, label: item.name, detail: item.city })))
      } catch { if (active) setClients([]) }
    }, 220)
    return () => { active = false; window.clearTimeout(timer) }
  }, [clientSearch])
  const options = useMemo(() => {
    if (!editing) return []
    const kind = stage === 3 ? editing.spendScope : editing.earnScope
    const source: Option[] = kind === 'products' ? products.map((item) => ({ code: item.code, label: item.name, detail: `Cód. ${item.code} · ${item.brand}` }))
      : kind === 'suppliers' ? suppliers.map((item) => ({ code: item.id, label: item.name }))
        : kind === 'departments' ? departments.map((item) => ({ code: item.code, label: item.name }))
          : kind === 'sections' ? departments.flatMap((department) => department.sections.map((section) => ({ code: section.code, label: section.name, detail: department.name }))) : []
    const selected = new Set(stage === 3 ? editing.spendValues : editing.earnValues)
    const term = search.trim().toLocaleLowerCase('pt-BR')
    return source.filter((item) => !term || `${item.code} ${item.label} ${item.detail || ''}`.toLocaleLowerCase('pt-BR').includes(term))
      .sort((a, b) => Number(selected.has(b.code)) - Number(selected.has(a.code)) || a.label.localeCompare(b.label, 'pt-BR'))
  }, [editing?.earnScope, editing?.spendScope, editing?.earnValues, editing?.spendValues, stage, search, products, suppliers, departments])
  const update = (patch: Partial<Campaign>) => setEditing((current) => current && { ...current, ...patch })
  const toggle = (key: 'earnValues' | 'spendValues' | 'excludedProductCodes' | 'customerCodes', code: number) => {
    if (!editing) return
    const selected = new Set(editing[key])
    if (selected.has(code)) selected.delete(code); else selected.add(code)
    update({ [key]: [...selected] })
  }
  const selectedValues = stage === 3 ? editing?.spendValues || [] : editing?.earnValues || []
  const selectedSet = new Set(selectedValues)
  const selectFiltered = () => {
    if (!editing) return
    const key = stage === 3 ? 'spendValues' : 'earnValues'
    const next = new Set(selectedValues)
    if (options.every((item) => next.has(item.code))) options.forEach((item) => next.delete(item.code))
    else options.forEach((item) => next.add(item.code))
    update({ [key]: [...next] })
  }
  const labelFor = (scope: Scope, code: number) => scope === 'products' ? products.find((item) => item.code === code)?.name || `Produto ${code}`
    : scope === 'suppliers' ? suppliers.find((item) => item.id === code)?.name || `Fornecedor ${code}`
      : scope === 'departments' ? departments.find((item) => item.code === code)?.name || `Departamento ${code}`
        : departments.flatMap((item) => item.sections).find((item) => item.code === code)?.name || `Seção ${code}`
  const validateStage = () => {
    if (!editing) return false
    if (stage === 0 && (!editing.internalName.trim() || !editing.title.trim() || editing.budget <= 0 || new Date(editing.endsAt) <= new Date(editing.startsAt))) { setError('Informe nome, título, orçamento e um período válido.'); return false }
    if (stage === 1 && editing.earnScope !== 'all' && !editing.earnValues.length) { setError('Selecione ao menos um grupo de produtos participantes.'); return false }
    if (stage === 2 && (editing.earnValue <= 0 || editing.minimumQuantity < 1)) { setError('Informe um ganho e uma quantidade mínima válidos.'); return false }
    if (stage === 3 && editing.spendScope !== 'all' && !editing.spendValues.length) { setError('Selecione onde o crédito pode ser usado.'); return false }
    setError(''); return true
  }
  const save = async () => {
    if (!editing || !validateStage()) return
    setLoading(true); setError('')
    try {
      const body = { ...editing, startsAt: new Date(editing.startsAt).toISOString(), endsAt: new Date(editing.endsAt).toISOString() }
      const response = await authenticatedFetch(editing.id ? `/api/staff/cashback/campaigns/${editing.id}` : '/api/staff/cashback/campaigns', {
        method: editing.id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
      const data = await response.json(); checkResponse(response, data)
      await refresh(); setEditing(null); void messageDialog('Campanha de cashback salva.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Não foi possível salvar.') }
    finally { setLoading(false) }
  }
  const duplicate = async (id: number) => {
    setLoading(true)
    try {
      const response = await authenticatedFetch(`/api/staff/cashback/campaigns/${id}/duplicate`, { method: 'POST' })
      const data = await response.json(); checkResponse(response, data)
      await refresh(); setEditing({ ...data.campaign, startsAt: dateInput(data.campaign.startsAt), endsAt: dateInput(data.campaign.endsAt) }); setStage(0)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Não foi possível duplicar.') }
    finally { setLoading(false) }
  }
  const now = Date.now()
  const active = (campaign: Campaign) => campaign.state === 'active' && new Date(campaign.startsAt).getTime() <= now && new Date(campaign.endsAt).getTime() > now
  const filtered = campaigns.filter((item) => active(item) === (filter === 'active'))
  const matchesScope = (campaign: Campaign, item: StaffCatalogProduct) => campaign.earnScope === 'all'
    || (campaign.earnScope === 'products' && campaign.earnValues.includes(item.code))
    || (campaign.earnScope === 'suppliers' && campaign.earnValues.includes(item.supplierId))
    || (campaign.earnScope === 'sections' && campaign.earnValues.includes(item.sectionCode))
    || (campaign.earnScope === 'departments' && departments.some((department) => campaign.earnValues.includes(department.code)
      && department.sections.some((section) => section.code === item.sectionCode)))
  const simulated = simulationLines.map((line) => ({ ...line, product: products.find((item) => item.code === Number(line.code)) }))
    .filter((line) => line.product && line.quantity > 0 && line.price > 0) as Array<{ code: string; quantity: number; price: number; product: StaffCatalogProduct }>
  const eligibleSimulation = editing ? simulated.filter((line) => matchesScope(editing, line.product)
    && !editing.excludedProductCodes.includes(line.product.code)) : []
  const simulationQuantity = (editing?.minimumScope === 'cart' ? simulated : eligibleSimulation)
    .reduce((sum, line) => sum + line.quantity, 0)
  const simulationValue = eligibleSimulation.reduce((sum, line) => sum + line.quantity * line.price, 0)
  const simulationBoxes = eligibleSimulation.map((line) => line.quantity / Math.max(1, line.product.unitsPerBox))
  const simulationRaw = !editing || simulationQuantity < editing.minimumQuantity ? 0
    : editing.earnType === 'percent' ? simulationValue * editing.earnValue / 100
      : editing.earnType === 'per_order' ? editing.earnValue
        : editing.earnType === 'per_unit' ? eligibleSimulation.reduce((sum, line) => sum + line.quantity, 0) * editing.earnValue
          : (editing.combineSkus ? (editing.boxFractional ? simulationBoxes.reduce((sum, value) => sum + value, 0) : Math.floor(simulationBoxes.reduce((sum, value) => sum + value, 0)))
            : simulationBoxes.reduce((sum, value) => sum + (editing.boxFractional ? value : Math.floor(value)), 0)) * editing.earnValue
  const simulation = editing ? Math.max(0, Math.min(simulationRaw, simulationValue, editing.capPerOrder ?? Infinity,
    editing.budget - (editing.budgetUsed || 0))) : 0
  const conflicts = editing ? campaigns.filter((campaign) => campaign.id !== editing.id && active(campaign)
    && eligibleSimulation.some((line) => matchesScope(campaign, line.product)
      && !campaign.excludedProductCodes.includes(line.product.code))) : []
  return <section className="campaign-manager cashback-manager">
    <div className="staff-section-heading"><div><h2>Cashback</h2><span>Configure como o cliente ganha crédito e onde pode usar na loja.</span></div><button className="primary-button" onClick={() => { setEditing(blankCampaign()); setStage(0); setError('') }}><Plus /> Nova campanha</button></div>
    {reviews.length > 0 && <div className="cashback-manual-reviews"><h3>Ajustes para conferir ({reviews.length})</h3><p>Devoluções após o uso de cashback precisam de análise da equipe. Nenhum saldo negativo foi criado.</p>{reviews.map((review) => <article key={review.id}><div><strong>Pedido #{review.order_id} · Cliente {review.customer_code} · {review.customer_name}</strong><small>{review.reason} · {money.format(review.amount)}</small></div><button type="button" className="secondary-button" disabled={loading} onClick={() => void resolveReview(review.id)}>Marcar como tratado</button></article>)}</div>}
    <div className="photo-status-filters" role="group" aria-label="Filtrar campanhas"><button className={filter === 'active' ? 'active' : ''} onClick={() => setFilter('active')}>Ativas <span>{campaigns.filter(active).length}</span></button><button className={filter === 'inactive' ? 'active' : ''} onClick={() => setFilter('inactive')}>Outras <span>{campaigns.filter((item) => !active(item)).length}</span></button></div>
    {error && !editing && <div className="staff-alert error">{error}</div>}
    {filtered.length ? <div className="campaign-manager-grid">{filtered.map((item) => <article key={item.id}><Coins /><div><strong>{item.title}</strong><span>{earnLabels[item.earnType]} · {item.earnType === 'percent' ? `${item.earnValue}%` : money.format(item.earnValue)}</span><small>{item.state} · Orçamento {money.format(item.budget)} · comprometido {money.format(item.budgetUsed || 0)}</small></div><button className="icon-btn" aria-label={`Editar ${item.title}`} onClick={() => { setEditing({ ...item, startsAt: dateInput(item.startsAt), endsAt: dateInput(item.endsAt) }); setStage(0); setError('') }}><Pencil /></button><button className="icon-btn" aria-label={`Duplicar ${item.title}`} disabled={loading} onClick={() => void duplicate(item.id!)}><Copy /></button></article>)}</div> : <div className="staff-empty">Nenhuma campanha nesta situação.</div>}
    {editing && <div className="banner-modal-backdrop" onMouseDown={() => setEditing(null)}><div className="banner-modal campaign-modal" role="dialog" aria-modal="true" aria-label="Campanha de cashback" onMouseDown={(event) => event.stopPropagation()}>
      <header className="banner-modal-header"><div><span className="eyebrow">GESTÃO DE CASHBACK</span><h2>{editing.id ? 'Editar campanha' : 'Nova campanha'}</h2><small>Etapa {stage + 1} de 5 · {stages[stage]}</small></div><button className="icon-btn" onClick={() => setEditing(null)} aria-label="Fechar"><X /></button></header>
      <div className="campaign-form">
        {stage === 0 && <><div className="form-row"><label>Nome interno<input value={editing.internalName} onChange={(event) => update({ internalName: event.target.value })} /></label><label>Título para o cliente<input value={editing.title} onChange={(event) => update({ title: event.target.value })} /></label></div><div className="form-row"><label>Orçamento total (R$)<input type="number" min="0.01" step="0.01" value={editing.budget} onChange={(event) => update({ budget: Number(event.target.value) })} /></label><label>Situação<select value={editing.state} onChange={(event) => update({ state: event.target.value as State })}><option value="draft">Rascunho</option><option value="active">Ativa ou agendada</option><option value="paused">Pausada</option><option value="ended">Encerrada</option></select></label></div><div className="form-row"><label>Início<input type="datetime-local" value={editing.startsAt} onChange={(event) => update({ startsAt: event.target.value })} /></label><label>Fim<input type="datetime-local" value={editing.endsAt} onChange={(event) => update({ endsAt: event.target.value })} /></label></div></>}
        {stage === 1 && <><h3>Quem e o que participa</h3><label>Produtos que geram cashback<select value={editing.earnScope} onChange={(event) => { update({ earnScope: event.target.value as Scope, earnValues: [] }); setSearch('') }}>{Object.entries(scopeLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>{editing.earnScope !== 'all' && <Picker options={options} selected={selectedSet} search={search} onSearch={setSearch} onToggle={(code) => toggle('earnValues', code)} onSelectAll={selectFiltered} />}
          <label>Excluir produtos específicos do ganho<input placeholder="Códigos separados por vírgula" value={editing.excludedProductCodes.join(', ')} onChange={(event) => update({ excludedProductCodes: event.target.value.split(/[^0-9]+/).filter(Boolean).map(Number) })} /></label>
          <label>Clientes específicos (opcional)<div className="campaign-picker-toolbar"><span className="coupon-search"><Search /><input value={clientSearch} onChange={(event) => setClientSearch(event.target.value)} placeholder="Buscar cliente por nome ou código" /></span></div></label>
          {editing.customerCodes.length > 0 && <div className="campaign-selected">{editing.customerCodes.map((code) => <button key={code} onClick={() => toggle('customerCodes', code)}>{clientNames[code] || `Cliente ${code}`} · {code}<X size={13} /></button>)}</div>}
          {clients.length > 0 && <div className="campaign-options cashback-client-options">{clients.map((item) => <label key={item.code}><input type="checkbox" checked={editing.customerCodes.includes(item.code)} onChange={() => { setClientNames((current) => ({ ...current, [item.code]: item.label })); toggle('customerCodes', item.code) }} /><span><b>{item.label}</b><small>Cód. {item.code} · {item.detail}</small></span></label>)}</div>}
          <div className="campaign-audience-toggles"><label><input type="checkbox" checked={editing.excludeNetworkCustomers} onChange={(event) => update({ excludeNetworkCustomers: event.target.checked })} /> Não oferecer a clientes de redes</label><label><input type="checkbox" checked={editing.excludeClubDiscount} onChange={(event) => update({ excludeClubDiscount: event.target.checked })} /> Não acumular com Clube de Ofertas</label><label><input type="checkbox" checked={editing.excludeCoupon} onChange={(event) => update({ excludeCoupon: event.target.checked })} /> Não acumular com cupons</label></div></>}
        {stage === 2 && <><h3>Como o cliente ganha</h3><div className="form-row"><label>Tipo de ganho<select value={editing.earnType} onChange={(event) => update({ earnType: event.target.value as EarnType })}>{Object.entries(earnLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><label>{editing.earnType === 'percent' ? 'Percentual (%)' : 'Valor (R$)'}<input type="number" min="0.01" step="0.01" value={editing.earnValue} onChange={(event) => update({ earnValue: Number(event.target.value) })} /></label></div><div className="form-row"><label>Quantidade mínima<input type="number" min="1" step="1" value={editing.minimumQuantity} onChange={(event) => update({ minimumQuantity: Number(event.target.value) })} /></label><label>Contar o mínimo em<select value={editing.minimumScope} onChange={(event) => update({ minimumScope: event.target.value as 'eligible' | 'cart' })}><option value="eligible">Itens participantes</option><option value="cart">Carrinho inteiro</option></select></label></div><div className="form-row"><label>Teto por pedido (R$)<input type="number" min="0.01" step="0.01" placeholder="Sem teto" value={editing.capPerOrder ?? ''} onChange={(event) => update({ capPerOrder: event.target.value ? Number(event.target.value) : null })} /></label><label>Teto por cliente na campanha (R$)<input type="number" min="0.01" step="0.01" placeholder="Sem teto" value={editing.capPerCustomer ?? ''} onChange={(event) => update({ capPerCustomer: event.target.value ? Number(event.target.value) : null })} /></label></div><label>Prazo após faturamento para liberar (dias)<input type="number" min="0" step="1" value={editing.delayDays} onChange={(event) => update({ delayDays: Number(event.target.value) })} /></label>{editing.earnType === 'per_box' && <div className="campaign-audience-toggles"><label><input type="checkbox" checked={editing.boxFractional} onChange={(event) => update({ boxFractional: event.target.checked })} /> Pagar proporcionalmente por caixa incompleta</label><label><input type="checkbox" checked={editing.combineSkus} onChange={(event) => update({ combineSkus: event.target.checked })} /> Somar caixas equivalentes entre produtos</label></div>}<label className="campaign-repeat-toggle"><input type="checkbox" checked={editing.allowStack} onChange={(event) => update({ allowStack: event.target.checked })} /><span><strong>Permitir acumular com outra campanha de cashback no mesmo item</strong><small>Por padrão, vale apenas o maior ganho.</small></span></label></>}
        {stage === 3 && <><h3>Como o cliente usa</h3><div className="form-row"><label>Validade depois da liberação (dias)<input type="number" min="1" step="1" value={editing.validityDays} onChange={(event) => update({ validityDays: Number(event.target.value) })} /></label><label>Pedido mínimo para resgate (R$)<input type="number" min="0" step="0.01" value={editing.minRedeemOrder} onChange={(event) => update({ minRedeemOrder: Number(event.target.value) })} /></label></div><div className="form-row"><label>Máximo do pedido que pode abater (%)<input type="number" min="0" max="100" step="0.01" value={editing.maxRedeemPercent} onChange={(event) => update({ maxRedeemPercent: Number(event.target.value) })} /></label><label>Teto do resgate (R$)<input type="number" min="0.01" step="0.01" placeholder="Sem teto" value={editing.maxRedeemAmount ?? ''} onChange={(event) => update({ maxRedeemAmount: event.target.value ? Number(event.target.value) : null })} /></label></div><label>Onde o saldo pode ser usado<select value={editing.spendScope} onChange={(event) => { update({ spendScope: event.target.value as Scope, spendValues: [] }); setSearch('') }}>{Object.entries(scopeLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>{editing.spendScope !== 'all' && <Picker options={options} selected={selectedSet} search={search} onSearch={setSearch} onToggle={(code) => toggle('spendValues', code)} onSelectAll={selectFiltered} />}</>}
        {stage === 4 && <div className="campaign-review"><h3>Confira antes de publicar</h3><dl><div><dt>Oferta ao cliente</dt><dd>{editing.title}</dd></div><div><dt>Orçamento</dt><dd>{money.format(editing.budget)}</dd></div><div><dt>Ganho</dt><dd>{earnLabels[editing.earnType]} · {editing.earnType === 'percent' ? `${editing.earnValue}%` : money.format(editing.earnValue)}</dd></div><div><dt>Participantes</dt><dd className="campaign-review-list">{editing.earnScope === 'all' ? 'Toda a loja' : editing.earnValues.map((code) => <span key={code}>{labelFor(editing.earnScope, code)}</span>)}</dd></div><div><dt>Clientes</dt><dd className="campaign-review-list">{editing.customerCodes.length ? editing.customerCodes.map((code) => <span key={code}>{clientNames[code] || 'Cliente'} · {code}</span>) : 'Todos os clientes elegíveis'}</dd></div><div><dt>Uso do saldo</dt><dd className="campaign-review-list">{editing.spendScope === 'all' ? 'Toda a loja' : editing.spendValues.map((code) => <span key={code}>{labelFor(editing.spendScope, code)}</span>)}</dd></div><div><dt>Prazo</dt><dd>{editing.delayDays} dias para liberar · {editing.validityDays} dias para usar</dd></div><div><dt>Resgate</dt><dd>Até {editing.maxRedeemPercent}% do pedido{editing.maxRedeemAmount ? `, limitado a ${money.format(editing.maxRedeemAmount)}` : ''}</dd></div></dl><div className="cashback-simulation"><h3>Simule um pedido</h3><p>Informe os produtos, quantidades e preços líquidos apenas para estimar esta oferta.</p>
          {simulationLines.map((line, index) => <div className="form-row" key={index}><label>Código do produto<input value={line.code} onChange={(event) => setSimulationLines((current) => current.map((item, row) => row === index ? { ...item, code: event.target.value.replace(/\D/g, '') } : item))} placeholder="Ex.: 19050" /></label><label>Quantidade<input type="number" min="1" value={line.quantity} onChange={(event) => setSimulationLines((current) => current.map((item, row) => row === index ? { ...item, quantity: Number(event.target.value) } : item))} /></label><label>Preço líquido por unidade (R$)<input type="number" min="0.01" step="0.01" value={line.price} onChange={(event) => setSimulationLines((current) => current.map((item, row) => row === index ? { ...item, price: Number(event.target.value) } : item))} /></label><button type="button" className="secondary-button" disabled={simulationLines.length === 1} onClick={() => setSimulationLines((current) => current.filter((_, row) => row !== index))}>Remover</button></div>)}
          <button type="button" className="secondary-button" onClick={() => setSimulationLines((current) => [...current, { code: '', quantity: 1, price: 10 }])}>Adicionar produto</button>
          <p>Estimativa desta campanha: {money.format(simulation)}. O pedido real considera preços, descontos, cliente e verba disponíveis no fechamento.</p>
          {conflicts.length > 0 && <p>Campanhas que tamb?m alcan?am estes produtos: {conflicts.map((campaign) => campaign.title).join(', ')}. Sem ac?mulo autorizado, vale o maior benef?cio por item.</p>}
        </div><p className="cashback-message-preview">Mensagem ao cliente: “Você pode ganhar cashback para usar na loja. O crédito será confirmado após o faturamento e ficará disponível em {editing.delayDays} dias, por {editing.validityDays} dias, conforme as condições da oferta.”</p></div>}
        {error && <div className="staff-alert error">{error}</div>}
      </div><footer className="banner-modal-actions"><span />{stage > 0 && <button className="secondary-button" onClick={() => { setStage(stage - 1); setError(''); setSearch('') }}><ArrowLeft /> Voltar</button>}{stage === 4 ? <button className="primary-button" disabled={loading} onClick={() => void save()}>{loading ? <LoaderCircle className="spin" /> : <Check />} Salvar campanha</button> : <button className="primary-button" onClick={() => { if (validateStage()) { setStage(stage + 1); setSearch('') } }}>Avançar <ArrowRight /></button>}</footer>
    </div></div>}
  </section>
}

function Picker({ options, selected, search, onSearch, onToggle, onSelectAll }: {
  options: Option[]; selected: Set<number>; search: string; onSearch: (value: string) => void;
  onToggle: (code: number) => void; onSelectAll: () => void
}) {
  return <><div className="campaign-picker-toolbar"><label className="coupon-search"><Search /><input value={search} onChange={(event) => onSearch(event.target.value)} placeholder="Buscar por nome ou código" /></label><button className="picker-select-all" type="button" onClick={onSelectAll} disabled={!options.length}>{options.every((item) => selected.has(item.code)) && options.length ? 'Desmarcar resultados' : 'Selecionar resultados'} ({options.length})</button></div><div className="campaign-options">{options.map((item) => <label key={item.code}><input type="checkbox" checked={selected.has(item.code)} onChange={() => onToggle(item.code)} /><span><b>{item.label}</b><small>Cód. {item.code} {item.detail && `· ${item.detail}`}</small></span></label>)}</div></>
}
