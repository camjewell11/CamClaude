// End-to-end smoke test of SessionManager outside Electron, with real Claude calls (about six
// small requests): one turn in a throwaway project (with a photo attached), a turn with a PDF and a
// saved text file attached, a manual handoff, and a
// check that the successor does not hand off again. The first session picks one add-on
// (sql-specialist) and runs on Haiku, then switches to Sonnet before the handoff; the successor must
// inherit both the add-on and Sonnet. Effort starts at low and switches to high with the model; the
// successor must inherit high. Run: npm run smoke [-- <scratch dir>]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

const root = new URL('../src/main/', import.meta.url).href
const { Store } = await import(root + 'store.ts')
const { SessionManager } = await import(root + 'sessions.ts')
const { AddonStore } = await import(root + 'addons.ts')

const base = process.argv[2] ?? join(tmpdir(), `camclaude-smoke-${Date.now()}`)
const data = join(base, 'data')
const work = join(base, 'work')
mkdirSync(data, { recursive: true })
mkdirSync(work, { recursive: true })
writeFileSync(join(work, '.env'), 'SMOKE_TOKEN=secret-value-123\n')

const store = new Store(data, base)
store.updateSettings({ handoffTokens: 1000, hardStopTokens: 1_000_000, autoContinue: true })
const project = {
  id: randomUUID(), name: 'Smoke', folder: work, envFiles: ['.env'], guidance: 'Keep replies to one short sentence.',
  permissionMode: 'default', model: '', createdAt: Date.now(), collapsed: false,
}
store.addProject(project)

const logs: string[] = []
const mgr = new SessionManager(store, join(data, 'handoffs'), (l: string) => logs.push(l), new AddonStore(join(data, 'addons'), (l: string) => logs.push(l)))
const seen: string[] = []
const suggestions: string[] = []
mgr.on('state', () => {
  for (const s of mgr.views()) {
    const line = `${s.id.slice(0, 8)} gen${s.generation} ${s.status}${s.archived ? ' archived:' + s.archivedReason : ''} tok=${s.lastRequestTokens} pending=${s.pending.length}`
    if (seen.at(-1) !== line) seen.push(line)
    if (s.suggestion && !suggestions.includes(s.suggestion)) suggestions.push(s.suggestion)
    // Deny any permission prompt so the test can't hang.
    for (const p of s.pending) mgr.respond(s.id, p.requestId, p.kind === 'question' ? { kind: 'cancel' } : { kind: 'permission', decision: 'deny', message: 'smoke test' })
  }
})
mgr.on('handoff', (h: { from: string; to: string }) => seen.push(`HANDOFF ${h.from.slice(0, 8)} -> ${h.to.slice(0, 8)}`))

// A 16x16 solid red PNG, to check that an attached image reaches Claude.
const RED_PNG = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGO4oKBAEmIY1TCqYfhqAABLfxAQeNDhBQAAAABJRU5ErkJggg=='
const first = mgr.createSession(
  project.id,
  'Reply with exactly the word: pong. Also tell me which environment variable names you were told about, and the color of the attached image in one word. Finally, answer yes or no: is an agent type named sql-specialist:sql-specialist available to you?',
  { addons: ['sql-specialist'], model: 'haiku', effort: 'low' },
  [{ mediaType: 'image/png', data: RED_PNG }],
)

// Wait for the first turn, then hand off by hand (the growth rule stops an automatic one here).
while (!(store.session(first.id).status === 'idle' && store.session(first.id).lastRequestTokens > 0)) await new Promise(r => setTimeout(r, 500))
const firstModel = store.session(first.id).activeModel ?? ''
console.log(`--- model on the first turn: ${firstModel}; models listed: ${store.models.map((m: { value: string }) => m.value).join(', ')}`)

// Two prompts in quick succession: Claude Code might merge the second into the running turn, so it
// gets no result of its own. The session must still go idle (session_state_changed 'idle').
seen.push('TWO QUICK PROMPTS')
void mgr.send(first.id, 'Use the Glob tool to list *.env files here, then reply with one word: listed.')
// Send the second as soon as the Glob call shows up, while the turn is still running.
const toolBy = Date.now() + 60_000
while (!(await mgr.getChat(first.id)).some((i: { kind: string }) => i.kind === 'tool') && Date.now() < toolBy) await new Promise(r => setTimeout(r, 50))
void mgr.send(first.id, 'Also reply with the word: second.')
const idleBy = Date.now() + 120_000
await new Promise(r => setTimeout(r, 1000))
while (store.session(first.id).status !== 'idle' && Date.now() < idleBy) await new Promise(r => setTimeout(r, 500))
const settledAfterQuickPrompts = store.session(first.id).status === 'idle'
const merged = logs.some(l => l.includes('merged into earlier turns'))
console.log(`--- idle after two quick prompts: ${settledAfterQuickPrompts} (second prompt merged: ${merged})`)

// Files: a one-page PDF goes inline as a document; a text file is saved under uploads/ and Claude
// reads it from there (any permission prompt is denied above, so a prompt fails this check).
function tinyPdf(text: string): string {
  const content = `BT /F1 24 Tf 20 40 Td (${text}) Tj ET`
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objs.forEach((o, i) => {
    offsets.push(pdf.length)
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1').toString('base64')
}
// A changed project limit restarts the idle process, which must resume the conversation.
store.updateProject(project.id, { handoffTokens: 2000 })
seen.push('FILES')
await mgr.send(first.id, 'Reply with only two words: the code word printed in the attached PDF, then the code word inside the attached text file.', [
  { mediaType: 'application/pdf', data: tinyPdf('PELICAN'), name: 'code.pdf' },
  { mediaType: 'text/plain', data: Buffer.from('The code word is MARZIPAN.\n').toString('base64'), name: 'code.txt' },
])
const filesBy = Date.now() + 120_000
await new Promise(r => setTimeout(r, 1000))
while (store.session(first.id).status !== 'idle' && Date.now() < filesBy) await new Promise(r => setTimeout(r, 500))
const afterFiles = await mgr.getChat(first.id)
const fileItem = afterFiles.find((i: { kind: string; files?: string[] }) => i.kind === 'user' && i.files?.length)
const lastReply = afterFiles.filter((i: { kind: string }) => i.kind === 'assistant').at(-1)?.text ?? ''
const filesOk = JSON.stringify(fileItem?.files) === JSON.stringify(['code.pdf', 'code.txt']) && /pelican/i.test(lastReply) && /marzipan/i.test(lastReply)
console.log(`--- files: chips ${JSON.stringify(fileItem?.files)}, reply ${JSON.stringify(lastReply.slice(0, 200))}`)

// Switch the live process to another model; the handoff turn and the successor run on it.
await mgr.setModel(first.id, 'sonnet')
let effortSwitchError = ''
await mgr.setEffort(first.id, 'high').catch((err: unknown) => { effortSwitchError = String(err) })
seen.push('MANUAL handoffNow')
mgr.handoffNow(first.id)

const deadline = Date.now() + 240_000
const done = () => {
  const s = store.sessions
  const succ = s.find((x: { generation: number }) => x.generation === 2)
  return succ && succ.status === 'idle' && succ.hasTranscript && (succ.lastRequestTokens > 0)
}
while (!done() && Date.now() < deadline) await new Promise(r => setTimeout(r, 1000))

console.log('--- state transitions')
console.log(seen.join('\n'))
for (const s of store.sessions) {
  console.log(`--- chat for ${s.id.slice(0, 8)} (gen ${s.generation}, "${s.title}")`)
  for (const i of await mgr.getChat(s.id)) console.log(`[${i.kind}] ${(('text' in i ? i.text : i.kind === 'tool' ? i.name + ' ' + i.summary : '') as string).slice(0, 300).replace(/\n/g, ' ⏎ ')}`)
}
console.log('--- rate limits', JSON.stringify(mgr.rateWindows()))
console.log('--- first session record', JSON.stringify(store.session(first.id)))
console.log('--- stderr/log lines', logs.length, logs.slice(-5).join('\n'))
mgr.stopAll()
store.flush()
const cascaded = store.sessions.some((x: { generation: number }) => x.generation > 2)
// Handoffs must not pile up: the predecessor is archived, and only the successor stays visible.
const firstRec = store.session(first.id)
const visible = store.sessions.filter((x: { archived: boolean }) => !x.archived).length
const firstChat = await mgr.getChat(first.id)
const sawImage = firstChat.some((i: { kind: string; images?: string[] }) => i.kind === 'user' && i.images?.length === 1) &&
  firstChat.some((i: { kind: string; text?: string }) => i.kind === 'assistant' && /red/i.test(i.text ?? ''))
console.log(`--- image attached and described as red: ${sawImage}`)
// Informational: Claude Code skips suggestions on a first turn and might return none.
console.log(`--- prompt suggestions seen: ${suggestions.length ? suggestions.map(x => JSON.stringify(x)).join(', ') : 'none'}`)
const succRec = store.sessions.find((x: { generation: number }) => x.generation === 2)
const addonWarnings = [...firstChat, ...(succRec ? await mgr.getChat(succRec.id) : [])]
  .filter((i: { kind: string; text?: string }) => i.kind === 'notice' && /add-on|didn't load/i.test(i.text ?? '') && !/Downloading/.test(i.text ?? ''))
const sawAddon = firstChat.some((i: { kind: string; text?: string }) => i.kind === 'assistant' && /\byes\b/i.test(i.text ?? ''))
const addonOk = sawAddon && !addonWarnings.length && JSON.stringify(succRec?.addons) === JSON.stringify(['sql-specialist'])
console.log(`--- add-on: agent seen ${sawAddon}, warnings ${addonWarnings.length}, successor addons ${JSON.stringify(succRec?.addons)}`)
const handoffModel = firstRec.activeModel ?? ''
const succModel = succRec?.activeModel ?? ''
const modelOk = /haiku/i.test(firstModel) && /sonnet/i.test(handoffModel) && succRec?.model === 'sonnet' && /sonnet/i.test(succModel) && store.models.length > 0
console.log(`--- model: first turn ${firstModel}, handoff turn ${handoffModel}, successor asked ${succRec?.model} and ran ${succModel}`)
const effortOk = !effortSwitchError && store.session(first.id).effort === 'high' && succRec?.effort === 'high'
console.log(`--- effort: switch error ${effortSwitchError || 'none'}, first ${store.session(first.id).effort}, successor ${succRec?.effort}`)
const limitOk = logs.some(l => l.includes('restarting for a handoff limit of 2k'))
console.log(`--- project handoff limit: process restarted ${limitOk}`)
const piledUp =!(firstRec.archived && firstRec.archivedReason === 'handoff' && firstRec.successorId) || visible !== 1
console.log(`--- visible sessions after handoff: ${visible}, first archived: ${firstRec.archived} (${firstRec.archivedReason})`)
const verdict = !settledAfterQuickPrompts
  ? 'SMOKE FAIL: the session stayed busy after two quick prompts'
  : !done()
  ? 'SMOKE TIMEOUT'
  : cascaded
    ? 'SMOKE FAIL: the successor handed off again'
    : piledUp
      ? 'SMOKE FAIL: the handed-off session was not archived'
      : !sawImage
        ? 'SMOKE FAIL: the attached image did not reach Claude'
        : !filesOk
          ? 'SMOKE FAIL: the attached PDF or saved file did not reach Claude'
          : !addonOk
          ? 'SMOKE FAIL: the add-on did not load or was not inherited'
          : !modelOk
            ? 'SMOKE FAIL: the model was not applied, switched, or inherited'
            : !effortOk
              ? 'SMOKE FAIL: the effort level was not switched or inherited'
              : !limitOk
                ? 'SMOKE FAIL: a new project handoff limit did not restart the process'
                : 'SMOKE OK'
console.log(verdict)
process.exit(verdict === 'SMOKE OK' ? 0 : 1)
