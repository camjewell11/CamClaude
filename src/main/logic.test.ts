import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { WebSocket } from 'ws'

import { parseEnv } from './envfiles.ts'
import { cleanSharedFolder, isInShared, listShared, resolveShared, saveShared, sharedToolAllowed } from './sharedFolder.ts'
import { findHits, searchDocs, searchTerms, snippet } from './search.ts'
import { movedIds } from '../shared/order.ts'
import {
  isHandoffText,
  isOverLimit,
  isQuotaGuardStop,
  LoopTracker,
  pickHandoff,
  requestSize,
  successorTitle,
  toolResultTexts,
} from './guard.ts'
import { ChatLog, checkAttachments, pdfPages, safeFileName, splitAttachments, userContent } from './chatlog.ts'
import { groupToolRuns, toolNameSummary } from '../shared/toolGroups.ts'
import { ADDONS, ADDON_SOURCES, addonById, cleanAddonIds } from '../shared/addons.ts'
import { pluginDirName, pluginManifest, sourceDirName } from './addons.ts'
import { cleanModelChoices, modelLabel } from '../shared/models.ts'
import { cleanEffort, effortLabel, effortLevelsFor, sessionEffort } from '../shared/effort.ts'
import { cleanHandoffTokens, limitsFor } from '../shared/limits.ts'
import { effectivePermissionMode, permissionModeChoices } from '../shared/permissions.ts'
import {
  addEntry,
  completeLines,
  emptySessionUsage,
  emptyTotals,
  parseUsageLine,
  priceFor,
  summarize,
  usageTotals,
  UsageLedger,
  weekStartDay,
} from './usage.ts'
import { findSession, formatChat, PcTools, peerPrompt } from './pcTools.ts'
import { countWaiting, PeerHub } from './peers.ts'
import { RemoteServer } from './remote.ts'
import { clearClientLink, parseConnectLink, readClientLink, saveClientLink } from './clientLink.ts'
import { deckSummary, parseDeckCommand } from './deck.ts'
import { DEFAULT_SETTINGS, type AppState, type SessionView } from '../shared/types.ts'

test('parseEnv handles comments, export, quotes and multi-line values', () => {
  const env = parseEnv(
    [
      '# comment',
      'export A=1',
      'B = two words # trailing',
      'C="quoted # not a comment"',
      "D='single'",
      'E="line1\\nline2"',
      'F="multi',
      'line"',
      'not a line',
      'G=',
    ].join('\n'),
  )
  assert.deepEqual(env, {
    A: '1',
    B: 'two words',
    C: 'quoted # not a comment',
    D: 'single',
    E: 'line1\nline2',
    F: 'multi\nline',
    G: '',
  })
})

test('requestSize sums every input token', () => {
  assert.equal(requestSize({ input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }), 115)
  assert.equal(requestSize(undefined), 0)
})

test('LoopTracker refuses after N identical call/result pairs', () => {
  const t = new LoopTracker(3)
  for (let i = 0; i < 3; i++) {
    assert.equal(t.before('main', `id${i}`, 'Bash', { command: 'ls' }), undefined)
    t.after(`id${i}`, 'same output')
  }
  assert.match(t.before('main', 'id3', 'Bash', { command: 'ls' }) ?? '', /refused/)
  // A different result resets the count.
  const u = new LoopTracker(2)
  u.before('main', 'a', 'Bash', { command: 'ls' })
  u.after('a', 'one')
  u.before('main', 'b', 'Bash', { command: 'ls' })
  u.after('b', 'two')
  assert.equal(u.before('main', 'c', 'Bash', { command: 'ls' }), undefined)
  // Key order in the input does not matter.
  const v = new LoopTracker(1)
  v.before('main', 'x', 'Read', { a: 1, b: 2 })
  v.after('x', 'r')
  assert.ok(v.before('main', 'y', 'Read', { b: 2, a: 1 }))
})

test('isOverLimit needs both the size and real growth', () => {
  assert.equal(isOverLimit(160_000, 40_000, 150_000), true)
  assert.equal(isOverLimit(140_000, 40_000, 150_000), false)
  // A successor that starts big must grow before it can hand off again.
  assert.equal(isOverLimit(45_000, 41_000, 1_000), false)
  assert.equal(isOverLimit(72_000, 41_000, 1_000), true)
})

test('successorTitle numbers the chain', () => {
  assert.equal(successorTitle('Fix login', 2), 'Fix login · 2')
  assert.equal(successorTitle('Fix login · 2', 3), 'Fix login · 3')
})

test('ChatLog pairs tool results with their calls and hides internal lines', () => {
  const log = new ChatLog()
  log.apply('user', 'u1', { role: 'user', content: 'Please list files' })
  log.apply('assistant', 'a1', {
    content: [
      { type: 'text', text: 'Sure.' },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls -la' } },
    ],
  })
  log.apply('user', 'u2', { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt', is_error: false }] })
  log.apply('user', 'u3', { content: '<command-name>/clear</command-name>' })
  assert.deepEqual(
    log.items.map(i => i.kind),
    ['user', 'assistant', 'tool'],
  )
  const tool = log.items[2]
  assert.ok(tool.kind === 'tool' && tool.result === 'a.txt' && tool.summary === 'ls -la')
})

test("ChatLog files Claude Code's image note under the tool call that returned the image", () => {
  const log = new ChatLog()
  log.apply('assistant', 'a1', {
    content: [{ type: 'tool_use', id: 'toolu_img', name: 'Read', input: { file_path: 'C:\\shot.png' } }],
  })
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
  log.apply('user', 'u1', { content: [{ type: 'tool_result', tool_use_id: 'toolu_img', content: [image] }] })
  const note = '[Image: original 1280x4427, displayed at 745x2576. Multiply coordinates by 1.72 to map to original image.]'
  log.apply('user', 'u2', { role: 'user', content: note })
  log.apply('user', 'u2', { role: 'user', content: note }) // a repeat must not add it twice
  assert.deepEqual(log.items.map(i => i.kind), ['tool'])
  const tool = log.items[0]
  assert.ok(tool.kind === 'tool' && tool.result === `[image]\n${note}`)

  // Ordinary text that mentions an image is still the person's message.
  log.apply('user', 'u3', { role: 'user', content: '[Image: my screenshot] what is wrong here?' })
  assert.equal(log.items.at(-1)?.kind, 'user')
})

test('userContent puts images before the text and rejects bad ones', () => {
  assert.equal(userContent('hi'), 'hi')
  const blocks = userContent('look', [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }])
  assert.ok(Array.isArray(blocks))
  assert.deepEqual(blocks.map(b => b.type), ['image', 'text'])
  assert.throws(() => userContent('', [{ mediaType: 'image/heic', data: 'AAAA' }]))
  assert.throws(() => userContent('', [{ mediaType: 'image/png', data: 'not base64!' }]))

  const log = new ChatLog()
  log.apply('user', 'u1', { role: 'user', content: userContent('', [{ mediaType: 'image/jpeg', data: 'AAAA' }]) })
  const item = log.items[0]
  assert.ok(item?.kind === 'user' && item.images?.[0] === 'data:image/jpeg;base64,AAAA')
})

const b64 = (text: string) => Buffer.from(text, 'latin1').toString('base64')
const fakePdf = (pages: number) => b64('%PDF-1.7\n' + '1 0 obj << /Type /Pages /Count 1 >>\n' + '<< /Type /Page >>\n'.repeat(pages))

test('splitAttachments sends images and short PDFs inline and saves everything else', () => {
  assert.equal(pdfPages(fakePdf(3)), 3)
  assert.equal(pdfPages(b64('%PDF-1.7 compressed')), 0)
  const img = { mediaType: 'image/png', data: 'iVBORw0KGgo=' }
  const short = { mediaType: 'application/pdf', data: fakePdf(3), name: 'short.pdf' }
  const long = { mediaType: 'application/pdf', data: fakePdf(21), name: 'long.pdf' }
  const unknown = { mediaType: 'application/pdf', data: b64('%PDF-1.7 compressed'), name: 'packed.pdf' }
  const docx = { mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: 'AAAA', name: 'a.docx' }
  const { inline, files } = splitAttachments([img, short, long, unknown, docx])
  assert.deepEqual(inline, [img, short])
  assert.deepEqual(files, [long, unknown, docx])
  // A file with an image type Claude can't take (HEIC from another client) is still a file when named.
  checkAttachments([{ mediaType: 'image/heic', data: 'AAAA', name: 'IMG_1.heic' }])
  assert.throws(() => checkAttachments(Array.from({ length: 11 }, () => docx)))
})

test('userContent sends a PDF as a document and saved files as notes that show as chips', () => {
  const pdf = { mediaType: 'application/pdf', data: fakePdf(2), name: 'report.pdf' }
  const content = userContent('summarize these', [pdf], ['C:\\data\\uploads\\s1\\t\\notes.docx'])
  assert.ok(Array.isArray(content))
  assert.deepEqual(content.map(b => b.type), ['document', 'text'])
  assert.equal(content[0].title, 'report.pdf')
  assert.equal(content[1].text, '[Attached file: C:\\data\\uploads\\s1\\t\\notes.docx]\n\nsummarize these')

  const log = new ChatLog()
  log.apply('user', 'u1', { role: 'user', content })
  const item = log.items[0]
  assert.ok(item?.kind === 'user')
  assert.deepEqual(item.files, ['report.pdf', 'notes.docx'])
  assert.equal(item.text, 'summarize these')

  // Only saved files and no text: plain string content, still a chip and no text.
  const only = userContent('', [], ['/tmp/a.zip'])
  assert.equal(only, '[Attached file: /tmp/a.zip]')
  log.apply('user', 'u2', { role: 'user', content: only })
  const second = log.items[1]
  assert.ok(second?.kind === 'user' && second.files?.[0] === 'a.zip' && second.text === '')
})

test('safeFileName keeps names Windows can save', () => {
  assert.equal(safeFileName('a/b:c?.txt'), 'a_b_c_.txt')
  assert.equal(safeFileName('..\\..\\evil.txt'), '.._.._evil.txt')
  assert.equal(safeFileName('CON.txt'), 'file-CON.txt')
  assert.equal(safeFileName('trailing. '), 'trailing')
  assert.equal(safeFileName(undefined), 'file-attachment')
})

// quota-guard's notices, built from parts so that reading this file doesn't stop a CamClaude
// session (isQuotaGuardStop used to match any tool result that quoted them).
const QG = 'quota-guard' + ': '
const HALT = QG + 'tool calls are ' + 'halted for the rest of this turn because the session is over its size limit.'
const DROP = 'Prompt dropped by a hook: ' + QG + 'this session ' + 're-sends 159k tokens with every request.'

test('pickHandoff skips hook notices and takes a reply with a Next step section', () => {
  const real = '## Task\n\nFix it.\n\n## Next step\n\nRun the tests.'
  assert.equal(isHandoffText(DROP), false)
  assert.equal(isHandoffText(real), true)
  assert.equal(isHandoffText('### Next steps\n1. Go'), true)
  assert.equal(isHandoffText('The next step is to run it.'), false)
  assert.equal(pickHandoff([DROP, real]), real)
  assert.equal(pickHandoff([DROP, '']), undefined)
})

test('isQuotaGuardStop spots a halt in tool results and a dropped prompt', () => {
  const content = [
    { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
    { type: 'tool_result', tool_use_id: 't2', is_error: true, content: [{ type: 'text', text: `<tool_use_error>${HALT}</tool_use_error>` }] },
    { type: 'text', text: HALT },
  ]
  assert.deepEqual(toolResultTexts(content), ['ok', `<tool_use_error>${HALT}</tool_use_error>`])
  assert.deepEqual(toolResultTexts(content, { errorsOnly: true }), [`<tool_use_error>${HALT}</tool_use_error>`])
  assert.deepEqual(toolResultTexts('a prompt'), [])
  assert.equal(toolResultTexts(content, { errorsOnly: true }).some(isQuotaGuardStop), true)
  assert.equal(isQuotaGuardStop(DROP), true)
  assert.equal(isQuotaGuardStop(QG + '87% of your five-hour limit is used.'), false)
  assert.equal(isQuotaGuardStop('Tests passed.'), false)
})

test('isQuotaGuardStop ignores files and output that only quote the notice', () => {
  // A Read of a doc that quotes the halt: a successful result, with the phrase mid-file.
  const read = `40\tSome notes.\n43\tquota-guard prints "${HALT}" when it halts.\n`
  const content = [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: [{ type: 'text', text: read }] }]
  assert.deepEqual(toolResultTexts(content, { errorsOnly: true }), [])
  assert.equal(isQuotaGuardStop(read), false)
  // A failed command whose output quotes the phrase later on doesn't count either.
  assert.equal(isQuotaGuardStop(`Exit code 1\nsrc/a.ts:3: ${HALT}`), false)
  // An assistant reply that explains the notice mid-sentence isn't a dropped prompt.
  assert.equal(isQuotaGuardStop(`When the session is too big, quota-guard prints a notice like this one: ${DROP}`), false)
})

test('groupToolRuns folds adjacent tool calls and keeps lone ones as cards', () => {
  const tool = (id: string, name: string) => ({ kind: 'tool' as const, id, name, summary: '', input: {} })
  const text = (id: string) => ({ kind: 'assistant' as const, id, text: 'hi' })
  const out = groupToolRuns([tool('a', 'Bash'), tool('b', 'Bash'), tool('c', 'Read'), text('t'), tool('d', 'Edit')])
  assert.deepEqual(
    out.map(e => (e.kind === 'tools' ? `group:${e.id}:${e.tools.length}` : `item:${e.item.id}`)),
    ['group:a:3', 'item:t', 'item:d'],
  )
  const first = out[0]
  assert.ok(first.kind === 'tools')
  assert.equal(toolNameSummary(first.tools), 'Bash ×2, Read')
  assert.deepEqual(groupToolRuns([]), [])
})

test('cleanAddonIds keeps known ids once, in catalog order', () => {
  assert.deepEqual(cleanAddonIds(undefined), [])
  assert.deepEqual(cleanAddonIds([]), [])
  assert.deepEqual(
    cleanAddonIds(['taste-skill', 'nope', 'react-specialist', 42, 'taste-skill', null]),
    ['react-specialist', 'taste-skill'],
  )
})

test('add-on catalog ids are unique and every entry has a source', () => {
  const ids = ADDONS.map(a => a.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(ids.length, 14)
  for (const a of ADDONS) {
    assert.ok(ADDON_SOURCES[a.source], a.id)
    assert.match(a.id, /^[a-z0-9-]+$/)
    if (a.kind === 'agent') assert.match(a.path, /.md$/, a.id)
  }
})

test('pluginManifest and folder names carry the add-on id and pinned commit', () => {
  const def = addonById('code-reviewer')
  assert.ok(def)
  const commit8 = ADDON_SOURCES[def.source].commit.slice(0, 8)
  assert.equal(pluginDirName(def), `code-reviewer-${commit8}`)
  assert.equal(sourceDirName('fullstack-dev'), `fullstack-dev-${commit8}`)
  const manifest = JSON.parse(pluginManifest(def))
  assert.equal(manifest.name, 'code-reviewer')
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.repository, 'https://github.com/runxgalee/fullstack-dev')
  assert.ok(manifest.description.includes(commit8))
})

test('modelLabel shortens model ids and aliases', () => {
  assert.equal(modelLabel('claude-opus-5-5'), 'Opus 5.5')
  assert.equal(modelLabel('claude-sonnet-4-5-20250929'), 'Sonnet 4.5')
  assert.equal(modelLabel('claude-fable-5-2'), 'Fable 5.2')
  assert.equal(modelLabel('claude-opus-4-20250514'), 'Opus 4')
  assert.equal(modelLabel('claude-3-5-haiku-20241022'), 'Haiku 3.5')
  assert.equal(modelLabel('sonnet'), 'Sonnet')
  assert.equal(modelLabel('opus[1m]'), 'Opus (1M)')
  assert.equal(modelLabel('claude-opus-5-5[1m]'), 'Opus 5.5 (1M)')
  assert.equal(modelLabel('some-other-model'), 'some-other-model')
  assert.equal(modelLabel(''), '')
  assert.equal(modelLabel(undefined), '')
  // A listed alias uses Claude Code's display name, without its note.
  const listed = [{ value: 'opus', displayName: 'Opus 5.5 (1M context)', description: '' }]
  assert.equal(modelLabel('opus', listed), 'Opus 5.5')
})

test('cleanModelChoices keeps well-formed rows only', () => {
  assert.deepEqual(cleanModelChoices(undefined), [])
  assert.deepEqual(
    cleanModelChoices([
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', description: 'Fast', supportsEffort: true },
      { value: '' },
      null,
      { value: 'haiku' },
    ]),
    [
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', description: 'Fast', supportsEffort: true },
      { value: 'haiku', displayName: 'haiku', description: '' },
    ],
  )
})

test('priceFor picks the specific version before its family', () => {
  assert.deepEqual(priceFor('claude-opus-5-5'), { input: 4, output: 20, cacheRead: 0.2 })
  assert.deepEqual(priceFor('claude-opus-5-6'), { input: 4, output: 20, cacheRead: 0.2 })
  assert.deepEqual(priceFor('claude-opus-4-8'), { input: 5, output: 25, cacheRead: 0.5 })
  assert.deepEqual(priceFor('claude-opus-4-1-20250805'), { input: 15, output: 75, cacheRead: 1.5 })
  assert.deepEqual(priceFor('claude-sonnet-5-5'), { input: 2, output: 10, cacheRead: 0.1 })
  assert.deepEqual(priceFor('claude-sonnet-5-6'), { input: 2, output: 10, cacheRead: 0.1 })
  assert.deepEqual(priceFor('claude-sonnet-5'), { input: 2, output: 10, cacheRead: 0.2 })
  assert.deepEqual(priceFor('claude-fable-5-2'), { input: 8, output: 40, cacheRead: 0.2 })
  assert.deepEqual(priceFor('claude-haiku-5-5'), { input: 0.1, output: 0.5, cacheRead: 0.01 })
  assert.equal(priceFor('gpt-5'), undefined)
})

test('usageTotals prices cache writes by their lifetime', () => {
  const t = usageTotals('claude-opus-5-5', {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 3_000_000,
    cache_creation: { ephemeral_5m_input_tokens: 2_000_000, ephemeral_1h_input_tokens: 1_000_000 },
  })
  // 4 + 20 + 0.2 + 2 × 4 × 1.25 + 1 × 4 × 2
  assert.equal(t.costUsd.toFixed(4), '42.2000')
  assert.equal(t.cacheWrite, 3_000_000)
  // Without a breakdown, every write counts as 5-minute.
  assert.equal(usageTotals('claude-opus-5-5', { cache_creation_input_tokens: 1_000_000 }).costUsd, 5)
  assert.equal(usageTotals('unknown', { output_tokens: 10 }).costUsd, 0)
})

test('parseUsageLine reads assistant lines only', () => {
  const line = JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-16T10:00:00.000Z',
    message: { id: 'msg_011Ch6m3ZeYk5WATuBApy98Q', model: 'claude-sonnet-5-5', usage: { input_tokens: 5, output_tokens: 7 } },
  })
  const e = parseUsageLine(line)
  assert.equal(e?.id, 'msg_011Ch6m3ZeYk5WATuBApy98Q')
  assert.equal(e?.at, Date.parse('2026-11-16T10:00:00.000Z'))
  assert.equal(e?.totals.output, 7)
  assert.equal(parseUsageLine(JSON.stringify({ type: 'user', message: { content: '"type":"assistant"' } })), undefined)
  assert.equal(parseUsageLine('{"type":"assistant", broken'), undefined)
  assert.equal(
    parseUsageLine(JSON.stringify({ type: 'assistant', message: { id: 'x', model: '<synthetic>', usage: {} } })),
    undefined,
  )
})

test('completeLines keeps a half-written last line for the next read', () => {
  const r = completeLines(Buffer.from('a\nb\npartial'))
  assert.deepEqual(r.lines, ['a', 'b'])
  assert.equal(r.used, 4)
  assert.deepEqual(completeLines(Buffer.from('no newline')), { lines: [], used: 0 })
  // A multi-byte character split across reads stays whole: the cut is always at a newline.
  const buf = Buffer.from('é\nü')
  assert.equal(buf.subarray(completeLines(buf).used).toString(), 'ü')
})

test('addEntry counts each message id once, including far-apart repeats', () => {
  const s = emptySessionUsage()
  const seen = new Set<string>()
  const at = new Date(2026, 10, 16, 12).getTime()
  const e = (id: string, output: number) => ({ id, at, totals: { ...emptyTotals(), output, costUsd: output } })
  assert.equal(addEntry(s, seen, e('msg_aaaaaaaaaaaaaaaaaaaaaaa1', 3)), true)
  assert.equal(addEntry(s, seen, e('msg_aaaaaaaaaaaaaaaaaaaaaaa2', 4)), true)
  assert.equal(addEntry(s, seen, e('msg_aaaaaaaaaaaaaaaaaaaaaaa1', 3)), false)
  assert.equal(s.total.output, 7)
  assert.equal(s.days['2026-11-16'].costUsd, 7)
  // The saved ids rebuild the set after a restart.
  assert.equal(addEntry(s, new Set(s.ids), e('msg_aaaaaaaaaaaaaaaaaaaaaaa2', 4)), false)
})

test('summarize splits the week and sums sessions into projects', () => {
  const now = new Date(2026, 10, 16, 12).getTime()
  const day = 86_400_000
  const s1 = emptySessionUsage()
  const s2 = emptySessionUsage()
  const seen = new Set<string>()
  addEntry(s1, seen, { id: 'old', at: now - 20 * day, totals: { ...emptyTotals(), costUsd: 10 } })
  addEntry(s1, seen, { id: 'new', at: now, totals: { ...emptyTotals(), costUsd: 1 } })
  addEntry(s2, new Set(), { id: 'other', at: now - day, totals: { ...emptyTotals(), costUsd: 2 } })
  const start = weekStartDay([], now)
  assert.equal(start, '2026-11-10')
  const sum = summarize({ a: s1, b: s2 }, [
    { id: 'a', projectId: 'p' },
    { id: 'b', projectId: 'p' },
    { id: 'c', projectId: 'q' },
  ], start, false)
  assert.equal(sum.sessions.a.total.costUsd, 11)
  assert.equal(sum.sessions.a.week.costUsd, 1)
  assert.equal(sum.projects.p.total.costUsd, 13)
  assert.equal(sum.projects.p.week.costUsd, 3)
  assert.equal(sum.projects.q.total.costUsd, 0)
  assert.equal(sum.all.week.costUsd, 3)
  // The weekly limit window, when known, sets the start.
  assert.equal(weekStartDay([{ kind: 'seven_day', percentUsed: 10, resetsAt: now + 2 * day }], now), '2026-11-11')
})

test('UsageLedger reads only new lines, finds subagents, and survives a restart', async () => {
  const { mkdtempSync, mkdirSync, appendFileSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'camclaude-usage-'))
  try {
    const projects = join(root, 'projects')
    const dir = join(projects, 'c--Work')
    mkdirSync(join(dir, 'sid', 'subagents'), { recursive: true })
    const line = (id: string, output: number) =>
      JSON.stringify({ type: 'assistant', timestamp: '2026-11-16T10:00:00Z', message: { id, model: 'claude-opus-5-5', usage: { output_tokens: output } } }) + '\n'
    const main = join(dir, 'sid.jsonl')
    writeFileSync(main, line('msg_000000000001', 10) + line('msg_000000000001', 10) + '{"type":"user"}\n')
    writeFileSync(join(dir, 'sid', 'subagents', 'agent-a.jsonl'), line('msg_000000000002', 5))
    const file = join(root, 'usage.json')
    const ledger = new UsageLedger(file, projects)
    assert.equal(await ledger.scan('sid'), true)
    assert.equal(ledger.sessions.sid.total.output, 15)
    // A half-written line waits; once complete, it counts once.
    const half = line('msg_000000000003', 1)
    appendFileSync(main, half.slice(0, 20))
    assert.equal(await ledger.scan('sid'), false)
    appendFileSync(main, half.slice(20) + line('msg_000000000001', 10))
    assert.equal(await ledger.scan('sid'), true)
    assert.equal(ledger.sessions.sid.total.output, 16)
    ledger.save()
    ledger.flush()
    const again = new UsageLedger(file, projects)
    assert.equal(again.sessions.sid.total.output, 16)
    appendFileSync(main, line('msg_000000000004', 4))
    assert.equal(await again.scan('sid'), true)
    assert.equal(again.sessions.sid.total.output, 20)
    assert.equal(await again.scan('missing'), false)
    again.flush() // no write left pending after the folder is gone
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseConnectLink keeps only the origin and token of a connect link', () => {
  assert.deepEqual(parseConnectLink('  http://100.106.231.41:8765/?t=abc_DEF-123  '), {
    link: 'http://100.106.231.41:8765/?t=abc_DEF-123',
    host: '100.106.231.41:8765',
  })
  assert.deepEqual(parseConnectLink('http://pc:8765/index.html?x=1&t=a%2Bb'), { link: 'http://pc:8765/?t=a%2Bb', host: 'pc:8765' })
  assert.ok('error' in parseConnectLink('100.106.231.41:8765/?t=abc'))
  assert.ok('error' in parseConnectLink('ftp://pc/?t=abc'))
  assert.ok('error' in parseConnectLink('http://pc:8765/'))
})

test('client.json round-trips, and a bad file means the full app', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'camclaude-client-'))
  try {
    assert.equal(readClientLink(dir), null)
    saveClientLink(dir, 'http://pc:8765/?t=tok')
    assert.equal(readClientLink(dir), 'http://pc:8765/?t=tok')
    writeFileSync(join(dir, 'client.json'), '﻿{"link":"http://pc:8765/?t=tok"}')
    assert.equal(readClientLink(dir), 'http://pc:8765/?t=tok')
    writeFileSync(join(dir, 'client.json'), '{"link":"http://pc:8765/"}')
    assert.equal(readClientLink(dir), null)
    writeFileSync(join(dir, 'client.json'), 'not json')
    assert.equal(readClientLink(dir), null)
    clearClientLink(dir)
    clearClientLink(dir) // already gone: no error
    assert.equal(readClientLink(dir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bypass permissions mode needs the Settings switch', () => {
  assert.equal(effectivePermissionMode('bypassPermissions', false), 'default')
  assert.equal(effectivePermissionMode('bypassPermissions', true), 'bypassPermissions')
  assert.equal(effectivePermissionMode('auto', false), 'auto')
  const values = (allow: boolean, current?: Parameters<typeof permissionModeChoices>[1]) =>
    permissionModeChoices(allow, current).map(m => m.value)
  assert.ok(values(true).includes('bypassPermissions'))
  assert.ok(!values(false).includes('bypassPermissions'))
  assert.ok(!values(false, 'auto').includes('bypassPermissions'))
  // A project that already uses bypass keeps the option, so its dialog doesn't change it silently.
  assert.ok(values(false, 'bypassPermissions').includes('bypassPermissions'))
})

test('effort levels follow what the model offers', () => {
  const models = cleanModelChoices([
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', description: '', supportsEffort: true, supportedEffortLevels: ['high', 'low', 'medium', 'bogus'] },
    { value: 'haiku', displayName: 'Haiku', description: '', supportsEffort: false },
  ])
  // Kept in the picker's order, unknown levels dropped.
  assert.deepEqual(effortLevelsFor('sonnet', models), ['low', 'medium', 'high'])
  // The resolved id finds the same row as the alias.
  assert.deepEqual(effortLevelsFor('claude-sonnet-5-5', models), ['low', 'medium', 'high'])
  assert.deepEqual(effortLevelsFor('haiku', models), [])
  // No model picked: Claude Code's default row.
  assert.equal(effortLevelsFor('', models).length, 5)
  // A model the list doesn't know offers every level.
  assert.equal(effortLevelsFor('claude-unknown-1', models).length, 5)
  assert.equal(effortLevelsFor('sonnet', []).length, 5)
})

test('cleanEffort keeps known levels only', () => {
  assert.equal(cleanEffort('xhigh'), 'xhigh')
  assert.equal(cleanEffort(''), undefined)
  assert.equal(cleanEffort('turbo'), undefined)
  assert.equal(cleanEffort(3), undefined)
  assert.equal(effortLabel(undefined), 'Default')
  assert.equal(effortLabel('xhigh'), 'Extra high')
})

test('a session without its own effort follows the project', () => {
  assert.equal(sessionEffort({}, { effort: 'medium' }), 'medium')
  assert.equal(sessionEffort({ effort: 'high' }, { effort: 'medium' }), 'high')
  assert.equal(sessionEffort({}, {}), undefined)
})

test('searchTerms splits words, keeps quoted phrases, and drops repeats', () => {
  assert.deepEqual(searchTerms('  Hand  "off now" hand '), ['hand', 'off now'])
  assert.deepEqual(searchTerms('   '), [])
  assert.deepEqual(searchTerms('""'), [])
})

test('findHits needs every term in one message and skips tool output', () => {
  const log = new ChatLog()
  log.apply('user', 'u1', { role: 'user', content: 'Set up the Plex status page' })
  log.apply('assistant', 'a1', {
    role: 'assistant',
    content: [
      { type: 'text', text: 'The plex page is up.' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'plex status page' } },
    ],
  })
  log.apply('user', 'u2', { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'plex page ok' }] })
  log.apply('user', 'u3', { role: 'user', content: 'status only' })
  const docs = searchDocs(log.items)
  assert.deepEqual(
    docs.map(d => d.itemId),
    ['u1', 'a1:0', 'u3'],
  )
  const { hits, total } = findHits(docs, searchTerms('PLEX page'), 1)
  assert.equal(total, 2)
  assert.deepEqual(hits, [{ itemId: 'u1', kind: 'user', snippet: 'Set up the Plex status page' }])
  assert.equal(findHits(docs, searchTerms('plex missing'), 5).total, 0)
})

test('snippet centers on the first match and marks cuts', () => {
  const text = `${'alpha '.repeat(60)}needle here ${'omega '.repeat(60)}`
  const s = snippet(text, ['needle'], 80)
  assert.ok(s.startsWith('…') && s.endsWith('…'), s)
  assert.ok(s.includes('needle here'), s)
  assert.ok(s.length <= 82, String(s.length))
  assert.equal(snippet('short\n\ntext', ['text']), 'short text')
})

test('movedIds moves one id and clamps the index', () => {
  assert.deepEqual(movedIds(['a', 'b', 'c'], 'a', 1), ['b', 'a', 'c'])
  assert.deepEqual(movedIds(['a', 'b', 'c'], 'c', 0), ['c', 'a', 'b'])
  assert.deepEqual(movedIds(['a', 'b', 'c'], 'b', 99), ['a', 'c', 'b'])
  assert.deepEqual(movedIds(['a', 'b', 'c'], 'b', -1), ['b', 'a', 'c'])
})

test('a project handoff limit replaces the app setting and keeps the hard stop gap', () => {
  const settings = { handoffTokens: 150_000, hardStopTokens: 190_000 }
  assert.deepEqual(limitsFor({}, settings), { handoff: 150_000, hardStop: 190_000 })
  assert.deepEqual(limitsFor(undefined, settings), { handoff: 150_000, hardStop: 190_000 })
  assert.deepEqual(limitsFor({ handoffTokens: 250_000 }, settings), { handoff: 250_000, hardStop: 290_000 })
  assert.deepEqual(limitsFor({ handoffTokens: 100_000 }, { handoffTokens: 150_000, hardStopTokens: 100_000 }), { handoff: 100_000, hardStop: 100_000 })
})

test('cleanHandoffTokens keeps positive numbers only', () => {
  assert.equal(cleanHandoffTokens(250_000), 250_000)
  for (const x of [0, -5, NaN, Infinity, '250000', undefined, null]) assert.equal(cleanHandoffTokens(x), undefined)
})

test('deckSummary keeps live sessions, names their project, and reads the first prompt', () => {
  const base = {
    projectId: 'p1',
    createdAt: 0,
    lastActivity: 5,
    unread: false,
    hasTranscript: true,
    archived: false,
    lastRequestTokens: 0,
    peakRequestTokens: 0,
    generation: 1,
    isLive: true,
    pending: [],
  }
  const state: AppState = {
    projects: [
      {
        id: 'p1',
        name: 'Deck',
        folder: 'C:/x',
        envFiles: [],
        guidance: '',
        permissionMode: 'default',
        model: '',
        createdAt: 0,
        collapsed: false,
      },
    ],
    sessions: [
      {
        ...base,
        id: 'a',
        title: 'Asks',
        status: 'needs-input',
        pending: [{ kind: 'permission', requestId: 'r1', toolName: 'Bash', title: 'Run npm test', detail: '', canAlwaysAllow: true }],
      },
      {
        ...base,
        id: 'q',
        title: 'Question',
        status: 'needs-input',
        pending: [{ kind: 'question', requestId: 'r2', questions: [{ question: 'Which?', header: '', multiSelect: false, options: [] }] }],
      },
      { ...base, id: 'old', title: 'Old', status: 'idle', archived: true },
    ] as SessionView[],
    settings: DEFAULT_SETTINGS,
    rateLimits: [
      { kind: 'five_hour', percentUsed: 42, resetsAt: 99 },
      { kind: 'seven_day', percentUsed: 10 },
    ],
    models: [],
    usage: {
      projects: {},
      sessions: {},
      all: { total: emptyTotals(), week: { ...emptyTotals(), costUsd: 12.5 } },
      weekStart: '2026-12-10',
      scanning: false,
    },
  }
  const d = deckSummary(state)
  assert.deepEqual(
    d.sessions.map(s => s.id),
    ['a', 'q'],
  )
  assert.equal(d.sessions[0].project, 'Deck')
  assert.deepEqual(d.sessions[0].pending, { requestId: 'r1', kind: 'permission', toolName: 'Bash', title: 'Run npm test' })
  assert.deepEqual(d.sessions[1].pending, { requestId: 'r2', kind: 'question', toolName: '', title: 'Which?' })
  assert.equal(d.fiveHour, 42)
  assert.equal(d.fiveHourResetsAt, 99)
  assert.equal(d.weekly, 10)
  assert.equal(d.weekCostUsd, 12.5)
})

test('parseDeckCommand accepts only well-formed show and respond messages', () => {
  assert.deepEqual(parseDeckCommand('{"op":"show","sessionId":"a"}'), { op: 'show', sessionId: 'a' })
  assert.deepEqual(parseDeckCommand('{"op":"respond","sessionId":"a","requestId":"r","decision":"deny"}'), {
    op: 'respond',
    sessionId: 'a',
    requestId: 'r',
    decision: 'deny',
  })
  assert.equal(parseDeckCommand('{"op":"respond","sessionId":"a","requestId":"r","decision":"always"}'), null)
  assert.equal(parseDeckCommand('{"op":"remove","sessionId":"a"}'), null)
  assert.equal(parseDeckCommand('not json'), null)
  assert.equal(parseDeckCommand('null'), null)
})

test('the shared folder setting takes full paths only', () => {
  assert.equal(cleanSharedFolder('  "\\\\nas\\pool\\CamClaude"  '), '\\\\nas\\pool\\CamClaude')
  assert.equal(cleanSharedFolder(''), '')
  assert.equal(cleanSharedFolder(undefined), '')
  assert.throws(() => cleanSharedFolder('CamClaude'))
  assert.throws(() => cleanSharedFolder('\\CamClaude'))
})

test('shared paths stay inside the shared folder', () => {
  const root = '\\\\nas\\pool\\CamClaude'
  assert.equal(resolveShared(root, ''), root)
  assert.equal(resolveShared(root, 'a/b.txt'), `${root}\\a\\b.txt`)
  for (const bad of ['..', '../x', 'a\\..\\..\\x', 'C:\\Windows', 'a.txt:stream']) assert.throws(() => resolveShared(root, bad), bad)
  assert.throws(() => resolveShared('', 'a.txt'))
  assert.ok(isInShared(root, '\\\\NAS\\pool\\camclaude\\a.txt'))
  assert.ok(!isInShared(root, '\\\\nas\\pool\\CamClaude2\\a.txt'))
  assert.ok(!isInShared(root, `${root}\\..\\other.txt`))
})

test('sessions use the shared folder without asking, except for writes in asking modes', () => {
  const root = '\\\\nas\\pool\\CamClaude'
  const file = { file_path: `${root}\\a.txt` }
  assert.ok(sharedToolAllowed(root, 'default', 'Read', file))
  assert.ok(sharedToolAllowed(root, 'plan', 'Grep', { path: root, pattern: '..x' }))
  assert.ok(sharedToolAllowed(root, 'auto', 'Write', file))
  assert.ok(!sharedToolAllowed(root, 'default', 'Write', file))
  assert.ok(!sharedToolAllowed(root, 'plan', 'Edit', file))
  assert.ok(!sharedToolAllowed(root, 'auto', 'Bash', { command: 'dir', ...file }))
  assert.ok(!sharedToolAllowed(root, 'auto', 'Read', { file_path: '\\\\nas\\pool\\secret.txt' }))
  assert.ok(!sharedToolAllowed(root, 'auto', 'Glob', { path: root, pattern: '../*' }))
  assert.ok(!sharedToolAllowed('', 'auto', 'Read', file))
})

test('shared uploads never replace a file and leave nothing behind when they break', async () => {
  const root = mkdtempSync(join(tmpdir(), 'camclaude-shared-'))
  try {
    assert.equal(await saveShared(root, '', 'a.txt', Readable.from(['one'])), 'a.txt')
    assert.equal(await saveShared(root, '', 'A.txt', Readable.from(['two'])), 'A (2).txt')
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one')
    const broken = Readable.from((async function* () { yield 'x'; throw new Error('lost') })())
    await assert.rejects(saveShared(root, '', 'b.txt', broken))
    assert.deepEqual((await listShared(root, '')).entries.map(e => e.name).sort(), ['A (2).txt', 'a.txt'])
    assert.equal(readdirSync(root).length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a phone reaches another PC through this one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'camclaude-peers-'))
  mkdirSync(join(dir, 'share'))
  writeFileSync(join(dir, 'share', 'a b.txt'), 'from the other PC')
  const quiet = () => undefined
  const sessions = [{ archived: false, status: 'needs-input' }, { archived: true, status: 'error' }]
  const make = (name: string, port: number, token: string, peers: PeerHub, invoke: (m: string) => unknown) => {
    const server = new RemoteServer({
      staticDir: dir,
      sharedFolder: () => (name === 'b' ? join(dir, 'share') : ''),
      invoke: async (_v, method) => invoke(method),
      onDisconnect: quiet,
      peers,
      pcs: () => [{ id: '', name, online: true, waiting: 0 }, ...peers.status()],
      log: quiet,
    })
    peers.onChange = () => server.pushPcs()
    return { server, start: () => server.apply({ remoteEnabled: true, remotePort: port, remoteScope: 'tailscale', remoteToken: token }) }
  }
  const hubA = new PeerHub(join(dir, 'a.json'), quiet)
  const a = make('a', 18765, 'token-a', hubA, () => 'answer from a')
  const b = make('b', 18766, 'token-b', new PeerHub(join(dir, 'b.json'), quiet), m => (m === 'getState' ? { sessions } : 'answer from b'))
  const seen: Record<string, unknown>[] = []
  const until = async (ok: (m: Record<string, unknown>) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const found = seen.find(ok)
      if (found) return found
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error(`never came: ${JSON.stringify(seen)}`)
  }
  let phone: WebSocket | undefined
  try {
    await Promise.all([a.start(), b.start()])
    hubA.add('B', 'http://127.0.0.1:18766/?t=token-b')
    const [{ id }] = hubA.list()
    assert.ok(!JSON.stringify([hubA.list(), hubA.status()]).includes('token-b'))
    assert.equal(new PeerHub(join(dir, 'a.json'), quiet).list()[0].id, id)

    const origin = 'http://127.0.0.1:18765'
    const Cookie = 'camclaude_token=token-a'
    phone = new WebSocket(`ws://127.0.0.1:18765/ws?pc=${id}`, { origin, headers: { Cookie } })
    phone.on('message', d => seen.push(JSON.parse(d.toString())))
    await until(m => m.event === 'pc' && (m.payload as { online: boolean }).online)
    phone.send(JSON.stringify({ id: 1, method: 'getChat', args: [] }))
    assert.equal((await until(m => m.id === 1)).result, 'answer from b')
    // The other PC still refuses desktop-only calls.
    phone.send(JSON.stringify({ id: 2, method: 'addPc', args: [] }))
    assert.match(String((await until(m => m.id === 2)).error), /Not available/)
    // Its waiting count arrives, and only this PC's list of PCs does.
    await until(m => m.event === 'pcs' && (m.payload as { waiting: number }[])[1]?.waiting === 1)
    assert.ok(seen.filter(m => m.event === 'pcs').every(m => (m.payload as { name: string }[])[0].name === 'a'))
    // Events from this PC don't reach a phone that shows the other one.
    a.server.broadcast('chat', 'a')
    b.server.broadcast('chat', 'b')
    await until(m => m.event === 'chat')
    assert.deepEqual(seen.filter(m => m.event === 'chat').map(m => m.payload), ['b'])

    // Shared files come from the other PC, and need this PC's cookie and origin.
    const file = `${origin}/shared/a%20b.txt?pc=${id}`
    assert.equal(await (await fetch(file, { headers: { Cookie } })).text(), 'from the other PC')
    assert.equal((await fetch(file)).status, 401)
    const put = (o: string) => fetch(`${origin}/shared/up.txt?pc=${id}`, { method: 'PUT', body: 'hi', headers: { Cookie, Origin: o } })
    assert.equal((await put('http://evil.example')).status, 403)
    assert.equal((await put(origin)).status, 201)
    assert.equal(readFileSync(join(dir, 'share', 'up.txt'), 'utf8'), 'hi')

    // The other PC goes away, then comes back.
    seen.length = 0
    await b.server.stop()
    await until(m => m.event === 'pc' && !(m.payload as { online: boolean }).online)
    phone.send(JSON.stringify({ id: 3, method: 'getChat', args: [] }))
    assert.match(String((await until(m => m.id === 3)).error), /reach B/)
    assert.equal((await fetch(file, { headers: { Cookie } })).status, 502)
    seen.length = 0
    await b.start()
    for (let i = 0; i < 300 && !seen.some(m => m.event === 'pc' && (m.payload as { online: boolean }).online); i++) {
      await new Promise(r => setTimeout(r, 25))
    }
    phone.send(JSON.stringify({ id: 4, method: 'getChat', args: [] }))
    assert.equal((await until(m => m.id === 4)).result, 'answer from b')

    // Removing a PC hangs up on the phone showing it, and tells it why when it reconnects.
    const hungUp = new Promise(r => phone?.once('close', r))
    hubA.remove(id)
    await hungUp
    seen.length = 0
    phone = new WebSocket(`ws://127.0.0.1:18765/ws?pc=${id}`, { origin, headers: { Cookie } })
    phone.on('message', d => seen.push(JSON.parse(d.toString())))
    await until(m => m.event === 'pc' && (m.payload as { gone?: boolean }).gone === true)
  } finally {
    phone?.terminate()
    await Promise.all([a.server.stop(), b.server.stop()])
    hubA.watch(false)
    rmSync(dir, { recursive: true, force: true })
  }
  assert.equal(countWaiting([{ archived: false, status: 'error' }, { archived: false, status: 'running' }]), 1)
})

test('a session lists, reads, and prompts sessions on another PC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'camclaude-pctools-'))
  const quiet = () => undefined
  const id = '11111111-aaaa-4aaa-8aaa-111111111111'
  const session = { id, projectId: 'p', title: 'Build it', status: 'idle', archived: false, lastActivity: 1, pending: [] as unknown[], successorId: undefined as string | undefined }
  const sent: unknown[][] = []
  const hubB = new PeerHub(join(dir, 'b.json'), quiet)
  const b = new RemoteServer({
    staticDir: dir,
    sharedFolder: () => '',
    invoke: async (_v, method, args) => {
      if (method === 'getState') return { projects: [{ id: 'p', name: 'Games' }], sessions: [session], settings: { remoteToken: 'token-b' } }
      if (method === 'getChat') return [{ kind: 'user', id: '1', text: 'old' }, { kind: 'assistant', id: '2', text: 'done' }]
      if (method !== 'send') throw new Error('unexpected')
      sent.push(args)
      session.status = 'running'
      setTimeout(() => (session.status = 'idle'), 500)
      return undefined
    },
    onDisconnect: quiet,
    peers: hubB,
    pcs: () => [],
    log: quiet,
  })
  const start = () => b.apply({ remoteEnabled: true, remotePort: 18767, remoteScope: 'tailscale', remoteToken: 'token-b' })
  const hub = new PeerHub(join(dir, 'a.json'), quiet)
  const tools = new PcTools(hub, 'PC-A', quiet)
  // The handlers, without the MCP transport around them.
  const t = tools as unknown as {
    list: (pc?: string) => Promise<string>
    read: (a: { pc?: string; session: string; messages?: number; waitSeconds?: number }) => Promise<string>
    send: (a: { pc?: string; session: string; prompt: string }, title: string) => Promise<string>
  }
  try {
    assert.equal(tools.server(() => ''), undefined) // no other PC, no tools
    await start()
    hub.add('Cam Gaming', 'http://127.0.0.1:18767/?t=token-b')
    assert.ok(tools.server(() => ''))
    let watching = false
    const watch = hubB.watch.bind(hubB)
    hubB.watch = on => {
      watching ||= on
      watch(on)
    }
    const listed = await t.list()
    assert.match(listed, /Cam Gaming:\n- Build it \| project: Games \| idle .*11111111-aaaa/)
    assert.ok(!listed.includes('token-b'))

    assert.match(await t.send({ pc: 'cam gaming', session: id, prompt: 'run the build' }, 'My task'), /Sent to “Build it”/)
    assert.equal(sent[0][0], id)
    assert.match(String(sent[0][1]), /from the session “My task” on PC-A\. The user didn't type it\.[^]*\n\nrun the build$/)
    const reply = await t.read({ session: id.slice(0, 8), messages: 1, waitSeconds: 10 })
    assert.match(reply, /Status: idle\.\n\n\[assistant\] done$/)
    assert.equal(watching, false) // another PC's connection isn't a phone

    const detail = tools.permissionDetail('mcp__camclaude-pcs__send_to_pc_session', { session: id, prompt: 'hi' })
    assert.equal(detail, 'To “Build it” on Cam Gaming\n\nhi')
    assert.equal(tools.permissionDetail('Bash', {}), undefined)

    session.successorId = 'next'
    await assert.rejects(t.send({ session: id, prompt: 'x' }, ''), /successor, next/)
    await assert.rejects(t.read({ pc: 'nope', session: id }), /No single PC is named nope/)
    assert.equal(sent.length, 1)
    await b.stop()
    await assert.rejects(t.read({ session: id }), /Can't reach Cam Gaming/)
  } finally {
    await b.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  assert.throws(() => findSession([], 'abc'), /No session/)
  assert.ok(formatChat([{ kind: 'user', id: '1', text: 'x'.repeat(10_000) }], 10).includes('4000 more characters'))
  assert.ok(!peerPrompt('a\nb', 'PC', 'x').split('\n')[0].includes('\n'))
})
