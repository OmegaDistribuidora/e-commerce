import type { Product } from './types'

export function normalizeSearch(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ')
}

function matchesWord(word: string, term: string): boolean {
  return word.includes(term) || (word.length >= 3 && term.startsWith(word))
}

export function productSearchScore(product: Pick<Product, 'name' | 'brand' | 'category' | 'department' | 'section' | 'code' | 'ean' | 'manufacturerCode'>, terms: string[]): number | null {
  const name = normalizeSearch(product.name)
  const brand = normalizeSearch(product.brand)
  const details = normalizeSearch(`${product.category} ${product.department} ${product.section}`)
  const codes = normalizeSearch(`${product.code} ${product.ean || ''} ${product.manufacturerCode || ''}`)
  const nameWords = name.split(' ')
  const brandWords = brand.split(' ')
  const detailWords = details.split(' ')
  const codeWords = codes.split(' ')
  let score = name.includes(terms.join(' ')) ? 30 : 0

  for (const term of terms) {
    if (codeWords.includes(term)) score += 40
    else if (nameWords.includes(term)) score += 12
    else if (nameWords.some((word) => matchesWord(word, term))) score += 8
    else if (brandWords.some((word) => matchesWord(word, term))) score += 5
    else if (detailWords.some((word) => matchesWord(word, term))) score += 2
    else if (codeWords.some((word) => word.includes(term))) score += 1
    else return null
  }

  return score
}
