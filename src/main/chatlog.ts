// Turns Claude API messages (live from the SDK, or from a saved transcript) into chat items.

import {
  isImageMediaType,
  MAX_ATTACHMENTS,
  MAX_FILE_BASE64,
  MAX_IMAGE_BASE64,
  MAX_TOTAL_BASE64,
  type Attachment,
  type ChatItem,
} from '../shared/types.ts'

type Block = { type: string; [k: string]: unknown }
type ApiMessage = { role?: string; content?: string | Block[] }

const HANDOFF_PREFIX = "[CamClaude] You're continuing"
const HANDOFF_REQUEST_PREFIX = '[CamClaude] This session has reached'

/** Lines Claude Code writes into transcripts for its own bookkeeping, not typed by anyone. */
const isInternalText = (t: string) =>
  /^\s*<(command-name|command-message|local-command-stdout|local-command-stderr|system-reminder)>/.test(t) ||
  t.startsWith('Caveat: The messages below were generated')

/**
 * The note Claude Code adds as its own user-role message after a tool returns an image, for
 * example "[Image: original 1280x4427, displayed at 745x2576. Multiply coordinates by …]". It
 * belongs to that tool call, not to the person.
 */
const IMAGE_NOTE = /^\[Image: original \d+x\d+(?:[,.][^\]\n]*)?\]$/

const str = (v: unknown) => (typeof v === 'string' ? v : '')

export function toolSummary(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>
  const pick =
    str(i.command) ||
    str(i.file_path) ||
    str(i.notebook_path) ||
    str(i.pattern) ||
    str(i.url) ||
    str(i.query) ||
    str(i.description) ||
    str(i.prompt) ||
    str(Object.values(i).find(v => typeof v === 'string'))
  if (name === 'TodoWrite') return 'Update the task list'
  const oneLine = pick.replace(/\s+/g, ' ').trim()
  return oneLine.length > 140 ? `${oneLine.slice(0, 139)}…` : oneLine
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(b => {
        const block = b as Block
        if (block.type === 'text') return str(block.text)
        if (block.type === 'image') return '[image]'
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return content == null ? '' : JSON.stringify(content)
}

const MAX_RESULT = 20_000

/** PDFs up to this many pages (and this size) go to Claude inline. Longer ones are saved to disk, because inline pages are re-sent with every request and would fill the session. */
export const INLINE_PDF_PAGES = 20
export const INLINE_PDF_BASE64 = 10 * 1024 * 1024

/** The line that tells Claude about a file saved on disk; the chat shows it as a file chip. */
export const fileNote = (path: string) => `[Attached file: ${path}]`
const FILE_NOTE = /^\[Attached file: (.+)\]$/

const BASE64 = /^[A-Za-z0-9+/]+=*$/

/** Throws on attachments that can't be sent, so the error shows in the composer instead of failing the turn. */
export function checkAttachments(atts: readonly Attachment[]): void {
  if (atts.length > MAX_ATTACHMENTS) throw new Error(`Send at most ${MAX_ATTACHMENTS} files at a time.`)
  let total = 0
  for (const a of atts) {
    if (typeof a?.mediaType !== 'string' || typeof a.data !== 'string' || !BASE64.test(a.data)) {
      throw new Error(`${a?.name || 'An attachment'} could not be read.`)
    }
    if (isImageMediaType(a.mediaType)) {
      if (a.data.length > MAX_IMAGE_BASE64) throw new Error('An image is larger than 5 MB.')
    } else if (a.mediaType.startsWith('image/') && !a.name) {
      throw new Error('Images must be JPEG, PNG, GIF, or WebP.')
    } else if (a.data.length > MAX_FILE_BASE64) {
      throw new Error(`${a.name || 'A file'} is larger than 30 MB.`)
    }
    total += a.data.length
  }
  if (total > MAX_TOTAL_BASE64) throw new Error('These files are larger than 40 MB together. Send them in more than one message.')
}

/** The page count of a PDF, or 0 when it can't be told (pages packed in compressed object streams). */
export function pdfPages(base64: string): number {
  const text = Buffer.from(base64, 'base64').toString('latin1')
  return text.match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? 0
}

const isInlinePdf = (a: Attachment) => {
  if (a.mediaType !== 'application/pdf' || a.data.length > INLINE_PDF_BASE64) return false
  const pages = pdfPages(a.data)
  return pages > 0 && pages <= INLINE_PDF_PAGES
}

/** Images and short PDFs go to Claude in the message; every other file is saved to disk first. */
export function splitAttachments(atts: readonly Attachment[]): { inline: Attachment[]; files: Attachment[] } {
  const inline: Attachment[] = []
  const files: Attachment[] = []
  for (const a of atts) (isImageMediaType(a.mediaType) || isInlinePdf(a) ? inline : files).push(a)
  return { inline, files }
}

/** A name safe to save on Windows, from whatever name the browser gave. */
export function safeFileName(name: string | undefined): string {
  const clean = (name ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/, '')
    .trim()
    .slice(-120)
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) || !clean ? `file-${clean || 'attachment'}` : clean
}

/**
 * The content of a message you send: plain text, or images and short PDFs followed by notes for
 * saved files and then the text. `inline` must hold only what `splitAttachments` put there.
 */
export function userContent(text: string, inline: readonly Attachment[] = [], savedPaths: readonly string[] = []): string | Block[] {
  checkAttachments(inline)
  const notes = savedPaths.map(fileNote).join('\n')
  const body = [notes, text.trim() ? text : ''].filter(Boolean).join('\n\n')
  if (!inline.length) return body
  const blocks: Block[] = inline.map(a => {
    if (isImageMediaType(a.mediaType)) return { type: 'image', source: { type: 'base64', media_type: a.mediaType, data: a.data } }
    if (a.mediaType === 'application/pdf') {
      return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: a.data }, ...(a.name ? { title: a.name } : {}) }
    }
    throw new Error('Images must be JPEG, PNG, GIF, or WebP.')
  })
  if (body) blocks.push({ type: 'text', text: body })
  return blocks
}

export class ChatLog {
  readonly items: ChatItem[] = []
  private readonly index = new Map<string, number>()
  /** The tool call an image note attaches to: the one whose call or result came last. */
  private lastToolId: string | undefined
  /** Image notes already attached, so applying the same message twice doesn't repeat it. */
  private readonly notesAttached = new Set<string>()

  private upsert(item: ChatItem, changed: Map<string, ChatItem>) {
    const at = this.index.get(item.id)
    if (at === undefined) {
      this.index.set(item.id, this.items.length)
      this.items.push(item)
    } else {
      this.items[at] = item
    }
    changed.set(item.id, item)
  }

  get(id: string): ChatItem | undefined {
    const at = this.index.get(id)
    return at === undefined ? undefined : this.items[at]
  }

  add(item: ChatItem): ChatItem[] {
    const changed = new Map<string, ChatItem>()
    this.upsert(item, changed)
    return [...changed.values()]
  }

  /**
   * Applies one main-thread message. `uuid` makes item ids stable across a live view and a
   * later reload of the same transcript. Returns the items that changed.
   */
  apply(type: string, uuid: string, message: unknown): ChatItem[] {
    const changed = new Map<string, ChatItem>()
    const m = (message ?? {}) as ApiMessage
    const content = m.content

    if (type === 'assistant') {
      const blocks = Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : []
      blocks.forEach((b, n) => {
        if (b.type === 'text' && str(b.text).trim()) {
          this.upsert({ kind: 'assistant', id: `${uuid}:${n}`, text: str(b.text) }, changed)
        } else if (b.type === 'tool_use') {
          const id = str(b.id) || `${uuid}:${n}`
          this.lastToolId = id
          const prev = this.get(id)
          this.upsert(
            {
              kind: 'tool',
              id,
              name: str(b.name),
              summary: toolSummary(str(b.name), b.input),
              input: b.input,
              result: prev?.kind === 'tool' ? prev.result : undefined,
              isError: prev?.kind === 'tool' ? prev.isError : undefined,
            },
            changed,
          )
        }
      })
    } else if (type === 'user') {
      if (typeof content === 'string') {
        this.userText(uuid, content, changed)
      } else if (Array.isArray(content)) {
        const texts: string[] = []
        const images: string[] = []
        const files: string[] = []
        for (const b of content) {
          if (b.type === 'tool_result') {
            const id = str(b.tool_use_id)
            this.lastToolId = id
            const prev = this.get(id)
            let text = resultText(b.content)
            if (text.length > MAX_RESULT) text = `${text.slice(0, MAX_RESULT)}\n… (${text.length - MAX_RESULT} more characters)`
            const base =
              prev?.kind === 'tool'
                ? prev
                : ({ kind: 'tool', id, name: 'Tool', summary: '', input: undefined } as const)
            this.upsert({ ...base, result: text, isError: b.is_error === true }, changed)
          } else if (b.type === 'text') {
            texts.push(str(b.text))
          } else if (b.type === 'image') {
            const src = (b.source ?? {}) as Record<string, unknown>
            if (src.type === 'base64') images.push(`data:${str(src.media_type)};base64,${str(src.data)}`)
          } else if (b.type === 'document') {
            files.push(str(b.title) || 'PDF')
          }
        }
        if (texts.length || images.length || files.length) this.userText(uuid, texts.join('\n'), changed, images, files)
      }
    }
    return [...changed.values()]
  }

  private userText(uuid: string, text: string, changed: Map<string, ChatItem>, images: string[] = [], files: string[] = []) {
    // Notes for files saved to disk show as file chips, not text.
    const lines = text.split('\n')
    let n = 0
    while (n < lines.length && FILE_NOTE.test(lines[n])) files.push(lines[n++].match(FILE_NOTE)![1].split(/[\\/]/).pop()!)
    if (n) text = lines.slice(n).join('\n').replace(/^\n+/, '')
    const attached = images.length > 0 || files.length > 0
    if (!attached && (!text.trim() || isInternalText(text))) return
    if (!attached && IMAGE_NOTE.test(text.trim())) {
      // Show it inside the tool call that returned the image; with no call to attach to, hide it.
      const tool = this.lastToolId === undefined ? undefined : this.get(this.lastToolId)
      if (tool?.kind === 'tool' && !this.notesAttached.has(uuid)) {
        this.notesAttached.add(uuid)
        const note = text.trim()
        this.upsert({ ...tool, result: tool.result ? `${tool.result}\n${note}` : note }, changed)
      }
      return
    }
    if (text.startsWith(HANDOFF_REQUEST_PREFIX)) {
      this.upsert({ kind: 'notice', id: uuid, tone: 'info', text: 'Size limit reached. Writing a handoff for a fresh session.' }, changed)
      return
    }
    const item: ChatItem = { kind: 'user', id: uuid, text, isHandoff: text.startsWith(HANDOFF_PREFIX) }
    if (images.length) item.images = images
    if (files.length) item.files = files
    this.upsert(item, changed)
  }
}
