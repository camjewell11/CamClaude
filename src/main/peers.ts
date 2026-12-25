// Other PCs whose CamClaude a phone can reach through this one. The phone keeps its one connection
// to this PC; this PC signs in to the other with that PC's connect link and passes messages on.
// The links hold access tokens, so they live in their own file and never go into the app state.

import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { request as requestTls } from 'node:https'

import { WebSocket } from 'ws'

import type { InvokeChannel, WireToClient, WireToServer } from '../shared/api.ts'
import type { PcSetup, PcStatus, SessionView } from '../shared/types.ts'
import { parseConnectLink } from './clientLink.ts'

interface Peer {
  id: string
  name: string
  link: string
}

const RETRY_MS = 5000
const PING_MS = 10_000
const CALL_MS = 60_000

/** Marks a connection from another PC, which must not count as a phone (see RemoteServer.watch). */
export const PEER_HEADER = 'x-camclaude-peer'

/** Sessions that need you: the same rule as the sidebar's "need you" chip. */
export const countWaiting = (sessions: Pick<SessionView, 'archived' | 'status'>[]) =>
  sessions.filter(s => !s.archived && (s.status === 'needs-input' || s.status === 'error')).length

const cookieFor = (peer: Peer) => `camclaude_token=${encodeURIComponent(new URL(peer.link).searchParams.get('t') ?? '')}`

interface LinkEvents {
  up: () => void
  message: (raw: string) => void
  /** Called after every failed attempt and every drop. `rejected`: that PC turned down the token. */
  down: (rejected: boolean) => void
}

/** A socket to another PC that reconnects until it's closed. */
class PeerLink {
  private ws: WebSocket | null = null
  private retry: NodeJS.Timeout | undefined
  private closed = false
  private readonly peer: Peer
  private readonly on: LinkEvents

  constructor(peer: Peer, on: LinkEvents) {
    this.peer = peer
    this.on = on
    this.connect()
  }

  private connect(): void {
    const { origin } = new URL(this.peer.link)
    const ws = new WebSocket(`${origin.replace(/^http/, 'ws')}/ws`, {
      origin,
      headers: { Cookie: cookieFor(this.peer), [PEER_HEADER]: '1' },
      handshakeTimeout: 6000,
    })
    this.ws = ws
    let rejected = false
    let alive = true
    // A PC that goes to sleep never closes its sockets, so ask.
    const ping = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (!alive) return ws.terminate()
      alive = false
      ws.ping()
    }, PING_MS)
    ws.on('pong', () => (alive = true))
    ws.on('open', () => !this.closed && this.on.up())
    ws.on('message', data => !this.closed && this.on.message(data.toString()))
    ws.on('error', err => (rejected = / 401$/.test(err.message)))
    ws.on('close', () => {
      clearInterval(ping)
      if (this.closed) return
      this.retry = setTimeout(() => this.connect(), RETRY_MS)
      this.on.down(rejected)
    })
  }

  /** False when the other PC isn't connected right now. */
  send(raw: string): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(raw)
    return true
  }

  close(): void {
    this.closed = true
    clearTimeout(this.retry)
    this.ws?.close()
  }
}

/** Calls the CamApi of another PC. */
export type PeerCall = (method: InvokeChannel, ...args: unknown[]) => Promise<unknown>

export interface Relay {
  message: (raw: string) => void
  close: () => void
}

export class PeerHub {
  private peers: Peer[] = []
  private readonly watches = new Map<string, { link: PeerLink; online: boolean; waiting: number }>()
  private readonly relays = new Set<{ pc: string; end: () => void }>()
  private watching = false
  private readonly file: string
  private readonly log: (line: string) => void
  /** The list or a status changed. */
  onChange: () => void = () => undefined

  constructor(file: string, log: (line: string) => void) {
    this.file = file
    this.log = log
    try {
      const data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { peers?: Peer[] }
      this.peers = (data.peers ?? []).filter(p => p.id && p.name && 'link' in parseConnectLink(String(p.link)))
    } catch {
      // None yet.
    }
  }

  list(): PcSetup[] {
    return this.peers.map(p => ({ id: p.id, name: p.name, host: new URL(p.link).host }))
  }

  status(): PcStatus[] {
    return this.peers.map(p => {
      const w = this.watches.get(p.id)
      return { id: p.id, name: p.name, online: w?.online ?? false, waiting: w?.online ? w.waiting : 0 }
    })
  }

  /** Adds a PC, or gives one already in the list its new link and name. */
  add(name: string, link: string): void {
    const host = new URL(link).host
    const old = this.peers.find(p => new URL(p.link).host === host)
    const peer = { id: old?.id ?? randomUUID(), name, link }
    if (old) this.unwatch(old.id)
    this.peers = old ? this.peers.map(p => (p === old ? peer : p)) : [...this.peers, peer]
    this.save()
    if (old) this.endRelays(old.id)
  }

  remove(id: string): void {
    this.unwatch(id)
    this.peers = this.peers.filter(p => p.id !== id)
    this.save()
    this.endRelays(id)
  }

  /** Drops the phones looking at a PC whose link changed or went away; they reconnect and find out. */
  private endRelays(id: string): void {
    for (const r of [...this.relays]) if (r.pc === id) r.end()
  }

  private save(): void {
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ peers: this.peers }, null, 2))
    renameSync(`${this.file}.tmp`, this.file)
    this.watch(this.watching)
    this.onChange()
  }

  /** Follows each PC's waiting count while a phone is connected. */
  watch(on: boolean): void {
    this.watching = on
    if (!on) {
      for (const id of [...this.watches.keys()]) this.unwatch(id)
      return
    }
    for (const peer of this.peers) {
      if (this.watches.has(peer.id)) continue
      const update = (online: boolean, waiting: number) => {
        const w = this.watches.get(peer.id)
        if (!w || (w.online === online && w.waiting === waiting)) return
        Object.assign(w, { online, waiting })
        this.onChange()
      }
      const link: PeerLink = new PeerLink(peer, {
        up: () => {
          update(true, 0)
          link.send(JSON.stringify({ id: 0, method: 'getState', args: [] } satisfies WireToServer))
        },
        message: raw => {
          try {
            const msg = JSON.parse(raw) as WireToClient
            const state = 'event' in msg ? (msg.event === 'state' ? msg.payload : undefined) : msg.result
            const sessions = (state as { sessions?: SessionView[] } | undefined)?.sessions
            if (Array.isArray(sessions)) update(true, countWaiting(sessions))
          } catch {
            // Not a message this version knows.
          }
        },
        down: () => update(false, 0),
      })
      this.watches.set(peer.id, { link, online: false, waiting: 0 })
    }
  }

  private unwatch(id: string): void {
    this.watches.get(id)?.link.close()
    this.watches.delete(id)
  }

  /**
   * Connects one phone to another PC. `send` reaches the phone, and `end` hangs up on it.
   * Null when the PC isn't in the list.
   */
  relay(id: string, send: (raw: string) => void, end: () => void): Relay | null {
    const peer = this.peers.find(p => p.id === id)
    if (!peer) return null
    const tell = (online: boolean, rejected = false) =>
      send(JSON.stringify({ event: 'pc', payload: { online, rejected } } satisfies WireToClient))
    let wasUp: boolean | undefined
    const link = new PeerLink(peer, {
      up: () => {
        wasUp = true
        tell(true)
      },
      // That PC's own list of PCs isn't this phone's list.
      message: raw => {
        if (!raw.startsWith('{"event":"pc')) send(raw)
      },
      down: rejected => {
        if (wasUp !== false) this.log(`remote: ${peer.name} ${rejected ? 'rejected its link' : "can't be reached"}`)
        wasUp = false
        tell(false, rejected)
      },
    })
    const entry = { pc: id, end }
    this.relays.add(entry)
    return {
      message: raw => {
        if (link.send(raw)) return
        try {
          const { id: call } = JSON.parse(raw) as WireToServer
          send(JSON.stringify({ id: call, error: `Can't reach ${peer.name}.` } satisfies WireToClient))
        } catch {
          // Nothing to answer.
        }
      },
      close: () => {
        this.relays.delete(entry)
        link.close()
      },
    }
  }

  /** Runs `fn` with a connection to another PC, then hangs up. Throws when that PC can't be reached. */
  async use<T>(id: string, fn: (call: PeerCall) => Promise<T>): Promise<T> {
    const peer = this.peers.find(p => p.id === id)
    if (!peer) throw new Error('That PC was removed.')
    const calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
    let nextId = 1
    let link: PeerLink | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        link = new PeerLink(peer, {
          up: resolve,
          message: raw => {
            let msg: WireToClient
            try {
              msg = JSON.parse(raw) as WireToClient
            } catch {
              return // Not a message this version knows.
            }
            if ('event' in msg) return
            const waiting = calls.get(msg.id)
            calls.delete(msg.id)
            if (msg.error !== undefined) waiting?.reject(new Error(msg.error))
            else waiting?.resolve(msg.result)
          },
          down: rejected => {
            const err = new Error(
              rejected
                ? `${peer.name} rejected its saved link. Add its new link in Settings.`
                : `Can't reach ${peer.name}. It must be on and awake, with CamClaude running and phone access on.`,
            )
            reject(err)
            for (const c of calls.values()) c.reject(err)
            calls.clear()
          },
        })
      })
      return await fn((method, ...args) => {
        const call = nextId++
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            calls.delete(call)
            reject(new Error(`${peer.name} didn't answer in time.`))
          }, CALL_MS)
          const done =
            <A>(f: (a: A) => void) =>
            (a: A) => {
              clearTimeout(timer)
              f(a)
            }
          calls.set(call, { resolve: done(resolve), reject: done(reject) })
          if (link?.send(JSON.stringify({ id: call, method, args } satisfies WireToServer))) return
          calls.delete(call)
          done(reject)(new Error(`Lost the connection to ${peer.name}.`))
        })
      })
    } finally {
      link?.close()
    }
  }

  /** Passes a shared-file download or upload on to another PC. False when it isn't in the list. */
  forward(id: string, req: IncomingMessage, res: ServerResponse): boolean {
    const peer = this.peers.find(p => p.id === id)
    if (!peer) return false
    const base = new URL(peer.link)
    const target = new URL(new URL(req.url ?? '/', 'http://x').pathname, base.origin)
    const headers: Record<string, string> = { Cookie: cookieFor(peer), Origin: base.origin }
    if (req.headers['content-length']) headers['Content-Length'] = req.headers['content-length']
    const out = (target.protocol === 'https:' ? requestTls : request)(target, { method: req.method, headers }, back => {
      res.writeHead(back.statusCode ?? 502, back.headers)
      back.pipe(res)
      back.on('error', () => res.destroy())
    })
    out.setTimeout(30_000, () => out.destroy(new Error('timed out')))
    out.on('error', err => {
      this.log(`remote: shared ${req.method} through ${peer.name} failed: ${err.message}`)
      if (res.headersSent) return void res.destroy()
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`Can't reach ${peer.name}.`)
    })
    res.on('close', () => !res.writableFinished && out.destroy())
    req.pipe(out)
    return true
  }
}
