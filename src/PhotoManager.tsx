import { confirmDialog } from './ConfirmDialog'
import { useEffect, useMemo, useRef, useState } from 'react'
import { CircleCheck, CloudUpload, ImagePlus, Info, Pencil, Search, Trash2 } from 'lucide-react'
import { authenticatedFetch } from './api'
import { productImageAsWebp } from './photoUpload'
import type { CatalogSupplier, StaffCatalogProduct } from './types'

type Kind = 'products' | 'suppliers'
type Item = { id: number; code: number; name: string; image: string | null; supplierId?: number; brand?: string }
type Entry = { file: File; item?: Item; issue: string; result?: string; failed?: boolean }
type Props = {
  products: StaffCatalogProduct[]; suppliers: CatalogSupplier[]
  onProductImage: (id: number, image: string | null) => void
  onSupplierImage: (id: number, image: string | null) => void
}

export function photoFileCode(name: string): number | null {
  const match = /^(\d+)(?:_A)?\.(?:webp|png|jpe?g)$/i.exec(name)
    || /^.+-(\d+)(?:_A)?\.(?:webp|png|jpe?g)$/i.exec(name)
  const code = Number(match?.[1])
  return Number.isSafeInteger(code) && code > 0 ? code : null
}

async function imageRequest(kind: Kind, id: number, method: string, body?: object) {
  const response = await authenticatedFetch(`/api/staff/${kind}/${id}/image`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  })
  const data = await response.json().catch(() => ({})) as { image?: string | null; skipped?: boolean; message?: string }
  if (!response.ok) throw new Error(data.message || 'Não foi possível salvar a imagem. Tente novamente.')
  return data
}

export default function PhotoManager({ products, suppliers, onProductImage, onSupplierImage }: Props) {
  const [kind, setKind] = useState<Kind>('products')
  const [search, setSearch] = useState('')
  const [supplier, setSupplier] = useState('')
  const [photoFilter, setPhotoFilter] = useState<'all' | 'with' | 'without'>('all')
  const [limit, setLimit] = useState(100)
  const [entries, setEntries] = useState<Entry[]>([])
  const [onlyMissing, setOnlyMissing] = useState(true)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const stop = useRef(false)
  useEffect(() => () => { stop.current = true }, [])
  useEffect(() => { setLimit(100) }, [search, supplier, kind, photoFilter])
  useEffect(() => {
    if (!busy) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])
  const items: Item[] = useMemo(() => kind === 'products'
    ? products.map(p => ({ id: p.id, code: p.code, name: p.name, image: p.image, supplierId: p.supplierId, brand: p.brand }))
    : suppliers.map(s => ({ id: s.id, code: s.id, name: s.name, image: s.logo || null })), [kind, products, suppliers])
  const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const withPhoto = items.filter(item => Boolean(item.image)).length
  const withoutPhoto = items.length - withPhoto
  const photoPercent = items.length ? Math.round(withPhoto / items.length * 1000) / 10 : 0
  const visible = items.filter(item => (!supplier || String(item.supplierId) === supplier)
    && (photoFilter === 'all' || (photoFilter === 'with' ? Boolean(item.image) : !item.image))
    && normalize(`${item.code} ${item.name}`).includes(normalize(search.trim())))
  const update = (id: number, image: string | null) => (kind === 'products' ? onProductImage : onSupplierImage)(id, image)

  function preview(files: FileList | null) {
    if (!files) return
    setMessage('')
    if (files.length > 500) { setMessage('Selecione até 500 imagens por lote.'); return }
    const selected = Array.from(files)
    const codes = selected.map(file => photoFileCode(file.name))
    const counts = new Map<number | null, number>()
    codes.forEach(code => counts.set(code, (counts.get(code) || 0) + 1))
    const byCode = new Map(items.map(item => [item.code, item]))
    setEntries(selected.map((file, index) => {
      const code = codes[index]
      const item = code ? byCode.get(code) : undefined
      const issue = !code ? 'Nome inválido: use o código no nome do arquivo.'
        : (counts.get(code) || 0) > 1 ? 'Código duplicado no lote. Selecione apenas uma imagem por código.'
        : !item ? 'Código não encontrado no catálogo ativo.'
        : file.size > 20 * 1024 * 1024 ? 'Arquivo maior que 20 MB.' : ''
      return { file, item, issue }
    }))
  }

  async function uploadOne(item: Item, file?: File) {
    if (!file || busy) return
    setBusy(true); setMessage('')
    try {
      const imageDataUrl = await productImageAsWebp(file)
      const data = await imageRequest(kind, item.id, 'PUT', { imageDataUrl })
      update(item.id, data.image || null)
      setMessage(`Imagem de ${item.name} salva.`)
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Falha ao enviar imagem.') }
    finally { setBusy(false) }
  }

  async function remove(item: Item) {
    if (busy || !(await confirmDialog({ title: 'Excluir imagem?', message: `A imagem de ${item.name} será removida da loja.`, confirmLabel: 'Excluir imagem', icon: 'delete' }))) return
    setBusy(true); setMessage('')
    try { await imageRequest(kind, item.id, 'DELETE'); update(item.id, null); setMessage('Imagem excluída.') }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Falha ao excluir imagem.') }
    finally { setBusy(false) }
  }

  async function importBatch() {
    if (busy) return
    stop.current = false
    setBusy(true); setMessage('Importação em andamento. Mantenha esta aba aberta.')
    for (let index = 0; index < entries.length; index++) {
      if (stop.current) break
      const entry = entries[index]
      if (entry.issue || !entry.item || (entry.result && !entry.failed)) continue
      let result: string
      let failed = false
      try {
        const imageDataUrl = await productImageAsWebp(entry.file)
        if (stop.current) break
        const data = await imageRequest(kind, entry.item.id, 'PUT', { imageDataUrl, onlyMissing })
        result = data.skipped ? 'Ignorado: já possui imagem.' : 'Salvo em WEBP.'
        if (!data.skipped) update(entry.item.id, data.image || null)
      } catch (error) {
        failed = true
        result = error instanceof Error ? error.message : 'Falha ao enviar imagem.'
      }
      setEntries(current => current.map((e, i) => i === index ? { ...e, result, failed } : e))
    }
    setBusy(false)
    setMessage(stop.current ? 'Importação interrompida. As imagens já salvas foram mantidas.' : 'Lote processado. Confira o resultado de cada arquivo abaixo.')
  }

  const pending = entries.filter(e => !e.issue && (!e.result || e.failed)).length
  const completed = entries.filter(e => e.result && !e.failed).length
  const percentLabel = photoPercent.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
  const isProducts = kind === 'products'
  const switchKind = (next: Kind) => { setKind(next); setEntries([]); setSearch(''); setSupplier(''); setPhotoFilter('all'); setMessage('') }
  const fileInput = (item: Item) => <input type="file" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={e => { void uploadOne(item, e.target.files?.[0]); e.currentTarget.value = '' }} />
  const filters: { key: typeof photoFilter; label: string; count: number }[] = [
    { key: 'all', label: 'Todos', count: items.length },
    { key: 'with', label: isProducts ? 'Com foto' : 'Com logo', count: withPhoto },
    { key: 'without', label: isProducts ? 'Sem foto' : 'Sem logo', count: withoutPhoto },
  ]
  return <section className="product-photo-manager">
    <div className="photo-topbar">
      <div className="photo-tabs" role="tablist" aria-label="Tipo de imagem">
        <button type="button" role="tab" className={isProducts ? 'active' : ''} aria-selected={isProducts} disabled={busy} onClick={() => switchKind('products')}>Produtos</button>
        <button type="button" role="tab" className={!isProducts ? 'active' : ''} aria-selected={!isProducts} disabled={busy} onClick={() => switchKind('suppliers')}>Fornecedores</button>
      </div>
      <div className="photo-coverage" aria-label={isProducts ? 'Produtos da loja com foto' : 'Fornecedores com logo'}>
        <div><span><b>{withPhoto.toLocaleString('pt-BR')}</b> de {items.length.toLocaleString('pt-BR')} {isProducts ? 'produtos com foto' : 'fornecedores com logo'}</span><strong>{percentLabel}%</strong></div>
        <progress value={withPhoto} max={items.length || 1} aria-label={`${percentLabel}% com imagem`} />
      </div>
    </div>
    <div className="photo-workspace">
      <div className="photo-panel photo-catalog-panel">
        <div className="photo-manager-filters">
          <label><Search aria-hidden="true" /><input aria-label="Buscar imagens" value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar por código ou nome" /></label>
          {isProducts && <select aria-label="Fornecedor" value={supplier} onChange={e => setSupplier(e.target.value)}><option value="">Todos os fornecedores</option>{suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select>}
        </div>
        <div className="photo-status-filters" role="group" aria-label="Filtrar por imagem">
          {filters.map(f => <button key={f.key} type="button" className={`${photoFilter === f.key ? 'active' : ''} ${f.key}`} aria-pressed={photoFilter === f.key} onClick={() => setPhotoFilter(f.key)}>{f.label} <span>{f.count.toLocaleString('pt-BR')}</span></button>)}
        </div>
        <div className="photo-results-summary">{visible.length.toLocaleString('pt-BR')} {visible.length === 1 ? 'encontrado' : 'encontrados'}</div>
        {visible.length ? <div className="product-photo-grid">{visible.slice(0, limit).map(item => <article key={item.id} className={item.image ? '' : 'missing'}>
          {item.image
            ? <div className="product-photo-preview"><img loading="lazy" src={item.image} alt={item.name} /></div>
            : <label className="product-photo-preview photo-add-card"><ImagePlus aria-hidden="true" /><b>{isProducts ? 'Adicionar foto' : 'Adicionar logo'}</b>{fileInput(item)}</label>}
          <div className="product-photo-info">
            <strong title={item.name}>{item.name}</strong>
            <small>{isProducts ? `${item.brand || 'Sem marca'} · ${item.code}` : `Fornecedor · ${item.code}`}</small>
          </div>
          {item.image && <div className="product-photo-actions">
            <label className="photo-icon-button" title="Trocar imagem" aria-label={`Trocar imagem de ${item.name}`}><Pencil aria-hidden="true" />{fileInput(item)}</label>
            <button type="button" className="photo-icon-button photo-delete" title="Excluir imagem" aria-label={`Excluir imagem de ${item.name}`} disabled={busy} onClick={() => void remove(item)}><Trash2 aria-hidden="true" /></button>
          </div>}
        </article>)}</div> : <div className="photo-empty-state">Nenhum item encontrado com esses filtros.</div>}
        {visible.length > limit && <button type="button" className="secondary-button photo-more" onClick={() => setLimit(n => n + 100)}>Mostrar mais</button>}
      </div>
      <aside className="photo-panel photo-batch">
        <h3>Importar {isProducts ? 'fotos' : 'logos'} em lote</h3>
        <div className="photo-upload-dropzone" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); if (!busy) preview(e.dataTransfer.files) }}>
          <CloudUpload aria-hidden="true" />
          <strong>Arraste as imagens aqui</strong>
          <span>ou</span>
          <label className="primary-button">Selecionar imagens<input type="file" multiple accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={e => { preview(e.target.files); e.currentTarget.value = '' }} /></label>
          <small>PNG, JPG ou WEBP<br />Até 500 arquivos por lote · 20 MB por arquivo</small>
        </div>
        <label className="photo-existing-label">{isProducts ? 'Fotos existentes' : 'Logos existentes'}<select disabled={busy || completed > 0} value={onlyMissing ? 'missing' : 'replace'} onChange={e => setOnlyMissing(e.target.value === 'missing')}><option value="missing">Preencher somente as ausentes</option><option value="replace">Substituir as imagens existentes</option></select></label>
        <div className="photo-upload-tip">
          <Info aria-hidden="true" />
          <div><strong>Use o código {isProducts ? 'do produto' : 'do fornecedor'} no nome do arquivo.</strong><span>Exemplos:</span><p><code>16449.webp</code><code>16449_A.png</code><code>nome-16449.webp</code></p></div>
        </div>
        <p className="photo-upload-note"><CircleCheck aria-hidden="true" /> Conversão para WEBP sem cortes.</p>
        {entries.length > 0 && <div className="photo-batch-result">
          <p>{entries.length} arquivos · {entries.filter(e => e.issue).length} com impedimento · {completed} concluídos · {entries.filter(e => e.failed).length} falhas</p>
          <div className="photo-batch-preview"><table><thead><tr><th>Arquivo</th><th>Cadastro</th><th>Resultado</th></tr></thead><tbody>{entries.map((e, i) => <tr key={i}><td>{e.file.name}</td><td>{e.item ? `${e.item.code} · ${e.item.name}` : '—'}</td><td className={e.issue || e.failed ? 'photo-batch-error' : ''}>{e.issue || e.result || (onlyMissing && e.item?.image ? 'Já possui imagem: será preservada' : 'Pronto para enviar')}</td></tr>)}</tbody></table></div>
          <progress aria-label="Progresso da importação" value={entries.filter(e => e.result || e.issue).length} max={entries.length} />
          <div className="photo-batch-controls"><button type="button" className="primary-button" disabled={busy || !pending} onClick={() => void importBatch()}>{busy ? 'Enviando…' : 'Importar / continuar lote'}</button>{busy && <button type="button" className="secondary-button" onClick={() => { stop.current = true }}>Parar após o arquivo atual</button>}<button type="button" className="secondary-button" disabled={busy} onClick={() => setEntries([])}>Limpar lote</button></div>
        </div>}
        {message && <p className="photo-batch-message" role="status" aria-live="polite">{message}</p>}
      </aside>
    </div>
  </section>
}
