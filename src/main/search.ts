// Full-text search over conversations: the matching rules, kept free of Electron so tests can run them.

import type { ChatItem, SearchHit } from '../shared/types.ts'

/** The text of a message worth searching: what you typed and what Claude wrote, not tool output. */
export interface SearchDoc {
  itemId: string
  kind: 'user' | 'assistant'
  text: string
  /** `text` in lower case, made once. */
  lower: string
}

export const MAX_QUERY = 200
export const SNIPPET_CHARS = 180

/** The words to look for, in lower case. Quotes keep a phrase together: `"hand off" guard`. */
export function searchTerms(query: string): string[] {
  const terms: string[] = []
  const re = /"([^"]*)"|(\S+)/g
  for (const m of query.slice(0, MAX_QUERY).toLowerCase().matchAll(re)) {
    const t = (m[1] ?? m[2] ?? '').trim()
    if (t && !terms.includes(t)) terms.push(t)
  }
  return terms
}

export const matchesAll = (lower: string, terms: readonly string[]) => terms.length > 0 && terms.every(t => lower.includes(t))

/** The user and assistant messages of a chat, ready to search. Handoff notes count as yours. */
export function searchDocs(items: readonly ChatItem[]): SearchDoc[] {
  const docs: SearchDoc[] = []
  for (const item of items) {
    if ((item.kind !== 'user' && item.kind !== 'assistant') || !item.text.trim()) continue
    docs.push({ itemId: item.id, kind: item.kind, text: item.text, lower: item.text.toLowerCase() })
  }
  return docs
}

/** One line around the first term found, with an ellipsis where it was cut. */
export function snippet(text: string, terms: readonly string[], size = SNIPPET_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const lower = flat.toLowerCase()
  let at = -1
  for (const t of terms) {
    const i = lower.indexOf(t)
    if (i >= 0 && (at < 0 || i < at)) at = i
  }
  if (flat.length <= size) return flat
  let start = Math.max(0, at - Math.floor(size / 3))
  if (start + size > flat.length) start = flat.length - size
  // Start and end on a word boundary where one is close.
  if (start > 0) {
    const space = flat.indexOf(' ', start)
    if (space >= 0 && space - start < 20 && space < at) start = space + 1
  }
  let end = Math.min(flat.length, start + size)
  if (end < flat.length) {
    const space = flat.lastIndexOf(' ', end)
    if (space > start + size - 20) end = space
  }
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

/** The messages that hold every term: the first `limit` of them, and how many there are. */
export function findHits(docs: readonly SearchDoc[], terms: readonly string[], limit: number): { hits: SearchHit[]; total: number } {
  const hits: SearchHit[] = []
  let total = 0
  for (const d of docs) {
    if (!matchesAll(d.lower, terms)) continue
    total++
    if (hits.length < limit) hits.push({ itemId: d.itemId, kind: d.kind, snippet: snippet(d.text, terms) })
  }
  return { hits, total }
}
