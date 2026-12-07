import { useEffect, useMemo, useState } from 'react'
import { ImageOff, Search, X } from 'lucide-react'
import { authenticatedFetch } from './api'
import { normalizeSearch, productSearchScore } from './catalogSearch'
import { unitMoney } from './data'
import { Skeleton } from './Skeleton'
import type { Product } from './types'

type Props = {
  value: string
  onChange: (value: string) => void
  products?: Product[]
  loading?: boolean
  onClear?: () => void
}

const searchUrl = (value: string) => value.trim() ? `/?busca=${encodeURIComponent(value.trim())}` : '/'

export default function SearchBox({ value, onChange, products, loading = false, onClear }: Props) {
  const [focused, setFocused] = useState(false)
  const [debouncedValue, setDebouncedValue] = useState('')
  const [remoteProducts, setRemoteProducts] = useState<Product[] | null>(null)
  const [fetching, setFetching] = useState(false)
  const [attempted, setAttempted] = useState(false)
  const [loadError, setLoadError] = useState(false)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedValue(value.trim()), 220)
    return () => window.clearTimeout(timer)
  }, [value])

  useEffect(() => {
    if (products !== undefined || !focused || value.trim().length < 2 || attempted) return
    setAttempted(true)
    setFetching(true)
    authenticatedFetch('/api/products?limit=5000')
      .then(async (response) => {
        if (!response.ok) throw new Error('Busca indisponível')
        return response.json()
      })
      .then((data) => setRemoteProducts(Array.isArray(data.products) ? data.products : []))
      .catch(() => setLoadError(true))
      .finally(() => setFetching(false))
  }, [products, focused, value, attempted])

  const readyQuery = focused && value.trim().length >= 2 && value.trim() === debouncedValue
  const matches = useMemo(() => {
    if (!readyQuery) return []
    const terms = normalizeSearch(debouncedValue).split(' ').filter(Boolean)
    return (products ?? remoteProducts ?? [])
      .flatMap((product) => {
        const score = productSearchScore(product, terms)
        return score === null ? [] : [{ product, score }]
      })
      .sort((a, b) => b.score - a.score)
      .map(({ product }) => product)
  }, [readyQuery, debouncedValue, products, remoteProducts])
  const previewLoading = loading || (products === undefined && (fetching || !attempted))

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFocused(false)
    window.location.assign(searchUrl(value))
  }

  return <form className="search-box" role="search" onSubmit={submit} onFocus={() => setFocused(true)} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
  }} onKeyDown={(event) => { if (event.key === 'Escape') { setFocused(false); (event.target as HTMLElement).blur() } }}>
    <Search size={21} aria-hidden="true" />
    <input value={value} onChange={(event) => onChange(event.target.value)} enterKeyHint="search" placeholder="Busque produtos, marcas ou código" aria-label="Buscar produtos" aria-expanded={readyQuery} aria-controls="search-preview" autoComplete="off" />
    {value && <button type="button" onClick={() => { if (onClear) onClear(); else onChange('') }} aria-label="Limpar busca"><X size={18} /></button>}
    <button type="submit" aria-label="Pesquisar"><Search size={18} /></button>
    {readyQuery && <div className="search-preview" id="search-preview" role="region" aria-label="Prévia da busca">
      <div className="search-preview-heading">Produtos</div>
      {previewLoading ? <div className="search-preview-loading" aria-label="Buscando produtos" aria-busy="true">{[0, 1, 2].map((index) => <div key={index}><Skeleton className="search-preview-skeleton-image" /><span><Skeleton className="search-preview-skeleton-line" /><Skeleton className="search-preview-skeleton-line short" /></span></div>)}</div> : loadError ? <p className="search-preview-state">Não foi possível mostrar a prévia. Pressione Enter para buscar.</p> : matches.length ? <div className="search-preview-list">{matches.slice(0, 5).map((product) => <a key={product.id} href={`/produto/${product.code}`} className="search-preview-item">
        <span className="search-preview-image">{product.image ? <img src={product.image} alt="" loading="lazy" /> : <ImageOff size={22} />}</span>
        <span className="search-preview-description"><strong>{product.name}</strong><small>Cód. {product.code} · {product.brand}</small></span>
        <span className="search-preview-price">{product.unitPrice != null ? unitMoney.format(product.unitPrice) : product.staffPriceRange?.min != null ? `${unitMoney.format(product.staffPriceRange.min)} ~ ${unitMoney.format(product.staffPriceRange.max)}` : 'Consulte o preço'}</span>
      </a>)}</div> : <p className="search-preview-state">Nenhum produto encontrado.</p>}
      {(!previewLoading && (matches.length > 0 || loadError)) && <a className="search-preview-all" href={searchUrl(value)}>{loadError ? 'Buscar todos os produtos' : `Ver ${matches.length === 1 ? '1 resultado' : `todos os ${matches.length} resultados`} para “${value.trim()}”`}</a>}
    </div>}
  </form>
}
