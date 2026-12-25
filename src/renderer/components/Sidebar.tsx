import { useEffect, useMemo, useState } from 'react'

import { movedIds } from '@shared/order'
import type { AppState, PcStatus, Project, RateWindow, SessionView, UsageRow } from '@shared/types'
import type { View } from '../App'
import { ago, cam, clock, indicator, INDICATOR_LABEL, money, type Indicator } from '../util'
import { ArchiveIcon, ChevronIcon, FolderIcon, GearIcon, GripIcon, MoreIcon, PinIcon, PlusIcon, SearchIcon } from './Icons'
import { Menu, type MenuItem } from './Menu'
import { PcSwitch } from './PcSwitch'
import { useLongPress } from '../touch'

interface Props {
  state: AppState
  pcs: PcStatus[]
  view: View
  onSelect: (v: View) => void
  onNewSession: (projectId?: string) => void
  onNewProject: () => void
  onProjectSettings: (id: string) => void
  onSettings: () => void
}

type Filter = 'all' | 'attention' | 'working'

const DRAG_TYPE = 'application/x-camclaude-project'

export function StatusDot({ value, title }: { value: Indicator; title?: string }) {
  return <span className={`dot dot-${value}`} title={title ?? INDICATOR_LABEL[value]} aria-label={INDICATOR_LABEL[value]} />
}

export function Sidebar({ state, pcs, view, onSelect, onNewSession, onNewProject, onProjectSettings, onSettings }: Props) {
  const [filter, setFilter] = useState<Filter>('all')
  const [showArchived, setShowArchived] = useState(false)
  /** The project being dragged, and where it would land. */
  const [drag, setDrag] = useState<{ id: string; over?: string; after?: boolean } | null>(null)
  const ids = state.projects.map(p => p.id)
  const move = (id: string, to: number) => {
    const next = movedIds(ids, id, to)
    if (next.join() !== ids.join()) void cam().reorderProjects(next)
  }
  const drop = () => {
    if (drag?.over && drag.over !== drag.id) {
      const rest = ids.filter(x => x !== drag.id)
      move(drag.id, rest.indexOf(drag.over) + (drag.after ? 1 : 0))
    }
    setDrag(null)
  }
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

  const counts = useMemo(() => {
    const active = state.sessions.filter(s => !s.archived)
    return {
      attention: active.filter(s => s.status === 'needs-input' || s.status === 'error').length,
      working: active.filter(s => s.status === 'running' || s.status === 'handing-off').length,
      unread: active.filter(s => s.unread && s.status === 'idle').length,
    }
  }, [state.sessions])

  // A filter with nothing left in it switches itself off.
  useEffect(() => {
    if ((filter === 'attention' && counts.attention === 0) || (filter === 'working' && counts.working === 0)) setFilter('all')
  }, [filter, counts])

  const visible = (s: SessionView) => {
    if (s.archived && !showArchived) return false
    if (filter === 'attention') return s.status === 'needs-input' || s.status === 'error'
    if (filter === 'working') return s.status === 'running' || s.status === 'handing-off'
    return true
  }

  const selectedId = view.kind === 'session' ? view.id : undefined

  return (
    <aside className="sidebar">
      <div className="sidebar-top drag">
        <span className="brand">CamClaude</span>
      </div>
      <PcSwitch pcs={pcs} />

      <div className="sidebar-actions">
        <button className="side-button primary-ish" onClick={() => onNewSession()} title="New session (Ctrl+N)">
          <PlusIcon /> New session
        </button>
        <button className="side-button" onClick={onNewProject} title="New project (Ctrl+Shift+N)">
          <PlusIcon /> New project
        </button>
        <button
          className={`side-button ${view.kind === 'search' ? 'selected' : ''}`}
          onClick={() => onSelect({ kind: 'search' })}
          title="Search all conversations (Ctrl+K)"
        >
          <SearchIcon /> Search
        </button>
        {state.settings.sharedFolder && (
          <button
            className={`side-button ${view.kind === 'shared' ? 'selected' : ''}`}
            onClick={() => (cam().isRemote ? onSelect({ kind: 'shared' }) : void cam().openFolder(state.settings.sharedFolder))}
            title={cam().isRemote ? 'Files every device shares' : `Open ${state.settings.sharedFolder} in File Explorer`}
          >
            <FolderIcon /> Shared files
          </button>
        )}
      </div>

      <div className="glance" role="group" aria-label="Session status">
        <button
          className={`chip chip-attention ${filter === 'attention' ? 'on' : ''}`}
          disabled={counts.attention === 0}
          onClick={() => setFilter(f => (f === 'attention' ? 'all' : 'attention'))}
          title="Sessions waiting on you"
        >
          <StatusDot value="needs-input" /> {counts.attention} need you
        </button>
        <button
          className={`chip chip-working ${filter === 'working' ? 'on' : ''}`}
          disabled={counts.working === 0}
          onClick={() => setFilter(f => (f === 'working' ? 'all' : 'working'))}
          title="Sessions Claude is working in"
        >
          <StatusDot value="running" /> {counts.working} working
        </button>
        {counts.unread > 0 && (
          <span className="chip chip-static" title="Finished while you were elsewhere">
            <StatusDot value="unread" /> {counts.unread} new
          </span>
        )}
      </div>

      <nav className="projects">
        {state.projects.length === 0 && (
          <div className="empty-side">
            No projects yet.
            <button className="link" onClick={onNewProject}>
              Create one
            </button>
          </div>
        )}
        {state.projects.map((p, i) => (
          <ProjectGroup
            key={p.id}
            project={p}
            position={{ index: i, count: state.projects.length }}
            onMove={to => move(p.id, to)}
            drop={drag && drag.over === p.id && drag.id !== p.id ? (drag.after ? 'after' : 'before') : undefined}
            dragging={drag?.id === p.id}
            onDragStart={() => setDrag({ id: p.id })}
            onDragOver={after => setDrag(d => (d && (d.over !== p.id || d.after !== after) ? { ...d, over: p.id, after } : d))}
            onDrop={drop}
            onDragEnd={() => setDrag(null)}
            sessions={state.sessions
              .filter(s => s.projectId === p.id && visible(s))
              .sort((a, b) => Number(a.archived) - Number(b.archived) || b.lastActivity - a.lastActivity)}
            allForProject={state.sessions.filter(s => s.projectId === p.id && !s.archived)}
            usage={state.usage?.projects[p.id]}
            filtered={filter !== 'all'}
            selectedId={selectedId}
            now={now}
            onSelect={id => onSelect({ kind: 'session', id })}
            onNewSession={() => onNewSession(p.id)}
            onSettings={() => onProjectSettings(p.id)}
          />
        ))}
      </nav>

      <div className="sidebar-foot">
        <button
          className={`usage-open ${view.kind === 'usage' ? 'selected' : ''}`}
          onClick={() => onSelect({ kind: 'usage' })}
          title="Show usage by project"
        >
          <UsageBars windows={state.rateLimits} />
        </button>
        <div className="foot-row">
          <label className="toggle">
            <input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} />
            Show archived
          </label>
          <button className="icon-button" onClick={onSettings} title="Settings" aria-label="Settings">
            <GearIcon />
          </button>
        </div>
      </div>
    </aside>
  )
}

function ProjectGroup(props: {
  project: Project
  position: { index: number; count: number }
  onMove: (to: number) => void
  /** Where a dragged project would land against this one. */
  drop?: 'before' | 'after'
  dragging: boolean
  onDragStart: () => void
  onDragOver: (after: boolean) => void
  onDrop: () => void
  onDragEnd: () => void
  sessions: SessionView[]
  allForProject: SessionView[]
  usage?: UsageRow
  filtered: boolean
  selectedId?: string
  now: number
  onSelect: (id: string) => void
  onNewSession: () => void
  onSettings: () => void
}) {
  const { project, sessions, allForProject, filtered, selectedId, now } = props
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const headPress = useLongPress(at => setMenu(at)) // right-click, or long press on a phone
  if (filtered && sessions.length === 0) return null

  const collapsed = project.collapsed && !filtered
  const waiting = allForProject.filter(s => s.status === 'needs-input' || s.status === 'error').length
  const working = allForProject.filter(s => s.status === 'running' || s.status === 'handing-off').length

  const items: MenuItem[] = [
    { label: 'New session', onClick: props.onNewSession },
    { label: 'Project settings…', onClick: props.onSettings },
    ...(cam().isRemote ? [] : [{ label: 'Open folder', onClick: () => void cam().openFolder(project.folder) }]),
    { label: 'Move up', disabled: props.position.index === 0, onClick: () => props.onMove(props.position.index - 1) },
    { label: 'Move down', disabled: props.position.index === props.position.count - 1, onClick: () => props.onMove(props.position.index + 1) },
  ]

  return (
    <section
      className={['project', props.dragging && 'dragging', props.drop && `drop-${props.drop}`].filter(Boolean).join(' ')}
      onDragOver={e => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        const box = e.currentTarget.getBoundingClientRect()
        props.onDragOver(e.clientY > box.top + Math.min(box.height, 60) / 2)
      }}
      onDrop={e => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return
        e.preventDefault()
        props.onDrop()
      }}
    >
      <div
        className="project-head"
        draggable
        onDragStart={e => {
          e.dataTransfer.setData(DRAG_TYPE, project.id)
          e.dataTransfer.effectAllowed = 'move'
          props.onDragStart()
        }}
        onDragEnd={props.onDragEnd}
        {...headPress}
      >
        <button
          className="project-toggle"
          onClick={() => void cam().updateProject(project.id, { collapsed: !project.collapsed })}
          title={project.folder}
        >
          <ChevronIcon className={`chev ${collapsed ? '' : 'open'}`} size={14} />
          <span className="project-name">{project.name}</span>
          {collapsed && allForProject.length > 0 && (
            <span
              className="project-count"
              title={`${allForProject.length} unarchived session${allForProject.length === 1 ? '' : 's'}`}
              aria-label={`${allForProject.length} unarchived session${allForProject.length === 1 ? '' : 's'}`}
            >
              {allForProject.length}
            </span>
          )}
          {collapsed && waiting > 0 && <StatusDot value="needs-input" title={`${waiting} need your input`} />}
          {collapsed && working > 0 && <StatusDot value="running" title={`${working} working`} />}
          {props.usage && props.usage.total.costUsd > 0 && (
            <span
              className="project-cost"
              title={`${money(props.usage.total.costUsd)} all time, ${money(props.usage.week.costUsd)} this week (API list price)`}
            >
              {money(props.usage.total.costUsd)}
            </span>
          )}
        </button>
        <span className="project-tools">
          <span className="project-grip" title="Drag to reorder" aria-hidden="true">
            <GripIcon size={14} />
          </span>
          <button className="icon-button small" onClick={props.onNewSession} title="New session in this project" aria-label="New session">
            <PlusIcon size={14} />
          </button>
          <button
            className="icon-button small"
            onClick={e => setMenu({ x: e.clientX, y: e.clientY })}
            title="Project options"
            aria-label="Project options"
          >
            <MoreIcon size={14} />
          </button>
        </span>
        {menu && <Menu at={menu} items={items} onClose={() => setMenu(null)} />}
      </div>
      {!collapsed && (
        <ul className="session-list">
          {sessions.length === 0 && <li className="empty-project">No sessions</li>}
          {sessions.map(s => (
            <SessionRow key={s.id} s={s} selected={s.id === selectedId} now={now} onSelect={() => props.onSelect(s.id)} />
          ))}
        </ul>
      )}
    </section>
  )
}

function SessionRow({ s, selected, now, onSelect }: { s: SessionView; selected: boolean; now: number; onSelect: () => void }) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const rowPress = useLongPress(at => setMenu(at)) // right-click, or long press on a phone
  const ind = indicator(s)
  const items: MenuItem[] = s.archived
    ? [
        { label: 'Unarchive', onClick: () => void cam().unarchive(s.id) },
        { label: 'Remove from CamClaude', danger: true, onClick: () => void cam().remove(s.id) },
      ]
    : [
        { label: 'Rename', onClick: () => setRenaming(true) },
        { label: 'Hand off now', onClick: () => void cam().handoffNow(s.id) },
        { label: "Don't auto-archive", checked: !!s.keepActive, onClick: () => void cam().setKeepActive(s.id, !s.keepActive) },
        { label: 'Archive', onClick: () => void cam().archive(s.id) },
        { label: 'Remove from CamClaude', danger: true, onClick: () => void cam().remove(s.id) },
      ]
  return (
    <li>
      <div
        className={`session-row ${selected ? 'selected' : ''} ${s.archived ? 'archived' : ''} ind-${ind}`}
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && onSelect()}
        {...rowPress}
        title={`${s.title}\n${INDICATOR_LABEL[ind]}${s.archived ? ` · archived (${s.archivedReason ?? 'manual'})` : s.keepActive ? " · won't auto-archive" : ''}`}
      >
        {s.archived ? <ArchiveIcon size={12} className="row-archived" /> : <StatusDot value={ind} />}
        {renaming ? (
          <input
            className="rename-input"
            defaultValue={s.title}
            autoFocus
            onClick={e => e.stopPropagation()}
            onFocus={e => e.currentTarget.select()}
            onKeyDown={e => {
              e.stopPropagation()
              if (e.key === 'Enter') e.currentTarget.blur()
              if (e.key === 'Escape') {
                e.currentTarget.value = s.title
                e.currentTarget.blur()
              }
            }}
            onBlur={e => {
              setRenaming(false)
              if (e.currentTarget.value.trim() && e.currentTarget.value !== s.title) void cam().rename(s.id, e.currentTarget.value)
            }}
          />
        ) : (
          <span className="session-title" onDoubleClick={() => setRenaming(true)}>
            {s.title}
          </span>
        )}
        <span className="session-meta">
          {s.keepActive && !s.archived && <PinIcon size={11} className="row-kept" />}
          {ind === 'needs-input' ? <span className="badge-attn">!</span> : ago(s.lastActivity, now)}
        </span>
      </div>
      {menu && <Menu at={menu} items={items} onClose={() => setMenu(null)} />}
    </li>
  )
}

const WINDOW_NAMES: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly (Opus)',
  seven_day_sonnet: 'Weekly (Sonnet)',
}

function UsageBars({ windows }: { windows: RateWindow[] }) {
  const shown = windows.filter(w => WINDOW_NAMES[w.kind]).sort((a, b) => a.kind.localeCompare(b.kind))
  if (shown.length === 0) return <div className="usage-empty">Usage appears after the first reply.</div>
  return (
    <div className="usage">
      {shown.map(w => {
        const pct = Math.max(0, Math.min(100, w.percentUsed))
        const tone = pct >= 90 ? 'over' : pct >= 75 ? 'warn' : 'ok'
        return (
          <div key={w.kind} className="usage-row" title={w.resetsAt ? `Resets ${new Date(w.resetsAt).toLocaleString()}` : undefined}>
            <span className="usage-name">{WINDOW_NAMES[w.kind]}</span>
            <span className={`meter tone-${tone}`}>
              <span style={{ width: `${pct}%` }} />
            </span>
            <span className="usage-pct">
              {Math.round(pct)}%{w.resetsAt && w.kind === 'five_hour' ? ` · ${clock(w.resetsAt)}` : ''}
            </span>
          </div>
        )
      })}
    </div>
  )
}
