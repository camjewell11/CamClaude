// Serves the CamClaude UI to other devices (a phone) and bridges its calls over a WebSocket.
// Anyone who can use this can run commands on this PC through Claude, so: off by default, a
// 256-bit token in the connect link, an HttpOnly SameSite=Strict cookie after that, an Origin
// check on the socket, and by default it listens only on Tailscale addresses and localhost.

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import QRCode from 'qrcode'
import { WebSocket, WebSocketServer } from 'ws'

import { PEER_HEADER, type PeerHub, type Relay } from './peers.ts'
import { resolveShared, saveShared } from './sharedFolder.ts'
import { DESKTOP_ONLY, INVOKE_CHANNELS, type InvokeChannel, type WireToClient, type WireToServer } from '../shared/api.ts'
import type { PcStatus, RemoteInfo, Settings } from '../shared/types.ts'

type RemoteSettings = Pick<Settings, 'remoteEnabled' | 'remotePort' | 'remoteScope' | 'remoteToken'>

export interface RemoteDeps {
  /** The built renderer (out/renderer). */
  staticDir: string
  /** The shared folder's path, or '' when none is set. */
  sharedFolder: () => string
  invoke: (viewer: string, method: InvokeChannel, args: unknown[]) => Promise<unknown>
  onDisconnect: (viewer: string) => void
  peers: PeerHub
  /** Every PC a phone can choose, this one first. */
  pcs: () => PcStatus[]
  log: (line: string) => void
}

const COOKIE = 'camclaude_token'
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
}
const CHANNELS = new Set<string>(INVOKE_CHANNELS)
const BLOCKED = new Set<string>(DESKTOP_ONLY)

export const newToken = () => randomBytes(32).toString('base64url')

/** This PC's Tailscale addresses (100.64.0.0/10). */
export function tailscaleAddresses(): string[] {
  const out: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue
      const [p, q] = a.address.split('.').map(Number)
      if (p === 100 && q >= 64 && q <= 127) out.push(a.address)
    }
  }
  return out
}

export function lanAddresses(): string[] {
  const out: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.push(a.address)
    }
  }
  return out
}

function readCookie(req: IncomingMessage, name: string): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return decodeURIComponent(v.join('='))
  }
  return ''
}

function sameOrigin(req: IncomingMessage): boolean {
  const { origin, host } = req.headers
  return !!origin && !!host && URL.canParse(origin) && new URL(origin).host === host
}

export class RemoteServer {
  private servers: Server[] = []
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 }) // room for photos
  private readonly clients = new Map<WebSocket, { viewer: string; alive: boolean; relay: Relay | null; peer: boolean }>()
  private settings: RemoteSettings | null = null
  private error: string | undefined
  private lastPcs = ''
  private heartbeat: NodeJS.Timeout | undefined
  private readonly deps: RemoteDeps

  constructor(deps: RemoteDeps) {
    this.deps = deps
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req))
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  /** Starts, restarts, or stops the server to match the settings. */
  async apply(s: RemoteSettings): Promise<void> {
    await this.stop()
    this.settings = { ...s }
    this.error = undefined
    if (!s.remoteEnabled || !s.remoteToken) return

    const tailscale = tailscaleAddresses()
    const hosts = s.remoteScope === 'all' ? ['0.0.0.0'] : [...tailscale, '127.0.0.1']
    if (s.remoteScope === 'tailscale' && tailscale.length === 0) {
      this.error =
        "Tailscale isn't connected on this PC, so only this PC can connect. Install Tailscale and sign in " +
        'on both devices, or choose “Any network” to allow your Wi-Fi.'
    }
    for (const host of hosts) {
      const server = createServer((req, res) => void this.onRequest(req, res))
      server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head))
      try {
        await new Promise<void>((ok, fail) => {
          server.once('error', fail)
          server.listen(s.remotePort, host, () => {
            server.off('error', fail)
            ok()
          })
        })
        this.servers.push(server)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        this.error =
          code === 'EADDRINUSE'
            ? `Port ${s.remotePort} is already in use. Choose another port.`
            : `Couldn't listen on ${host}:${s.remotePort}: ${String(err)}`
        this.deps.log(`remote: ${this.error}`)
      }
    }
    this.heartbeat = setInterval(() => this.ping(), 30_000)
    if (this.servers.length) this.deps.log(`remote: listening on ${hosts.join(', ')} port ${s.remotePort}`)
  }

  async stop(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat)
    for (const [ws, c] of this.clients) {
      c.relay?.close()
      ws.close(1001, 'Server stopped')
    }
    this.clients.clear()
    this.deps.peers.watch(false)
    await Promise.all(
      this.servers.map(
        s =>
          new Promise<void>(r => {
            s.closeAllConnections()
            s.close(() => r())
          }),
      ),
    )
    this.servers = []
  }

  async info(): Promise<RemoteInfo> {
    const s = this.settings
    const hasTailscale = tailscaleAddresses().length > 0
    if (!s?.remoteEnabled || this.servers.length === 0) {
      return { running: false, urls: [], error: this.error, hasTailscale, clients: 0 }
    }
    const hosts = s.remoteScope === 'all' ? [...new Set([...tailscaleAddresses(), ...lanAddresses()])] : tailscaleAddresses()
    if (hosts.length === 0) hosts.push('localhost')
    const urls = hosts.map(h => `http://${h}:${s.remotePort}/?t=${encodeURIComponent(s.remoteToken)}`)
    let qr: string | undefined
    // A localhost link is no use on a phone, so it gets no QR code.
    if (hosts[0] !== 'localhost') {
      try {
        qr = await QRCode.toDataURL(urls[0], { margin: 1, width: 220, errorCorrectionLevel: 'M' })
      } catch {
        // The links still work without the picture.
      }
    }
    return { running: true, urls, qr, error: this.error, hasTailscale, clients: this.phones() }
  }

  broadcast(event: 'state' | 'chat' | 'handoff' | 'select', payload: unknown): void {
    if (this.clients.size === 0) return
    const data = JSON.stringify({ event, payload } satisfies WireToClient)
    // A phone looking at another PC gets that PC's events instead.
    for (const [ws, c] of this.clients) if (!c.relay && ws.readyState === WebSocket.OPEN) ws.send(data)
  }

  /** Tells every phone which PCs it can choose, when that changed. */
  pushPcs(): void {
    if (this.clients.size === 0) return
    const data = JSON.stringify({ event: 'pcs', payload: this.deps.pcs() } satisfies WireToClient)
    if (data === this.lastPcs) return
    this.lastPcs = data
    for (const ws of this.clients.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(data)
  }

  /** Connected devices, not counting other PCs. */
  private phones(): number {
    return [...this.clients.values()].filter(c => !c.peer).length
  }

  /**
   * Follows the other PCs while a phone is connected. Another PC doesn't count: two PCs that list
   * each other would keep each other's connections open forever.
   */
  private watch(): void {
    const on = this.phones() > 0
    this.deps.peers.watch(on)
    if (!on) this.lastPcs = ''
  }

  // ---- auth --------------------------------------------------------------------------------

  private tokenOk(candidate: string): boolean {
    const real = this.settings?.remoteToken ?? ''
    if (!real || !candidate) return false
    const a = Buffer.from(candidate)
    const b = Buffer.from(real)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  private authed(req: IncomingMessage): boolean {
    return this.tokenOk(readCookie(req, COOKIE))
  }

  // ---- HTTP --------------------------------------------------------------------------------

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer') // the token travels in the link
    res.setHeader('X-Frame-Options', 'DENY')
    if (req.url?.startsWith('/shared/')) return this.shared(req, res)
    if (req.method !== 'GET' && req.method !== 'HEAD') return this.plain(res, 405, 'Method not allowed')

    const url = new URL(req.url ?? '/', 'http://x')
    const t = url.searchParams.get('t')

    // The connect link: trade the token for a cookie, then drop it from the address bar.
    if (url.pathname === '/' && t !== null) {
      if (!this.tokenOk(t)) return this.denied(res)
      res.setHeader(
        'Set-Cookie',
        `${COOKIE}=${encodeURIComponent(t)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
      )
      res.writeHead(302, { Location: '/' })
      res.end()
      return
    }
    // Home-screen apps (iOS) keep their own cookies, so the manifest starts at the connect link.
    if (url.pathname === '/manifest.webmanifest') {
      if (!t || !this.tokenOk(t)) return this.plain(res, 404, 'Not found')
      res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-store' })
      res.end(
        JSON.stringify({
          name: 'CamClaude',
          short_name: 'CamClaude',
          start_url: `/?t=${encodeURIComponent(t)}`,
          display: 'standalone',
          background_color: '#262624',
          theme_color: '#262624',
          icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
        }),
      )
      return
    }
    if (url.pathname === '/icon.svg') return this.file(res, 'icon.svg')
    if (!this.authed(req)) return this.denied(res)
    if (url.pathname === '/' || url.pathname === '/index.html') return this.index(res)
    return this.file(res, decodeURIComponent(url.pathname.slice(1)))
  }

  private async index(res: ServerResponse): Promise<void> {
    try {
      const html = await readFile(join(this.deps.staticDir, 'index.html'), 'utf8')
      const token = encodeURIComponent(this.settings?.remoteToken ?? '')
      const head = [
        `<link rel="manifest" href="/manifest.webmanifest?t=${token}" />`,
        '<link rel="icon" href="/icon.svg" />',
        '<link rel="apple-touch-icon" href="/icon.svg" />',
        // The status bar takes the page's own background, light or dark, so it reads as one surface.
        // "default" keeps the status bar text dark on a light page; "black-translucent" made it
        // white, which is unreadable on the light theme.
        '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#faf9f5" />',
        '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#262624" />',
        '<meta name="apple-mobile-web-app-capable" content="yes" />',
        '<meta name="mobile-web-app-capable" content="yes" />',
        '<meta name="apple-mobile-web-app-status-bar-style" content="default" />',
      ].join('\n    ')
      res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store' })
      res.end(html.replace('</head>', `    ${head}\n  </head>`))
    } catch {
      this.plain(res, 503, 'The CamClaude UI is not built. Run `npm run build` on the PC, then reload.')
    }
  }

  private async file(res: ServerResponse, rel: string): Promise<void> {
    const root = resolve(this.deps.staticDir)
    const path = resolve(root, rel)
    if (path !== root && !path.startsWith(root + sep)) return this.plain(res, 404, 'Not found')
    try {
      const body = await readFile(path)
      const immutable = rel.startsWith('assets/') // hashed file names
      res.writeHead(200, {
        'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
        'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      })
      res.end(body)
    } catch {
      this.plain(res, 404, 'Not found')
    }
  }

  /** GET /shared/<path> downloads a file; PUT /shared/<folder>/<name> uploads one. */
  private async shared(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authed(req)) return this.denied(res)
    const pc = new URL(req.url ?? '/', 'http://x').searchParams.get('pc')
    if (pc) {
      if (req.method === 'PUT' && !sameOrigin(req)) return this.plain(res, 403, 'Wrong origin')
      if (!this.deps.peers.forward(pc, req, res)) this.plain(res, 404, 'That PC was removed.')
      return
    }
    const root = this.deps.sharedFolder()
    try {
      const rel = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.slice('/shared/'.length))
      if (req.method === 'PUT') {
        if (!sameOrigin(req)) return this.plain(res, 403, 'Wrong origin')
        const cut = rel.lastIndexOf('/')
        const name = await saveShared(root, rel.slice(0, Math.max(cut, 0)), rel.slice(cut + 1), req)
        this.deps.log(`remote: saved ${name} to the shared folder`)
        return this.plain(res, 201, name)
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return this.plain(res, 405, 'Method not allowed')
      const path = resolveShared(root, rel)
      const info = await stat(path)
      if (!info.isFile()) return this.plain(res, 404, 'Not found')
      // Always a download: a shared HTML file must never run as part of this page.
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': info.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(path)).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)}`,
        'Cache-Control': 'no-store',
      })
      if (req.method === 'HEAD') return void res.end()
      await pipeline(createReadStream(path), res)
    } catch (err) {
      this.deps.log(`remote: shared ${req.method} failed: ${String(err)}`)
      if (res.headersSent || res.destroyed) return void res.destroy()
      const code = (err as NodeJS.ErrnoException).code
      this.plain(res, code === 'ENOENT' ? 404 : 400, code === 'ENOENT' ? 'Not found' : err instanceof Error ? err.message : String(err))
    }
  }

  private plain(res: ServerResponse, status: number, text: string): void {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(text)
  }

  private denied(res: ServerResponse): void {
    res.writeHead(401, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store' })
    res.end(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>CamClaude</title><body style="font:16px system-ui;padding:24px;background:#262624;color:#e8e6dc">' +
        '<h2 style="font-weight:600">Not connected</h2><p>Open the link from CamClaude on your PC ' +
        '(Settings, Remote access), or scan its QR code. If the link stopped working, it was regenerated.</p>',
    )
  }

  // ---- WebSocket ---------------------------------------------------------------------------

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname !== '/ws' || !this.authed(req) || !sameOrigin(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit('connection', ws, req))
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const viewer = `remote:${randomUUID()}`
    const send = (msg: WireToClient) => ws.send(JSON.stringify(msg))
    const pc = new URL(req.url ?? '/', 'http://x').searchParams.get('pc')
    const relay = pc
      ? this.deps.peers.relay(
          pc,
          raw => {
            if (ws.readyState === WebSocket.OPEN) ws.send(raw)
          },
          () => ws.close(),
        )
      : null
    this.clients.set(ws, { viewer, alive: true, relay, peer: req.headers[PEER_HEADER] !== undefined })
    this.watch()
    send({ event: 'pcs', payload: this.deps.pcs() })
    if (pc && !relay) send({ event: 'pc', payload: { online: false, gone: true } })
    this.deps.log(`remote: ${viewer} connected (${this.clients.size} now)`)
    ws.on('pong', () => {
      const c = this.clients.get(ws)
      if (c) c.alive = true
    })
    ws.on('message', data => {
      if (relay) relay.message(data.toString())
      else if (!pc) void this.onMessage(ws, viewer, data.toString())
    })
    ws.on('close', () => {
      relay?.close()
      this.clients.delete(ws)
      this.watch()
      this.deps.onDisconnect(viewer)
    })
    ws.on('error', err => this.deps.log(`remote: socket error ${String(err)}`))
  }

  private async onMessage(ws: WebSocket, viewer: string, raw: string): Promise<void> {
    let msg: WireToServer
    try {
      msg = JSON.parse(raw) as WireToServer
    } catch {
      return
    }
    const reply = (r: WireToClient) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(r))
    if (typeof msg.id !== 'number' || !CHANNELS.has(msg.method) || BLOCKED.has(msg.method) || !Array.isArray(msg.args)) {
      reply({ id: msg.id, error: `Not available remotely: ${String(msg.method)}` })
      return
    }
    try {
      reply({ id: msg.id, result: await this.deps.invoke(viewer, msg.method, msg.args) })
    } catch (err) {
      reply({ id: msg.id, error: err instanceof Error ? err.message : String(err) })
    }
  }

  /** Drops phones that went away without closing (sleep, lost signal). */
  private ping(): void {
    for (const [ws, c] of this.clients) {
      if (!c.alive) {
        ws.terminate()
        continue
      }
      c.alive = false
      ws.ping()
    }
  }
}
