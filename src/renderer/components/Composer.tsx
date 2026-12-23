import { useEffect, useRef, useState } from 'react'

import { MAX_ATTACHMENTS, MAX_TOTAL_BASE64, type Attachment } from '@shared/types'
import { prepareAttachment, type Attached } from '../attachments'

import { isTouch } from '../touch'
import { CameraIcon, FileIcon, PaperclipIcon, SendIcon, StopIcon } from './Icons'

interface Props {
  onSend: (text: string, attachments: Attachment[]) => void | Promise<void>
  onStop?: () => void
  busy?: boolean
  disabled?: boolean
  placeholder?: string
  initial?: string
  autoFocus?: boolean
  footer?: React.ReactNode
  /** A predicted next prompt: ghost text that Tab accepts, or a chip to tap on touch screens. */
  suggestion?: string
}

/**
 * The message box: Enter sends, Shift+Enter adds a line. On a phone, Enter adds a line and only the
 * send button sends, and the box doesn't take focus by itself (that would open the keyboard).
 * Files (photos, PDFs, anything else) come from the paperclip button, a paste, or a drop. Touch
 * screens also get a camera button, which skips the system's photo-or-file menu.
 */
export function Composer({ onSend, onStop, busy, disabled, placeholder, initial, autoFocus, footer, suggestion }: Props) {
  const [text, setText] = useState(initial ?? '')
  const ref = useRef<HTMLTextAreaElement>(null)
  const [touch] = useState(isTouch)
  const [attached, setAttached] = useState<Attached[]>([])
  const [preparing, setPreparing] = useState(0)
  const [attachError, setAttachError] = useState('')
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const camera = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (initial) setText(initial)
  }, [initial])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
  }, [text])

  useEffect(() => {
    if (autoFocus && !touch) ref.current?.focus()
  }, [autoFocus, touch])

  const addFiles = async (files: Iterable<File>) => {
    const list = [...files]
    if (!list.length) return
    setAttachError('')
    const room = MAX_ATTACHMENTS - attached.length - preparing
    if (list.length > room) setAttachError(`You can attach up to ${MAX_ATTACHMENTS} files to one message.`)
    const take = list.slice(0, Math.max(0, room))
    setPreparing(n => n + take.length)
    for (const f of take) {
      try {
        const att = await prepareAttachment(f)
        setAttached(xs => {
          const total = xs.reduce((sum, x) => sum + x.data.length, att.data.length)
          if (total <= MAX_TOTAL_BASE64) return [...xs, att]
          setAttachError(`${att.name || 'This file'} would make the message larger than 40 MB. Send it in another message.`)
          if (att.url) URL.revokeObjectURL(att.url)
          return xs
        })
      } catch (err) {
        setAttachError(err instanceof Error ? err.message : String(err))
      } finally {
        setPreparing(n => n - 1)
      }
    }
  }

  const onPicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? [...e.target.files] : []
    e.target.value = '' // so picking the same file again still fires
    void addFiles(files)
  }

  const removeAttached = (i: number) => {
    setAttached(xs => {
      const url = xs[i].url
      if (url) URL.revokeObjectURL(url)
      return xs.filter((_, n) => n !== i)
    })
  }

  const canSend = (!!text.trim() || attached.length > 0) && preparing === 0 && !disabled
  const suggested = !disabled && !text && attached.length === 0 ? suggestion : undefined

  /** Puts the suggestion in the box to edit. Focus happens inside the tap or key press, so iOS opens its keyboard once. */
  const acceptSuggestion = () => {
    if (!suggested) return
    setText(suggested)
    ref.current?.focus({ preventScroll: true })
    requestAnimationFrame(() => ref.current?.setSelectionRange(suggested.length, suggested.length))
  }

  /** On touch screens a tap on the chip sends the suggestion as is, without the keyboard. */
  const sendSuggestion = async () => {
    if (!suggested) return
    for (const img of attached) if (img.url) URL.revokeObjectURL(img.url)
    setText('')
    setAttached([])
    setAttachError('')
    await onSend(suggested, [])
  }

  const submit = async () => {
    if (!canSend) return
    const t = text.trim()
    const sent = attached.map(({ mediaType, data, name }) => ({ mediaType, data, ...(name ? { name } : {}) }))
    for (const img of attached) if (img.url) URL.revokeObjectURL(img.url)
    setText('')
    setAttached([])
    setAttachError('')
    await onSend(t, sent)
  }

  return (
    <div
      className={`composer ${disabled ? 'disabled' : ''} ${dragging ? 'dragging' : ''}`}
      onDragOver={e => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={e => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDragging(false)}
      onDrop={e => {
        if (!e.dataTransfer.files.length) return
        e.preventDefault()
        setDragging(false)
        void addFiles(e.dataTransfer.files)
      }}
    >
      {(attached.length > 0 || preparing > 0) && (
        <div className="composer-images">
          {attached.map((img, i) => (
            <div className={img.url ? 'thumb' : 'thumb file'} key={img.key} title={img.name}>
              {img.url ? (
                <img src={img.url} alt={`Attached image ${i + 1}`} />
              ) : (
                <>
                  <FileIcon size={20} />
                  <span className="thumb-name">{img.name}</span>
                </>
              )}
              <button
                className="thumb-remove"
                onClick={() => removeAttached(i)}
                title="Remove"
                aria-label={`Remove ${img.name ?? `image ${i + 1}`}`}
              >
                ×
              </button>
            </div>
          ))}
          {Array.from({ length: preparing }, (_, i) => (
            <div className="thumb loading" key={`p${i}`} aria-label="Preparing file" />
          ))}
        </div>
      )}
      {attachError && <div className="error-line inline">{attachError}</div>}
      {suggested && touch && (
        <div className="suggestion-row">
          <button
            className="suggestion-chip"
            onMouseDown={e => e.preventDefault()}
            onClick={() => void sendSuggestion()}
            aria-label={`Send suggestion: ${suggested}`}
          >
            <span className="suggestion-label">Suggested · tap to send</span>
            {suggested}
          </button>
          <button className="suggestion-edit" onClick={acceptSuggestion} aria-label="Edit suggestion before sending">
            Edit
          </button>
        </div>
      )}
      <textarea
        ref={ref}
        rows={1}
        value={text}
        placeholder={suggested && !touch ? suggested : (placeholder ?? 'Reply to Claude…')}
        disabled={disabled}
        enterKeyHint={touch ? 'enter' : 'send'}
        onChange={e => setText(e.target.value)}
        onPaste={e => {
          const files = [...e.clipboardData.files]
          if (!files.length) return
          e.preventDefault()
          void addFiles(files)
        }}
        onKeyDown={e => {
          if (e.key === 'Tab' && !e.shiftKey && suggested && !touch) {
            e.preventDefault()
            acceptSuggestion()
            return
          }
          if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void submit()
          }
          if (e.key === 'Escape' && busy && onStop) onStop()
        }}
      />
      <div className="composer-bar">
        <input ref={picker} type="file" multiple hidden onChange={onPicked} />
        <button
          className="round-button attach"
          onClick={() => picker.current?.click()}
          disabled={disabled}
          title="Attach files"
          aria-label="Attach files"
        >
          <PaperclipIcon size={18} />
        </button>
        {touch && (
          <>
            <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={onPicked} />
            <button
              className="round-button attach"
              onClick={() => camera.current?.click()}
              disabled={disabled}
              title="Take photo"
              aria-label="Take photo"
            >
              <CameraIcon size={18} />
            </button>
          </>
        )}
        <div className="composer-footer">
          {footer}
          {suggested && !touch && <span className="suggestion-hint"><kbd>Tab</kbd> to use the suggestion</span>}
        </div>
        {busy && onStop && (
          <button className="round-button stop" onClick={onStop} title="Stop (Esc)" aria-label="Stop">
            <StopIcon size={14} />
          </button>
        )}
        <button
          className="round-button send"
          onClick={() => void submit()}
          disabled={!canSend}
          title={busy ? 'Queue this message' : 'Send (Enter)'}
          aria-label="Send"
        >
          <SendIcon size={16} />
        </button>
      </div>
    </div>
  )
}
