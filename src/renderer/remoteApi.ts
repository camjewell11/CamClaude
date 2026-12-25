// window.cam for a browser on another device: the same API, carried over a WebSocket to the PC.
// The cookie set by the connect link authenticates the socket.

import type { PcStatus } from '@shared/types'
import { INVOKE_CHANNELS, type CamApi, type LinkState, type WireToClient, type WireToServer } from '@shared/api'

type Listener = (value: never) => void

/** The PC this device last looked at, so reopening the app goes back to it. */
const PC_KEY = 'camclaude.pc'

export function createRemoteApi(): CamApi {
  let ws: WebSocket | null = null
  let nextId = 1
  let delay = 500
  let link: LinkState | null = null // null while connecting
  let retry: ReturnType<typeof setTimeout> | undefined
  let pc = localStorage.getItem(PC_KEY) ?? ''
  let pcs: PcStatus[] = []
  const calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  const queue: string[] = []
  const listeners: Record<string, Set<Listener>> = {
    state: new Set(),
    chat: new Set(),
    handoff: new Set(),
    select: new Set(),
    connection: new Set(),
    pcs: new Set(),
    pc: new Set(),
  }

  const emit = (event: string, value: unknown) => {
    for (const cb of listeners[event] ?? []) (cb as (v: unknown) => void)(value)
  }

  const setLink = (value: LinkState) => {
    if (link === value) return
    link = value
    emit('connection', value)
  }

  /** The chosen PC is reachable: send what waited, and refresh, since anything may have changed. */
  const ready = () => {
    setLink('up')
    while (queue.length) ws?.send(queue.shift()!)
    void call('getState', []).then(
      s => emit('state', s),
      () => undefined,
    )
  }

  const dropCalls = (why: string) => {
    for (const p of calls.values()) p.reject(new Error(why))
    calls.clear()
    queue.length = 0
  }

  function selectPc(id: string) {
    if (id === pc) return
    pc = id
    if (id) localStorage.setItem(PC_KEY, id)
    else localStorage.removeItem(PC_KEY)
    link = null
    dropCalls('Switched to another PC.')
    delay = 500
    const old = ws
    connect()
    old?.close()
    emit('pc', id)
  }

  function connect() {
    clearTimeout(retry)
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${pc ? `?pc=${encodeURIComponent(pc)}` : ''}`
    const socket = new WebSocket(url)
    ws = socket
    socket.onopen = () => {
      delay = 500
      if (ws === socket && !pc) ready() // another PC reports in with a 'pc' event
    }
    socket.onmessage = e => {
      if (ws !== socket) return
      const msg = JSON.parse(String(e.data)) as WireToClient
      if ('event' in msg) {
        if (msg.event === 'pcs') pcs = msg.payload
        if (msg.event === 'pc') {
          if (msg.payload.gone) selectPc('')
          else if (msg.payload.online) ready()
          else {
            setLink('pc-down')
            dropCalls("Can't reach that PC.")
          }
          return
        }
        emit(msg.event, msg.payload)
        return
      }
      const pending = calls.get(msg.id)
      if (!pending) return
      calls.delete(msg.id)
      if (msg.error !== undefined) pending.reject(new Error(msg.error))
      else pending.resolve(msg.result)
    }
    socket.onclose = () => {
      if (ws !== socket) return
      setLink('down')
      dropCalls('Lost the connection to the PC.')
      retry = setTimeout(connect, delay)
      delay = Math.min(delay * 2, 10_000)
    }
  }

  function call(method: WireToServer['method'], args: unknown[]): Promise<unknown> {
    const id = nextId++
    const data = JSON.stringify({ id, method, args } satisfies WireToServer)
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject })
      if (link === 'up' && ws?.readyState === WebSocket.OPEN) ws.send(data)
      else queue.push(data)
    })
  }

  const on = (event: string) => (cb: Listener) => {
    listeners[event].add(cb)
    return () => {
      listeners[event].delete(cb)
    }
  }

  // Coming back to the tab (phone unlocked): reconnect at once instead of waiting out the backoff.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && ws && ws.readyState === WebSocket.CLOSED) {
      delay = 500
      connect()
    }
  })

  connect()

  const invokers: Record<string, unknown> = Object.fromEntries(
    INVOKE_CHANNELS.map(name => [name, (...args: unknown[]) => call(name, args)]),
  )
  return {
    ...invokers,
    pickFolder: async () => null,
    openFolder: async () => undefined,
    onState: on('state'),
    onChat: on('chat'),
    onHandoff: on('handoff'),
    onSelect: on('select'),
    onConnection: on('connection'),
    onPcs: (cb: (list: PcStatus[]) => void) => {
      if (pcs.length) cb(pcs)
      return on('pcs')(cb as Listener)
    },
    onPcChange: on('pc'),
    currentPc: () => pc,
    selectPc,
    isRemote: true,
  } as unknown as CamApi
}
