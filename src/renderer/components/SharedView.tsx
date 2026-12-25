import { useCallback, useEffect, useRef, useState } from 'react'

import type { SharedListing } from '@shared/types'
import { ago, cam, errorText, fileSize } from '../util'
import { FileIcon, FolderIcon } from './Icons'
import { MenuButton } from './MenuButton'

const url = (path: string, name: string) =>
  `/shared/${[...path.split('/').filter(Boolean), name].map(encodeURIComponent).join('/')}${pcQuery()}`

/** Another PC might share a different folder, so files come from the PC being shown. */
const pcQuery = () => {
  const pc = cam().currentPc?.()
  return pc ? `?pc=${encodeURIComponent(pc)}` : ''
}

/** The shared folder on a phone or client window: browse, download, and upload. */
export function SharedView({ onMenu, waiting }: { onMenu: () => void; waiting: number }) {
  const [path, setPath] = useState('')
  const [list, setList] = useState<SharedListing | null>(null)
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const latest = useRef(0)

  const load = useCallback(async (at: string) => {
    const ticket = ++latest.current
    try {
      const found = await cam().listShared(at)
      if (ticket !== latest.current) return
      setList(found)
      setError('')
    } catch (err) {
      if (ticket === latest.current) setError(errorText(err))
    }
  }, [])
  useEffect(() => {
    setList(null)
    void load(path)
  }, [path, load])

  const upload = async (files: File[]) => {
    const failed: string[] = []
    for (const [i, f] of files.entries()) {
      setUploading(files.length > 1 ? `Uploading ${i + 1} of ${files.length}…` : `Uploading ${f.name}…`)
      try {
        const res = await fetch(url(path, f.name), { method: 'PUT', body: f })
        if (!res.ok) failed.push(`${f.name}: ${await res.text()}`)
      } catch (err) {
        failed.push(`${f.name}: ${errorText(err)}`)
      }
    }
    setUploading('')
    await load(path)
    if (failed.length) setError(`Couldn't upload ${failed.join('; ')}`)
  }

  const parts = path.split('/').filter(Boolean)
  const now = Date.now()

  return (
    <div className="home search-view">
      <div className="home-drag drag">
        <MenuButton onClick={onMenu} waiting={waiting} />
      </div>
      <div className="search-inner">
        <h1 className="usage-title">Shared files</h1>
        <p className="usage-note">Files here are available to CamClaude on all your devices. Select a file to download it.</p>
        <div className="shared-bar">
          <nav className="shared-path" aria-label="Folder">
            <button disabled={!parts.length} onClick={() => setPath('')}>
              Shared
            </button>
            {parts.map((p, i) => (
              <span key={i}>
                {' / '}
                <button disabled={i === parts.length - 1} onClick={() => setPath(parts.slice(0, i + 1).join('/'))}>
                  {p}
                </button>
              </span>
            ))}
          </nav>
          <button className="btn primary" disabled={!!uploading} onClick={() => input.current?.click()}>
            Upload
          </button>
          <input
            ref={input}
            type="file"
            multiple
            hidden
            onChange={e => {
              const files = [...(e.target.files ?? [])]
              e.target.value = '' // so the same file can be picked again
              if (files.length) void upload(files)
            }}
          />
        </div>
        {uploading && <div className="search-empty">{uploading}</div>}
        {error && <div className="error-line">{error}</div>}
        {!list && !error && <div className="search-empty">Loading…</div>}
        {list?.entries.length === 0 && <div className="search-empty">This folder is empty.</div>}
        {!!list?.entries.length && (
          <div className="search-session">
            {list.entries.map(e =>
              e.folder ? (
                <button key={e.name} className="shared-row" onClick={() => setPath([...parts, e.name].join('/'))}>
                  <FolderIcon size={16} />
                  <span className="shared-name">{e.name}</span>
                </button>
              ) : (
                <a key={e.name} className="shared-row" href={url(path, e.name)} download={e.name}>
                  <FileIcon size={16} />
                  <span className="shared-name">{e.name}</span>
                  <span className="search-session-meta">
                    {fileSize(e.size)} · {ago(e.modified, now)}
                  </span>
                </a>
              ),
            )}
          </div>
        )}
      </div>
    </div>
  )
}
