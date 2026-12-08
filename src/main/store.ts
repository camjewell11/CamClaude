// The app's own records: projects, sessions, and settings, in one JSON file under userData.
// Conversation transcripts stay where Claude Code keeps them (~/.claude/projects).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { DEFAULT_SETTINGS, type Project, type RateWindow, type SessionRecord, type Settings } from '../shared/types.ts'
import { cleanModelChoices, type ModelChoice } from '../shared/models.ts'

interface StoreData {
  version: 1
  projects: Project[]
  sessions: SessionRecord[]
  settings: Settings
  /** The plan's usage windows as last seen, so the sidebar has them right after a restart. */
  rateLimits: RateWindow[]
  /** The models Claude Code listed last, so the model picker has them before a session starts. */
  models: ModelChoice[]
  /** Small one-off flags, like hints already shown. */
  flags: Record<string, unknown>
}

export class Store {
  private data: StoreData
  private readonly file: string
  private timer: NodeJS.Timeout | undefined

  constructor(dir: string, defaultProjectsRoot: string) {
    this.file = join(dir, 'camclaude.json')
    this.data = this.load(defaultProjectsRoot)
  }

  private load(defaultProjectsRoot: string): StoreData {
    let parsed: Partial<StoreData> = {}
    try {
      // Strip a byte-order mark: editors like Notepad add one, and JSON.parse rejects it.
      parsed = JSON.parse(readFileSync(this.file, 'utf8').replace(/^﻿/, '')) as Partial<StoreData>
    } catch {
      // First run, or an unreadable file: start empty. A corrupt file is kept as .bad.
      try {
        renameSync(this.file, `${this.file}.bad`)
      } catch {
        // Nothing to keep.
      }
    }
    const settings = { ...DEFAULT_SETTINGS, ...(parsed.settings ?? {}) }
    if (!settings.projectsRoot) settings.projectsRoot = defaultProjectsRoot
    return {
      version: 1,
      projects: parsed.projects ?? [],
      // No Claude Code process survives a restart, so nothing is running or waiting any more.
      sessions: (parsed.sessions ?? []).map(s =>
        s.status === 'running' || s.status === 'needs-input' || s.status === 'handing-off'
          ? { ...s, status: 'idle' as const }
          : s,
      ),
      settings,
      rateLimits: parsed.rateLimits ?? [],
      models: cleanModelChoices(parsed.models),
      flags: parsed.flags ?? {},
    }
  }

  get(flag: string): unknown {
    return this.data.flags[flag]
  }
  set(flag: string, value: unknown): void {
    this.data.flags[flag] = value
    this.save()
  }

  get rateLimits(): RateWindow[] {
    return this.data.rateLimits
  }
  setRateLimits(windows: RateWindow[]): void {
    this.data.rateLimits = windows
    this.save()
  }

  get models(): ModelChoice[] {
    return this.data.models
  }
  setModels(models: ModelChoice[]): void {
    this.data.models = models
    this.save()
  }

  get projects(): Project[] {
    return this.data.projects
  }
  get sessions(): SessionRecord[] {
    return this.data.sessions
  }
  get settings(): Settings {
    return this.data.settings
  }

  project(id: string): Project | undefined {
    return this.data.projects.find(p => p.id === id)
  }
  session(id: string): SessionRecord | undefined {
    return this.data.sessions.find(s => s.id === id)
  }

  addProject(p: Project): void {
    this.data.projects.push(p)
    this.save()
  }
  updateProject(id: string, patch: Partial<Project>): Project | undefined {
    const p = this.project(id)
    if (!p) return undefined
    Object.assign(p, patch, { id })
    this.save()
    return p
  }
  /** Puts projects in the order of `ids`. Ids it doesn't know are ignored; projects it leaves out keep their order, after the rest. */
  reorderProjects(ids: readonly string[]): void {
    const rank = new Map<string, number>()
    for (const id of ids) if (typeof id === 'string' && !rank.has(id)) rank.set(id, rank.size)
    const before = this.data.projects.map(p => p.id).join()
    this.data.projects = this.data.projects
      .map((p, i) => ({ p, key: rank.get(p.id) ?? rank.size + i }))
      .sort((a, b) => a.key - b.key)
      .map(x => x.p)
    if (this.data.projects.map(p => p.id).join() !== before) this.save()
  }
  /** Removes the project and its session records from the app. Transcripts on disk stay. */
  removeProject(id: string): void {
    this.data.projects = this.data.projects.filter(p => p.id !== id)
    this.data.sessions = this.data.sessions.filter(s => s.projectId !== id)
    this.save()
  }

  addSession(s: SessionRecord): void {
    this.data.sessions.push(s)
    this.save()
  }
  updateSession(id: string, patch: Partial<SessionRecord>): SessionRecord | undefined {
    const s = this.session(id)
    if (!s) return undefined
    Object.assign(s, patch, { id })
    this.save()
    return s
  }
  removeSession(id: string): void {
    this.data.sessions = this.data.sessions.filter(s => s.id !== id)
    this.save()
  }

  updateSettings(patch: Partial<Settings>): Settings {
    Object.assign(this.data.settings, patch)
    this.save()
    return this.data.settings
  }

  /** Writes soon; many updates in a row become one write. */
  save(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, 250)
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2))
    renameSync(tmp, this.file)
  }
}
