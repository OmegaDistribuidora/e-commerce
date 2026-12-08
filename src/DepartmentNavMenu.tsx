import { useEffect, useId, useRef, useState } from 'react'
import { ChevronRight, Menu, X } from 'lucide-react'
import { formatCatalogName } from './catalog'
import type { CatalogDepartment } from './types'

type Props = {
  departments?: CatalogDepartment[]
  onSelectDepartment?: (name: string) => void
  onSelectSection?: (department: string, section: string) => void
}

export default function DepartmentNavMenu({ departments, onSelectDepartment, onSelectSection }: Props) {
  const [loadedDepartments, setLoadedDepartments] = useState<CatalogDepartment[]>([])
  const [open, setOpen] = useState(false)
  const [activeName, setActiveName] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const hoverTimer = useRef<number | null>(null)
  const panelId = useId()
  const items = departments ?? loadedDepartments
  const active = items.find((department) => department.name === activeName) ?? items[0]

  useEffect(() => {
    if (departments !== undefined) return
    const controller = new AbortController()
    fetch('/api/catalog/navigation', { signal: controller.signal })
      .then((response) => response.ok ? response.json() : Promise.reject())
      .then((data) => setLoadedDepartments(Array.isArray(data.departments) ? data.departments : []))
      .catch(() => undefined)
    return () => controller.abort()
  }, [departments])

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpen(false); root.current?.querySelector('button')?.focus() }
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  useEffect(() => () => { if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current) }, [])

  function chooseDepartment(name: string) {
    setOpen(false)
    if (onSelectDepartment) onSelectDepartment(name)
    else window.location.assign(`/?departamento=${encodeURIComponent(name)}#produtos`)
  }

  function chooseSection(department: string, section: string) {
    setOpen(false)
    if (onSelectSection) onSelectSection(department, section)
    else window.location.assign(`/?departamento=${encodeURIComponent(department)}&secao=${encodeURIComponent(section)}#produtos`)
  }

  return <div className="department-mega" ref={root} onPointerEnter={(event) => {
    if (event.pointerType !== 'mouse') return
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
    setOpen(true)
  }} onPointerLeave={(event) => {
    if (event.pointerType !== 'mouse') return
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => setOpen(false), 120)
  }}>
    <button className="categories-button" type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(true)}>
      <Menu size={21} /> <span>Departamentos</span><ChevronRight className="department-mega-chevron" size={17} />
    </button>
    {open && <div className="department-mega-panel" id={panelId} role="group" aria-label="Departamentos e seções" onPointerEnter={() => {
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
    }}>
      <div className="department-mega-list" aria-label="Departamentos">
        {items.length ? items.map((department) => <button type="button" key={department.code || department.name} className={active?.name === department.name ? 'active' : ''} onPointerEnter={(event) => {
          if (event.pointerType !== 'mouse') return
          if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
          hoverTimer.current = window.setTimeout(() => setActiveName(department.name), 350)
        }} onClick={() => setActiveName(department.name)} aria-current={active?.name === department.name ? 'true' : undefined}>
          <span>{formatCatalogName(department.name)}</span><ChevronRight size={16} />
        </button>) : <p>Carregando departamentos...</p>}
      </div>
      {active && <div className="department-mega-details" key={active.name} onPointerEnter={() => {
        if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
      }}>
        <div className="department-mega-heading"><strong>{formatCatalogName(active.name)}</strong><span>{active.productCount} produtos</span></div>
        <div className="department-mega-sections">
          {active.sections.map((section) => <button type="button" key={section.code || section.name} onClick={() => chooseSection(active.name, section.name)}>
            {formatCatalogName(section.name)}<span>{section.productCount}</span>
          </button>)}
          {!active.sections.length && <p>Nenhuma seção disponível.</p>}
        </div>
        <button className="department-mega-all" type="button" onClick={() => chooseDepartment(active.name)}>Ver tudo <ChevronRight size={16} /></button>
      </div>}
      <button className="department-mega-close" type="button" aria-label="Fechar departamentos" onClick={() => setOpen(false)}><X size={18} /></button>
    </div>}
  </div>
}
