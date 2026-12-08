import { Fragment, useEffect, useRef, useState } from 'react'

import type { AppState, SearchResult } from '@shared/types'
import type { View } from '../App'
import { ago, cam, errorText } from '../util'
import { ArchiveIcon, SearchIcon } from './Icons'
import { MenuButton } from './MenuButton'

interface Props {
  state: AppState
  /** Kept by the app, so the search is still there when you come back to it. */
  query: string
  onQuery: (q: string) => void
  onSelect: (v: View) => void
  onMenu: () => void
  waiting: number
}

/** The words a query looks for, the same way `searchTerms` in src/main/search.ts reads them. */
function terms(query: string): string[] {
  const out: string[] = []
  for (const m of query.toLowerCase().matchAll(/"([^"]*)"|(\S+)/g)) {
    const t = (m[1] ?? m[2] ?? '').trim()
    if (t && !out.includes(t)) out.push(t)
  }
  return out
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `text` with every term marked. */
function Marked({ text, words }: { text: string; words: string[] }) {
  if (!words.length) return <>{text}</>
  const re = new RegExp(`(${[...words].sort((a, b) => b.length - a.length).map(escape).join('|')})`, 'gi')
  return (
    <>
      {text.split(re).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : <Fragment key={i}>{part}</Fragment>))}
    </>
  )
}

/** Full-text search over every session's messages: what you typed and what Claude wrote. */
export function SearchView({ state, query, onQuery, onSelect, onMenu, waiting }: Props) {
  const [result, setResult] = useState<SearchResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const latest = useRef(0)

  useEffect(() => {
    // Not on touch screens: the keyboard would cover the results you came back to.
    if (!matchMedia('(pointer: coarse)').matches) input.current?.focus()
  }, [])

  useEffect(() => {
    const q = query.trim()
    const ticket = ++latest.current
    if (!q) {
      setResult(null)
      setBusy(false)
      return
    }
    setBusy(true)
    const t = setTimeout(() => {
      cam()
        .search(q)
        .then(r => {
          if (ticket !== latest.current) return // a newer search is on its way
          setResult(r)
          setError('')
        })
        .catch(err => ticket === latest.current && setError(errorText(err)))
        .finally(() => ticket === latest.current && setBusy(false))
    }, 250)
    return () => clearTimeout(t)
  }, [query])

  const words = terms(result?.query ?? '')
  const now = Date.now()
  const shown = result?.sessions.filter(r => state.sessions.some(s => s.id === r.sessionId)) ?? []

  return (
    <div className="home search-view">
      <div className="home-drag drag">
        <MenuButton onClick={onMenu} waiting={waiting} />
      </div>
      <div className="search-inner">
        <h1 className="usage-title">Search</h1>
        <label className="search-box">
          <SearchIcon size={16} />
          <input
            ref={input}
            type="search"
            className="search-input"
            value={query}
            onChange={e => onQuery(e.target.value)}
            onKeyDown={e => e.key === 'Escape' && onQuery('')}
            placeholder="Search all conversations"
            aria-label="Search all conversations"
            enterKeyHint="search"
          />
          {busy && <span className="tool-spinner" aria-label="Searching" />}
        </label>
        <p className="usage-note">
          Finds messages that hold every word. Put quotes around a phrase. Tool output isn&apos;t searched. The first search
          reads every transcript, so it can take a few seconds.
        </p>
        {error && <div className="error-line">{error}</div>}
        {result && !busy && shown.length === 0 && <div className="search-empty">No messages match “{result.query}”.</div>}

        {shown.map(r => {
          const s = state.sessions.find(x => x.id === r.sessionId)!
          const project = state.projects.find(p => p.id === s.projectId)
          const open = (focus?: string) => onSelect({ kind: 'session', id: s.id, focus })
          return (
            <section key={r.sessionId} className="search-session">
              <button className="search-session-head" onClick={() => open(r.hits[0]?.itemId)}>
                {s.archived && <ArchiveIcon size={12} className="row-archived" />}
                <span className="search-session-title">
                  <Marked text={s.title} words={r.titleMatch ? words : []} />
                </span>
                <span className="search-session-meta">
                  {project?.name ?? 'Unknown project'} · {ago(s.lastActivity, now)}
                </span>
              </button>
              {r.hits.map(h => (
                <button key={h.itemId} className="search-hit" onClick={() => open(h.itemId)}>
                  <span className="search-hit-who">{h.kind === 'user' ? 'You' : 'Claude'}</span>
                  <span className="search-hit-text">
                    <Marked text={h.snippet} words={words} />
                  </span>
                </button>
              ))}
              {r.total > r.hits.length && (
                <div className="search-more">
                  {r.total - r.hits.length} more {r.total - r.hits.length === 1 ? 'match' : 'matches'} in this session
                </div>
              )}
            </section>
          )
        })}
        {result?.truncated && <div className="search-more">Showing the 50 most recent sessions. Add a word to narrow the search.</div>}
      </div>
    </div>
  )
}
