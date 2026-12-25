import { useCallback, useEffect, useRef, useState } from 'react'

import type { LinkState } from '@shared/api'
import type { AppState, ChatItem, ChatUpdate } from '@shared/types'
import { ChatView } from './components/ChatView'
import { HomeView } from './components/HomeView'
import { UsageView } from './components/UsageView'
import { SearchView } from './components/SearchView'
import { SharedView } from './components/SharedView'
import { NewProjectDialog } from './components/NewProjectDialog'
import { ProjectDialog } from './components/ProjectDialog'
import { SettingsDialog } from './components/SettingsDialog'
import { PcSwitch, usePcs } from './components/PcSwitch'
import { Sidebar } from './components/Sidebar'
import { hideKeyboard, useBackToClose, useDrawerSwipe, useKeyboardDismiss } from './touch'
import { cam } from './util'

export type View =
  | { kind: 'home'; projectId?: string }
  /** focus: a chat item to scroll to and mark, from a search result. */
  | { kind: 'session'; id: string; focus?: string }
  | { kind: 'usage' }
  | { kind: 'search' }
  /** The shared folder, on phones and client windows; the PC opens it in File Explorer. */
  | { kind: 'shared' }
type Dialog = null | { kind: 'newProject' } | { kind: 'project'; id: string } | { kind: 'settings' }

function merge(chats: Record<string, ChatItem[]>, u: ChatUpdate): Record<string, ChatItem[]> {
  const list = u.reset ? [] : [...(chats[u.sessionId] ?? [])]
  for (const item of u.items) {
    const at = list.findIndex(x => x.id === item.id)
    if (at >= 0) list[at] = item
    else list.push(item)
  }
  return { ...chats, [u.sessionId]: list }
}

export function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [view, setView] = useState<View>({ kind: 'home' })
  const [chats, setChats] = useState<Record<string, ChatItem[]>>({})
  const [dialog, setDialog] = useState<Dialog>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [drawer, setDrawer] = useState(false) // the sidebar on a narrow (phone) screen
  const [link, setLink] = useState<LinkState>('up')
  const connected = link === 'up'
  const pcs = usePcs()
  const pc = pcs.find(p => p.id === (cam().currentPc?.() ?? ''))
  const loaded = useRef(new Set<string>())
  const lastProject = useRef<string | undefined>(undefined)
  const appRef = useRef<HTMLDivElement>(null)
  const mainRef = useRef<HTMLElement>(null)

  // Phone gestures (touch.ts): swipe the drawer, hide the keyboard, back button closes the drawer.
  useDrawerSwipe(appRef, drawer, setDrawer)
  useKeyboardDismiss(mainRef)
  useBackToClose(drawer, () => setDrawer(false))
  useEffect(() => {
    if (drawer) hideKeyboard()
  }, [drawer])

  useEffect(() => cam().onConnection?.(setLink), [])

  // Choosing anything in the sidebar closes the drawer.
  const select = useCallback((v: View) => {
    setView(v)
    setDrawer(false)
  }, [])

  useEffect(() => {
    // If this fails, the state arrives when the connection does.
    void cam().getState().then(setState, () => undefined)
    const offs = [
      cam().onState(setState),
      cam().onChat(u => {
        if (loaded.current.has(u.sessionId)) setChats(c => merge(c, u))
      }),
      // A handoff moves you to the successor if you were watching the old session.
      cam().onHandoff(h => setView(v => (v.kind === 'session' && v.id === h.from ? { kind: 'session', id: h.to } : v))),
      cam().onSelect(id => setView({ kind: 'session', id })),
    ]
    return () => offs.forEach(off => off())
  }, [])

  // Load the conversation the first time a session is opened, and tell the app what you're watching.
  const selectedId = view.kind === 'session' ? view.id : null
  useEffect(() => {
    // A hidden tab (a locked phone) isn't watching, so sessions there still get marked new.
    const report = () => void cam().setFocus(document.hidden ? null : selectedId).catch(() => undefined)
    report()
    document.addEventListener('visibilitychange', report)
    return () => document.removeEventListener('visibilitychange', report)
  }, [selectedId, connected])

  useEffect(() => {
    if (!connected || !selectedId || loaded.current.has(selectedId)) return
    void cam()
      .getChat(selectedId)
      .then(items => {
        loaded.current.add(selectedId)
        setChats(c => ({ ...c, [selectedId]: items }))
      })
      .catch(() => undefined) // tried again when the connection comes back
  }, [selectedId, connected])

  const session = state?.sessions.find(s => s.id === selectedId)
  if (session) lastProject.current = session.projectId
  if (view.kind === 'home' && view.projectId) lastProject.current = view.projectId

  // The tab and window title show how many sessions are waiting on you.
  const waiting =
    (state?.sessions.filter(s => !s.archived && s.status === 'needs-input').length ?? 0) +
    pcs.reduce((n, p) => (p === pc ? n : n + p.waiting), 0)
  useEffect(() => {
    document.title = waiting ? `(${waiting}) CamClaude` : 'CamClaude'
  }, [waiting])

  // After a reconnect, reload open conversations: messages may have arrived while away.
  useEffect(() => {
    if (!connected || !cam().isRemote) return
    const open = [...loaded.current]
    for (const id of open) {
      void cam()
        .getChat(id)
        .then(items => setChats(c => ({ ...c, [id]: items })))
        .catch(() => undefined)
    }
  }, [connected])

  // The open session was removed: fall back to the new-session page.
  useEffect(() => {
    if (state && view.kind === 'session' && !state.sessions.some(s => s.id === view.id)) setView({ kind: 'home' })
  }, [state, view])

  const newSession = useCallback(
    (projectId?: string) => setView({ kind: 'home', projectId: projectId ?? lastProject.current }),
    [],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        if (e.shiftKey) setDialog({ kind: 'newProject' })
        else newSession()
      } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'k' || (e.shiftKey && e.key.toLowerCase() === 'f'))) {
        e.preventDefault()
        setView({ kind: 'search' })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [newSession])

  const lost = link === 'pc-down' && pc ? `Can't reach ${pc.name}` : 'Reconnecting to your PC…'

  if (!state) {
    return (
      <div className="app loading" ref={appRef}>
        {pcs.length > 1 && (
          <div className="pc-wait">
            <PcSwitch pcs={pcs} />
            <p>{connected ? 'Connecting…' : link === 'pc-down' ? `${lost}. Check that it's on and awake.` : lost}</p>
          </div>
        )}
      </div>
    )
  }

  const project = session ? state.projects.find(p => p.id === session.projectId) : undefined

  const openDrawer = () => setDrawer(true)

  return (
    <div className={`app ${drawer ? 'drawer-open' : ''}`} ref={appRef}>
      {!connected && <div className="conn-banner">{lost}</div>}
      <Sidebar
        state={state}
        pcs={pcs}
        view={view}
        onSelect={select}
        onNewSession={id => {
          newSession(id)
          setDrawer(false)
        }}
        onNewProject={() => {
          setDrawer(false)
          setDialog({ kind: 'newProject' })
        }}
        onProjectSettings={id => {
          setDrawer(false)
          setDialog({ kind: 'project', id })
        }}
        onSettings={() => {
          setDrawer(false)
          setDialog({ kind: 'settings' })
        }}
      />
      <div className="scrim" onClick={() => setDrawer(false)} aria-hidden="true" />
      <main className="main" ref={mainRef}>
        {view.kind === 'session' && session && project ? (
          <ChatView
            key={session.id}
            session={session}
            project={project}
            settings={state.settings}
            models={state.models ?? []}
            items={chats[session.id]}
            focus={view.kind === 'session' ? view.focus : undefined}
            allSessions={state.sessions}
            onSelect={setView}
            onMenu={openDrawer}
            waiting={waiting}
          />
        ) : view.kind === 'search' ? (
          <SearchView
            state={state}
            query={searchQuery}
            onQuery={setSearchQuery}
            onSelect={setView}
            onMenu={openDrawer}
            waiting={waiting}
          />
        ) : view.kind === 'shared' ? (
          <SharedView onMenu={openDrawer} waiting={waiting} />
        ) : view.kind === 'usage' ? (
          <UsageView state={state} onSelect={setView} onMenu={openDrawer} waiting={waiting} />
        ) : (
          <HomeView
            state={state}
            projectId={view.kind === 'home' ? (view.projectId ?? lastProject.current) : undefined}
            onPickProject={id => setView({ kind: 'home', projectId: id })}
            onStarted={id => setView({ kind: 'session', id })}
            onNewProject={() => setDialog({ kind: 'newProject' })}
            onMenu={openDrawer}
            waiting={waiting}
          />
        )}
      </main>

      {dialog?.kind === 'newProject' && (
        <NewProjectDialog
          settings={state.settings}
          projects={state.projects}
          onClose={() => setDialog(null)}
          onCreated={p => {
            setDialog(null)
            setView({ kind: 'home', projectId: p.id })
          }}
        />
      )}
      {dialog?.kind === 'project' && state.projects.some(p => p.id === dialog.id) && (
        <ProjectDialog
          project={state.projects.find(p => p.id === dialog.id)!}
          allowBypass={state.settings.allowBypassPermissions}
          defaultHandoff={state.settings.handoffTokens}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'settings' && <SettingsDialog settings={state.settings} onClose={() => setDialog(null)} />}
    </div>
  )
}
