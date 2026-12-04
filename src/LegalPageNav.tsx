import { useEffect, useState } from 'react'

export type LegalSection = { id: string; label: string }

export default function LegalPageNav({ sections, title }: { sections: LegalSection[]; title: string }) {
  const [activeId, setActiveId] = useState(sections[0]?.id || '')

  useEffect(() => {
    let frame = 0
    const updateActive = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const headerHeight = document.querySelector('.site-header')?.getBoundingClientRect().height || 0
        const threshold = headerHeight + 38
        let current = sections[0]?.id || ''
        for (const section of sections) {
          const element = document.getElementById(section.id)
          if (element && element.getBoundingClientRect().top <= threshold) current = section.id
        }
        setActiveId(current)
      })
    }
    updateActive()
    window.addEventListener('scroll', updateActive, { passive: true })
    window.addEventListener('resize', updateActive)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', updateActive)
      window.removeEventListener('resize', updateActive)
    }
  }, [sections])

  function navigate(event: React.MouseEvent<HTMLAnchorElement>, id: string) {
    const element = document.getElementById(id)
    if (!element) return
    event.preventDefault()
    setActiveId(id)
    element.scrollIntoView({ behavior: 'smooth', block: 'start' })
    history.replaceState(null, '', `#${id}`)
  }

  return <nav className="privacy-summary legal-toc" aria-label={`Navegação dos tópicos de ${title}`}>
    <h2>Nesta página</h2>
    <div className="legal-toc-links">
      {sections.map(({ id, label }) => <a key={id} href={`#${id}`} className={activeId === id ? 'active' : ''} aria-current={activeId === id ? 'location' : undefined} onClick={(event) => navigate(event, id)}>{label}</a>)}
    </div>
  </nav>
}
