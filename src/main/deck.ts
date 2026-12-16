// Feeds a stream deck plugin (CamDeck): session status, permission prompts, and usage, over a
// WebSocket on 127.0.0.1. Unlike remote access this is always on, so it is locked down to this PC:
// it listens on loopback only, writes its port and a per-launch token to deck.json in userData
// (only processes running as this user can read it), and refuses any request carrying an Origin
// header, which every browser sends and a native client does not.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

import { WebSocket, WebSocketServer } from 'ws'

import type { AppState, SessionStatus } from '../shared/types.ts'

export interface DeckSession {
  id: string
  title: string
  project: string
  status: SessionStatus
  unread: boolean
  lastActivity: number
  /** The first open prompt, if any. Only permission prompts can be answered from the deck. */
  pending?: { requestId: string; kind: 'permission' | 'question'; toolName: string; title: string }
}

export interface DeckSummary {
  sessions: DeckSession[]
  /** Percent used of the five-hour and weekly windows, when Claude Code has reported them. */
  fiveHour?: number
  fiveHourResetsAt?: number
  weekly?: number
  /** API list-price cost since the week started, every project together. */
  weekCostUsd: number
}

/** What the deck sends. */
export type DeckCommand =
  | { op: 'respond'; sessionId: string; requestId: string; decision: 'allow' | 'deny' }
  | { op: 'show'; sessionId: string }

/** The slice of app state a deck needs: live, unarchived sessions and the usage headline. */
export function deckSummary(state: AppState): DeckSummary {
  const projectName = new Map(state.projects.map(p => [p.id, p.name]))
  const sessions = state.sessions
    .filter(s => !s.archived)
    .map((s): DeckSession => {
      const p = s.pending[0]
      return {
        id: s.id,
        title: s.title,
        project: projectName.get(s.projectId) ?? '',
        status: s.status,
        unread: s.unread,
        lastActivity: s.lastActivity,
        pending: p
          ? p.kind === 'permission'
            ? { requestId: p.requestId, kind: 'permission', toolName: p.toolName, title: p.title }
            : { requestId: p.requestId, kind: 'question', toolName: '', title: p.questions[0]?.question ?? 'Question' }
          : undefined,
      }
    })
  const five = state.rateLimits.find(w => w.kind === 'five_hour')
  const week = state.rateLimits.find(w => w.kind === 'seven_day')
  return {
    sessions,
    fiveHour: five?.percentUsed,
    fiveHourResetsAt: five?.resetsAt,
    weekly: week?.percentUsed,
    weekCostUsd: state.usage.all.week.costUsd,
  }
}

/** Parses a deck message; anything malformed is null. */
export function parseDeckCommand(raw: string): DeckCommand | null {
  let m: unknown
  try {
    m = JSON.parse(raw)
  } catch {
    return null
  }
  if (!m || typeof m !== 'object') return null
  const o = m as Record<string, unknown>
  if (o.op === 'show' && typeof o.sessionId === 'string') return { op: 'show', sessionId: o.sessionId }
  if (
    o.op === 'respond' &&
    typeof o.sessionId === 'string' &&
    typeof o.requestId === 'string' &&
    (o.decision === 'allow' || o.decision === 'deny')
  ) {
    return { op: 'respond', sessionId: o.sessionId, requestId: o.requestId, decision: o.decision }
  }
  return null
}

export interface DeckDeps {
  /** deck.json goes here. */
  file: string
  summary: () => DeckSummary
  run: (cmd: DeckCommand) => Promise<void>
  log: (line: string) => void
}

export class DeckServer {
  private server: Server | undefined
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
  private readonly token = randomBytes(32).toString('base64url')
  private readonly deps: DeckDeps
  private last = ''

  constructor(deps: DeckDeps) {
    this.deps = deps
    this.wss.on('connection', ws => this.onConnection(ws))
  }

  async start(): Promise<void> {
    const server = createServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head))
    await new Promise<void>((ok, fail) => {
      server.once('error', fail)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', fail)
        ok()
      })
    })
    this.server = server
    const { port } = server.address() as AddressInfo
    writeFileSync(this.deps.file, JSON.stringify({ port, token: this.token, pid: process.pid }))
    this.deps.log(`deck: listening on 127.0.0.1:${port}`)
  }

  stop(): void {
    for (const ws of this.wss.clients) ws.terminate()
    this.server?.close()
    this.server = undefined
    try {
      rmSync(this.deps.file, { force: true })
    } catch {
      // Stale files are harmless: the plugin just fails to connect and retries.
    }
  }

  /** Sends the summary to every deck, skipping it when nothing a deck shows has changed. */
  push(): void {
    if (this.wss.clients.size === 0) return
    const data = JSON.stringify({ event: 'state', payload: this.deps.summary() })
    if (data === this.last) return
    this.last = data
    for (const ws of this.wss.clients) if (ws.readyState === WebSocket.OPEN) ws.send(data)
  }

  private tokenOk(header: string | undefined): boolean {
    const given = Buffer.from((header ?? '').replace(/^Bearer\s+/i, ''))
    const real = Buffer.from(this.token)
    return given.length === real.length && timingSafeEqual(given, real)
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (req.url !== '/deck' || req.headers.origin !== undefined || !this.tokenOk(req.headers.authorization)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit('connection', ws, req))
  }

  private onConnection(ws: WebSocket): void {
    this.deps.log(`deck: connected (${this.wss.clients.size} now)`)
    ws.send(JSON.stringify({ event: 'state', payload: this.deps.summary() }))
    ws.on('message', data => {
      const cmd = parseDeckCommand(data.toString())
      if (!cmd) return
      this.deps.run(cmd).catch(err => this.deps.log(`deck: ${cmd.op} failed: ${String(err)}`))
    })
    ws.on('error', err => this.deps.log(`deck: socket error ${String(err)}`))
  }
}
