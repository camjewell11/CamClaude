// The shared folder: one folder, usually on a NAS, that CamClaude on every PC and phone can use.
// Sessions reach it by path; phones list, download, and upload through the remote server.

import { createWriteStream } from 'node:fs'
import { readdir, rename, rm, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import type { PermissionModeSetting, SharedEntry, SharedListing } from '../shared/types.ts'
import { safeFileName } from './chatlog.ts'

/** The setting as typed, tidied: '' for blank. Throws when it isn't a full path. */
export function cleanSharedFolder(value: unknown): string {
  const text = typeof value === 'string' ? value.trim().replace(/^"(.*)"$/, '$1').trim() : ''
  if (!text) return ''
  if (!isAbsolute(text) || !/^([a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(text)) {
    throw new Error('The shared folder needs a full path, for example \\\\nas\\share\\CamClaude.')
  }
  return resolve(text)
}

/** True when `path` is the shared folder or something in it. */
export function isInShared(root: string, path: unknown): boolean {
  if (!root || typeof path !== 'string' || !isAbsolute(path)) return false
  const rel = relative(resolve(root), resolve(path))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep'])
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/**
 * Claude Code asks before every use of a network path, even one it was given as an allowed folder.
 * This answers for file tools inside the shared folder: reads always, writes only in the modes that
 * don't ask before edits in the project either.
 */
export function sharedToolAllowed(root: string, mode: PermissionModeSetting, tool: string, input: Record<string, unknown>): boolean {
  if (!isInShared(root, input.file_path ?? input.notebook_path ?? input.path)) return false
  // A Glob pattern can climb out of its folder.
  if (typeof input.pattern === 'string' && tool === 'Glob' && (isAbsolute(input.pattern) || input.pattern.includes('..'))) return false
  if (READ_TOOLS.has(tool)) return true
  return WRITE_TOOLS.has(tool) && (mode === 'acceptEdits' || mode === 'auto' || mode === 'bypassPermissions')
}

/** A path relative to the shared folder, as an absolute path. Throws for anything outside it. */
export function resolveShared(root: string, rel: string): string {
  if (!root) throw new Error('No shared folder is set. Add one in Settings.')
  const parts = rel.split(/[\\/]/).filter(Boolean)
  // Colons would reach other drives or hidden NTFS streams.
  if (parts.some(p => p === '..' || p === '.' || /[:\0]/.test(p))) throw new Error('That path is outside the shared folder.')
  const path = resolve(root, ...parts)
  if (!isInShared(root, path)) throw new Error('That path is outside the shared folder.')
  return path
}

/** NAS and system leftovers, Office lock files, and uploads still arriving. */
const HIDDEN = /^(\.DS_Store$|desktop\.ini$|Thumbs\.db$|@eaDir$|#recycle$|~\$|\..*\.part$)/i

export async function listShared(root: string, rel: string): Promise<SharedListing> {
  const dir = resolveShared(root, rel)
  let found
  try {
    found = await readdir(dir, { withFileTypes: true })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? String(err)
    throw new Error(`Couldn't open ${dir} (${code}). Check that the storage is on and this PC is signed in to it.`)
  }
  const visible = found.filter(e => !HIDDEN.test(e.name) && (e.isDirectory() || e.isFile()))
  const entries = await Promise.all(
    visible.map(async (e): Promise<SharedEntry | null> => {
      try {
        const s = await stat(join(dir, e.name))
        return { name: e.name, folder: e.isDirectory(), size: s.size, modified: s.mtimeMs }
      } catch {
        return null // Removed while listing.
      }
    }),
  )
  return {
    path: relative(resolve(root), dir).split(sep).join('/'),
    entries: entries
      .filter(e => e !== null)
      .sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name, undefined, { numeric: true })),
  }
}

/**
 * Saves an upload into a folder of the pool and returns the name it got. It never replaces a file (a
 * taken name gets a number), and a broken upload leaves nothing behind.
 */
export async function saveShared(root: string, rel: string, name: string, body: Readable): Promise<string> {
  const dir = resolveShared(root, rel)
  const part = join(dir, `.${randomUUID()}.part`)
  try {
    await pipeline(body, createWriteStream(part, { flags: 'wx' }))
    const wanted = safeFileName(name)
    const ext = extname(wanted)
    const taken = new Set((await readdir(dir)).map(n => n.toLowerCase()))
    let unique = wanted
    for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${wanted.slice(0, wanted.length - ext.length)} (${n})${ext}`
    await rename(part, join(dir, unique))
    return unique
  } catch (err) {
    await rm(part, { force: true }).catch(() => {})
    throw err
  }
}
