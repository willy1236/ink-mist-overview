import { assert, test } from 'orca/testing'
import { fakeEnv, NOW } from '../test/support'
import type { Handoff, MemoryFile, QuotaAccount, Snapshot, TreeBot, TreeItem, TreeWorker, TreeWorkspace } from './model'
import { createOverview } from './overview'
import { buildView, duration, lampOf, scheduleTime, waitText, type MapRow } from './view'

const worker = (over: Partial<TreeWorker> = {}): TreeWorker => ({
  ref: 'ctx_1', title: 'w', agent: 'claude', role: null, state: 'running', waitingFor: null, rawState: 'working', startedAt: NOW - 12 * 60_000, stateAt: null,
  finishedAt: null, workspace: 'ws', place: 'ws name', terminal: 'term_1', repo: 'r', branch: 'b', pr: null, ...over
})
const item = (over: Partial<TreeItem> = {}): TreeItem => ({
  number: 1, title: 'an item', status: 'in_progress', stale: false, lastActivityAt: NOW, asking: null, prs: [], workers: [], ...over
})
/** An item with a worker to show, so it is drawn whether idle items are or not. */
const busy = (over: Partial<TreeItem> = {}): TreeItem => item({ workers: [worker({ startedAt: NOW - 3600_000 })], ...over })
const bot = (name: string, over: Partial<TreeBot> = {}): TreeBot => ({
  name, agent: 'claude', host: 'local', env: null, paused: false, unreadable: false, home: null, unreadAt: null, lastActivityAt: 0, items: [], loose: [], sessions: [], ...over
})
const space = (name: string, over: Partial<TreeWorkspace> = {}): TreeWorkspace => ({ id: `ws-${name}`, name, repo: 'repo', session: null, unreadAt: null, lastActivityAt: 0, loose: [], ...over })
const empty = { data: null, error: null, dataAt: null, loading: false }
const snap = (bots: TreeBot[], handoffs: Handoff[] = [], more: Partial<Snapshot> = {}, spaces: TreeWorkspace[] = [], roster = bots.map((b) => b.name)): Snapshot => ({
  automations: empty, quota: empty, memory: empty,
  dispatch: { ...empty, data: { roster, bots, workspaces: spaces, unreadWorkspaces: [], handoffs, warnings: [] }, dataAt: NOW },
  ...more
})
const kinds = (rows: MapRow[]) => rows.map((r) => r.kind)
const rowsOf = (v: ReturnType<typeof buildView>, i = 0) => v.lines[i].rows

test('duration: minutes, hours, days', () => {
  assert.deepEqual([30_000, 12 * 60_000, 2 * 3600_000, 3 * 24 * 3600_000].map(duration), ['<1m', '12m', '2h', '3d'])
})

test('a bot is one line: a station per item, a branch per worker, the loose workers first', () => {
  const v = buildView(snap([bot('bot-a', { loose: [worker({ ref: 'l' })], items: [item({ workers: [worker(), worker({ ref: 'ctx_2', state: 'done', rawState: 'completed', finishedAt: NOW - 600_000 })] })] }), bot('GPT', { paused: true })]), NOW)
  assert.equal(v.lines.length, 1, 'a bot with nothing to draw has no line')
  assert.deepEqual(kinds(rowsOf(v)), ['start', 'worker', 'item', 'worker', 'worker'])
  const [, loose, , run, done] = rowsOf(v)
  assert.equal(loose.kind === 'worker' && loose.age, '12m')
  assert.equal(run.kind === 'worker' && run.age, '12m')
  assert.equal(done.kind === 'worker' && done.done, true)
  const { shapes, height } = v.lines[0]
  assert.equal(height, 32 + 26 * 4)
  assert.equal(shapes[0].type === 'path' && shapes[0].width, 3.5, 'the trunk is drawn first so stations sit on it')
  assert.deepEqual(shapes.filter((s) => s.type === 'path').length, 4, 'the trunk and one branch per worker')
  assert.deepEqual(shapes.filter((s) => s.type === 'glyph').map((s) => s.type === 'glyph' && s.glyph), ['run', 'item', 'run', 'done', 'terminus'])
})

test('the platform lists everything that waits on the person, the longest wait first', () => {
  const waiting = worker({ title: '', state: 'waiting', waitingFor: 'permission prompt (via hook)', role: '審查', agent: 'codex', stateAt: NOW - 4 * 60_000 })
  const star = bot('bot-a', { unreadAt: NOW - 2 * 60_000, items: [item({ title: 'v2 不放行', status: 'needs_you', lastActivityAt: NOW - 25 * 60_000 })] })
  const mist = space('feat/lint', { loose: [waiting] })
  const v = buildView(snap([star], [], {}, [mist]), NOW)
  assert.deepEqual(v.platform.map((p) => [p.who, p.title, p.age, p.quiet]), [
    ['bot-a', 'v2 不放行', '25m', false],
    ['feat/lint', '審查 · codex 等核准', '4m', false],
    ['bot-a', '回覆了你', '2m', true]
  ])
  assert.deepEqual(v.platform[1].action, { type: 'worker', terminal: 'term_1', workspace: 'ws' })
  assert.equal(v.platform[1].color, null, 'a workspace has no route colour')
  assert.equal(v.counts.wait, 3)
})

test('a workspace that waits on a reply but dispatched nothing is on the platform only', () => {
  const s = snap([bot('bot-a', { items: [busy()] })])
  if (s.dispatch.data) s.dispatch.data.unreadWorkspaces = [{ id: 'w1', name: 'quant', repo: 'r', at: NOW - 40 * 60_000 }]
  const v = buildView(s, NOW)
  assert.deepEqual(v.platform.map((p) => [p.who, p.title, p.age]), [['quant', '回覆了你', '40m']])
  assert.deepEqual(v.platform[0].action, { type: 'workspace', workspace: 'w1' })
  assert.equal(v.lines.length, 1)
})

test('an unread bot line has an amber start with the time since, and its chat as the click target', () => {
  const v = buildView(snap([bot('bot-a', { env: 'server-1', unreadAt: NOW - 2 * 60_000, items: [item()] })]), NOW)
  const start = rowsOf(v)[0]
  assert.deepEqual(start.kind === 'start' && [start.unreadAge, start.action], ['2m', { type: 'bot', name: 'bot-a', env: 'server-1' }])
  const terminus = v.lines[0].shapes.find((s) => s.type === 'glyph' && s.glyph === 'terminus')
  assert.equal(terminus?.type === 'glyph' && terminus.unread, true)
})

test('workspaces are lines of their own: square start, grey route, only loose workers; one without workers is not drawn', () => {
  const v = buildView(snap([bot('bot-a', { items: [busy()], lastActivityAt: NOW - 3600_000 })], [], {}, [space('feat/x', { loose: [worker()] }), space('idle')]), NOW)
  assert.deepEqual(v.lines.map((l) => [l.kind, l.id]), [['workspace', 'workspace:ws-feat/x'], ['bot', 'bot:bot-a']].reverse().reverse())
  const line = v.lines.find((l) => l.kind === 'workspace')
  const glyphs = line?.shapes.filter((s) => s.type === 'glyph') ?? []
  assert.equal(glyphs.some((g) => g.type === 'glyph' && g.glyph === 'workspace' && g.color === 'var(--neutral-line)'), true)
  const start = line?.rows[0]
  assert.deepEqual(start?.kind === 'start' && [start.name, start.badge, start.action], ['feat/x', 'repo', { type: 'workspace', workspace: 'ws-feat/x' }])
})

test('a conversation the person opened is a root of its own, workers or not: running counts, waiting is on the platform, finished is grey', () => {
  const session = (id: string, state: 'running' | 'waiting' | 'done', stateAt: number) => ({ id, title: `chat ${id}`, agent: 'claude', state, stateAt })
  const v = buildView(snap([], [], {}, [
    space('main', { session: session('s1', 'running', NOW - 60_000), loose: [worker()] }),
    space('main', { session: session('s2', 'waiting', NOW - 5 * 60_000) }),
    space('main', { session: session('s3', 'done', NOW - 2 * 3600_000) })
  ]), NOW)
  assert.deepEqual(v.lines.map((l) => l.id), ['session:s1', 'session:s2', 'session:s3'])
  const starts = v.lines.map((l) => l.rows[0])
  assert.deepEqual(starts.map((r) => r.kind === 'start' && [r.name, r.badge, r.session?.lamp, r.session?.tag, r.session?.age]), [
    ['chat s1', 'repo', 'run', 'run', '1m'], ['chat s2', 'repo', 'wait', null, '5m'], ['chat s3', 'repo', 'done', null, '2h']
  ])
  // The conversation and the worker under it both run.
  assert.deepEqual(v.counts, { wait: 1, bad: 0, run: 2 })
  assert.deepEqual(v.platform.map((p) => [p.who, p.title]), [['chat s2', '等你']])
  assert.deepEqual(kinds(rowsOf(v, 0)), ['start', 'worker'])
  // Each conversation's lamp sits beside its square start.
  assert.deepEqual(v.lines.map((l) => l.shapes.find((g) => g.type === 'glyph' && g.y === 16 && g.x !== 9)).map((g) => g?.type === 'glyph' && g.glyph), ['run', 'wait', 'done'])
})

test('the open conversations of a bot are stations on its trunk: running counts, waiting is on the platform in the bot colour, finished is grey', () => {
  const v = buildView(snap([bot('bot-a', { sessions: [
    { id: 'a', title: 'chat a', agent: 'claude', state: 'running', stateAt: NOW - 60_000, items: [], workers: [] },
    { id: 'b', title: 'chat b', agent: 'claude', state: 'waiting', stateAt: NOW - 120_000, items: [], workers: [] },
    { id: 'c', title: 'chat c', agent: 'claude', state: 'done', stateAt: NOW - 3 * 3600_000, items: [], workers: [] }
  ] })]), NOW)
  const rows = rowsOf(v).filter((r) => r.kind === 'tab')
  assert.deepEqual(rows.map((r) => r.kind === 'tab' && [r.title, r.tag, r.waiting, r.done, r.age]), [
    ['chat a', 'run', false, false, '1m'], ['chat b', null, true, false, '2m'], ['chat c', null, false, true, '3h']
  ])
  assert.deepEqual(rows[0].kind === 'tab' && rows[0].action, { type: 'bot', name: 'bot-a', env: null, chat: 'a' }, 'a tab opens its own chat')
  assert.deepEqual(v.platform[0].action, { type: 'bot', name: 'bot-a', env: null, chat: 'b' })
  assert.deepEqual(v.lines[0].shapes.flatMap((g) => (g.type === 'glyph' && g.x === 9 && g.glyph !== 'terminus' ? [g.glyph] : [])), ['run', 'waiting', 'station'])
  assert.deepEqual(v.counts, { wait: 1, bad: 0, run: 1 })
  assert.deepEqual(v.platform.map((p) => [p.who, p.title, p.color]), [['bot-a', 'chat b', 'var(--l1)']])
})

test('a bot conversation holds the workers it dispatched; workers of a closed conversation stay on the bot', () => {
  const v = buildView(snap([bot('bot-a', {
    loose: [worker({ title: 'orphan' })],
    sessions: [{ id: 'a', title: 'chat a', agent: 'claude', state: 'done', stateAt: NOW - 60_000, items: [], workers: [worker({ title: 'mine' })] }]
  })]), NOW)
  const rows = rowsOf(v)
  assert.deepEqual(rows.map((r) => (r.kind === 'worker' ? `worker:${r.title.split(' · ')[0]}` : r.kind)), ['start', 'worker:orphan', 'tab', 'worker:mine'])
})

test('a tab holds its items, and each level is indented further than the one above', () => {
  const v = buildView(snap([bot('bot-a', { sessions: [
    { id: 'a', title: 'chat a', agent: 'claude', state: 'done', stateAt: NOW - 60_000, items: [item({ workers: [worker()] })], workers: [worker({ ref: 'x' })] }
  ] })]), NOW)
  const rows = rowsOf(v).slice(1)
  assert.deepEqual(rows.map((r) => r.kind), ['tab', 'item', 'worker', 'worker'])
  const indents = rows.map((r) => ('indent' in r ? r.indent : 0))
  assert.ok(indents[0] < indents[1] && indents[1] < indents[2], 'tab, then its item, then the item\'s worker')
  assert.equal(indents[3], indents[1], 'a worker of the tab itself sits beside its items')
})

test('an idle item, waiting on nobody with no worker to show, is drawn grey only in the lines that ask for it', () => {
  const v = buildView(snap([bot('bot-a', { items: [busy(), item({ number: 2, title: 'idle' })] })]), NOW)
  const titles = (lines: typeof v.lines) => lines[0].rows.flatMap((r) => (r.kind === 'item' ? [[r.title, r.idle]] : []))
  assert.deepEqual(titles(v.lines), [['an item', false]])
  assert.deepEqual(titles(v.linesWithIdle), [['an item', false], ['idle', true]])
  assert.equal(v.linesWithIdle[0].shapes.some((g) => g.type === 'glyph' && g.glyph === 'item' && g.color === 'var(--neutral-line)'), true)
  assert.equal(buildView(snap([bot('bot-b', { items: [item()] })]), NOW).lines.length, 0, 'a bot with only idle items has no line')
})

test('a worker names its workspace, unless the line already stands for it', () => {
  const v = buildView(snap([bot('bot-a', { loose: [worker()] })], [], {}, [space('x', { id: 'ws', loose: [worker()] })]), NOW)
  const places = v.lines.map((l) => l.rows.flatMap((r) => (r.kind === 'worker' ? [r.place] : [])))
  assert.deepEqual(places, [['ws name'], [null]])
})

test('lines are ordered by their latest worker activity', () => {
  const a = bot('a', { items: [item({ workers: [worker({ stateAt: NOW - 3600_000 })] })] })
  const b = bot('b', { items: [item({ workers: [worker({ stateAt: NOW - 60_000 })] })] })
  assert.deepEqual(buildView(snap([a, b]), NOW).lines.map((l) => l.id), ['bot:b', 'bot:a'])
})

test('counters: platform rows, failed or stuck workers plus failed schedules, running workers', () => {
  const stuck = worker({ state: 'stuck', rawState: 'stalled' })
  const failed = worker({ state: 'stuck', rawState: 'failed' })
  const prFails = worker({ state: 'done', rawState: 'completed', finishedAt: NOW - 1000, pr: { url: 'u', label: 'o/r#1', status: { state: 'OPEN', checks: 'failing' } } })
  const asking = worker({ state: 'waiting', waitingFor: 'x' })
  const automation = { id: 'a', name: '晨間簡報', schedule: '', enabled: true, nextRunAt: NOW + 3600_000, runs: [{ id: 'r', outcome: 'failed' as const, status: 'failed', at: NOW, error: null }] }
  const s = snap([bot('bot-a', { items: [item({ status: 'needs_you' }), item({ number: 2, workers: [worker(), stuck, failed, prFails, asking] })] })], [], { automations: { ...empty, data: { automations: [automation] }, dataAt: NOW } })
  const v = buildView(s, NOW)
  assert.deepEqual(v.counts, { wait: 2, bad: 4, run: 1 }, 'a worker that waits on the person is not counted as running')
  assert.deepEqual([stuck, failed, prFails, asking].map(lampOf), ['stuck', 'bad', 'bad', 'wait'])
  assert.deepEqual(v.schedule.stops.map((x) => [x.name, x.bad]), [['晨間簡報', true]])
})

test('a waiting item is the amber square; its chat is the click target', () => {
  const v = buildView(snap([bot('bot-a', { env: 'server-1', items: [item({ status: 'needs_you', lastActivityAt: NOW - 25 * 60_000 })] })]), NOW)
  const row = rowsOf(v)[1]
  assert.deepEqual(row.kind === 'item' && [row.age, row.action], ['25m', { type: 'bot', name: 'bot-a', env: 'server-1' }])
  assert.equal(v.lines[0].shapes.some((s) => s.type === 'glyph' && s.glyph === 'itemWaiting'), true)
})

test('a worker row says its task and agent; untitled, role and agent; only a wait or a failure writes a state word', () => {
  const titled = rowsOf(buildView(snap([bot('bot-a', { loose: [worker({ title: '填入問卷網址並開 PR', role: '實作' })] })]), NOW))[1]
  assert.deepEqual(titled.kind === 'worker' && [titled.label, titled.agent], ['填入問卷網址並開 PR', 'claude'])
  const v = buildView(snap([bot('bot-a', { items: [item({ workers: [
    worker({ title: '', role: '實作' }), worker({ title: '', ref: 'b', agent: 'codex', state: 'waiting', waitingFor: 'permission prompt (via hook)' }), worker({ title: '', ref: 'c', state: 'stuck', rawState: 'stalled' }), worker({ title: '', ref: 'd', agent: null })] })] })]), NOW)
  const w = rowsOf(v).filter((r) => r.kind === 'worker')
  // Failures and waits come before the ones that run.
  assert.deepEqual(w.map((r) => r.kind === 'worker' && [r.label, r.stateText]), [
    ['codex', '等核准'],
    ['claude', '卡住'],
    ['實作 · claude', ''],
    ['worker', '']
  ])
  // Only what is known is shown: the role alone when no agent is, the bare word only when neither is.
  const only = buildView(snap([bot('bot-a', { items: [item({ workers: [worker({ title: '', role: '審查', agent: null })] })] })]), NOW)
  assert.equal(rowsOf(only).find((r) => r.kind === 'worker')?.kind === 'worker' && (rowsOf(only)[2] as { label: string }).label, '審查')
  assert.deepEqual(['permission prompt (via hook)', 'Claude asked a question', 'x', null].map(waitText), ['等核准', '等你回答', '等你', '等你'])
})

test('stale items are left out unless they wait on the person; finished workers older than an hour are left out', () => {
  const old = worker({ state: 'done', rawState: 'completed', finishedAt: NOW - 2 * 3600_000 })
  const recent = worker({ ref: 'r', state: 'done', rawState: 'completed', finishedAt: NOW - 50 * 60_000 })
  const v = buildView(snap([bot('bot-a', { items: [item({ stale: true }), item({ number: 2, stale: true, status: 'needs_you' }), item({ number: 3, workers: [old, recent] })] })]), NOW)
  assert.equal(rowsOf(v).filter((r) => r.kind === 'item').length, 2)
  assert.equal(rowsOf(v).filter((r) => r.kind === 'worker').length, 1)
})

test('a bot with nothing to draw or a paused one has no line; an unreadable one is drawn as failed', () => {
  const v = buildView(snap([bot('a'), bot('b', { paused: true, items: [item()] }), bot('c', { unreadable: true })]), NOW)
  assert.deepEqual(v.lines.map((l) => l.id), ['bot:c'])
  assert.equal(rowsOf(v)[0].kind === 'start' && (rowsOf(v)[0] as { failed: boolean }).failed, true)
})

test('an unhandled question or handoff is a dashed branch to the other bot, in its route colour, with the time since it was sent', () => {
  const h = (over: Partial<Handoff>): Handoff => ({ id: 'm', type: 'question', from: 'bot-a', to: 'bot-b', subject: '派工架構視圖', handled: false, createdAt: NOW - 6 * 60_000, ...over })
  const bots = [bot('bot-a', { items: [busy()] }), bot('bot-b', { items: [busy({ number: 2 })] })]
  const v = buildView(snap(bots, [h({}), h({ id: 'm2', handled: true }), h({ id: 'm3', type: 'status' })]), NOW)
  const star = v.lines.find((l) => l.id === 'bot:bot-a')
  const transfers = star?.rows.filter((r) => r.kind === 'handoff') ?? []
  assert.equal(transfers.length, 1)
  assert.deepEqual(transfers[0].kind === 'handoff' && [transfers[0].what, transfers[0].color, transfers[0].age], ['問', 'var(--l2)', '6m'])
  assert.equal(star?.shapes.some((s) => s.type === 'path' && s.dash === '3 3'), true)
  const stranger = buildView(snap([bot('bot-a', { items: [busy()] })], [h({ type: 'handoff', to: '外人' })]), NOW)
  const row = stranger.lines[0].rows.find((r) => r.kind === 'handoff')
  assert.deepEqual(row?.kind === 'handoff' && [row.what, row.color], ['交辦', 'var(--neutral-line)'])
})

test('a bot keeps its colour by its place in the full list, whoever is idle', () => {
  const v = buildView(snap([bot('b', { items: [busy()] })], [], {}, [], ['a', 'b']), NOW)
  const start = v.lines[0].shapes.find((s) => s.type === 'glyph' && s.glyph === 'terminus')
  assert.equal(start?.type === 'glyph' && start.color, 'var(--l2)')
})

test('a worker names its PR once; an item PR goes to its first worker only when that worker has none', () => {
  const own = worker({ pr: { url: 'https://github.com/o/r/pull/1', label: 'o/r#1', status: null } })
  const v = buildView(snap([bot('bot-a', { items: [item({ prs: [{ url: 'https://github.com/o/r/pull/9', label: 'o/r#9' }], workers: [worker(), worker({ ref: 'x', startedAt: 1 })] }), item({ number: 2, workers: [own] })] })]), NOW)
  const prs = rowsOf(v).flatMap((r) => (r.kind === 'worker' && r.pr ? [r.pr.label] : []))
  assert.deepEqual(prs, ['PR #9', 'PR #1'])
})

test('quota: a line per account, a column per window anywhere, the email stem only when an agent has two accounts', () => {
  const account = (agent: 'claude' | 'codex', email: string, windows: QuotaAccount['windows'], over: Partial<QuotaAccount> = {}): QuotaAccount => ({ agent, email, plan: null, current: true, windows, error: null, ...over })
  const accounts = [
    account('codex', 'c@x.io', [{ label: '5 小時', usedPercent: 0, resetsAt: null }, { label: '每週', usedPercent: 99, resetsAt: NOW + 2 * 24 * 3600_000 }]),
    account('claude', 'work@x.io', [{ label: '5 小時', usedPercent: 80, resetsAt: NOW + 3 * 3600_000 }, { label: '每月', usedPercent: 137, resetsAt: null }]),
    account('claude', 'second@x.io', [], { current: false, error: 'boom' })
  ]
  const v = buildView(snap([], [], { quota: { ...empty, data: { accounts, warnings: [] }, dataAt: NOW } }), NOW)
  assert.deepEqual(v.quota?.columns, ['5 小時', '每週', '每月'])
  assert.deepEqual(v.quota?.lines.map((l) => [l.agent, l.account, l.error]), [['claude', 'work', false], ['claude', 'second', true], ['codex', null, false]])
  const [work, , codex] = v.quota?.lines ?? []
  assert.deepEqual(work.cells.map((c) => c && [c.percent, c.tone, c.reset]), [[80, 'hot', '3h'], null, [137, 'bad', null]])
  assert.deepEqual(codex.cells.map((c) => c && c.tone), [null, 'hot', null])
})

test('a second account of an agent is labelled by what differs: the shared start of the stems is dropped', () => {
  const account = (email: string): QuotaAccount => ({ agent: 'codex', email, plan: null, current: true, windows: [{ label: '5 小時', usedPercent: 1, resetsAt: null }], error: null })
  const label = (emails: string[]) => buildView(snap([], [], { quota: { ...empty, data: { accounts: emails.map(account), warnings: [] }, dataAt: NOW } }), NOW).quota?.lines.map((l) => l.account)
  assert.deepEqual(label(['alice607@x.io', 'alice1236@x.io']), ['…607', '…1236'])
  assert.deepEqual(label(['a@x.io', 'b@x.io']), ['a', 'b'])
  assert.deepEqual(label(['same@x.io', 'same@y.io']), ['same@x.io', 'same@y.io'])
  assert.deepEqual(label(['one@x.io']), [null])
})

test('schedule: the next three with a failed one kept in, and a count of the rest', () => {
  const auto = (name: string, at: number, failed = false) => ({ id: name, name, schedule: '', enabled: true, nextRunAt: at, runs: failed ? [{ id: 'r', outcome: 'failed' as const, status: '', at: 1, error: null }] : [] })
  const list = [auto('a', NOW + 1), auto('b', NOW + 2), auto('c', NOW + 3), auto('d', NOW + 4, true), { ...auto('off', NOW), enabled: false }]
  const v = buildView(snap([], [], { automations: { ...empty, data: { automations: list }, dataAt: NOW }, quota: { ...empty, error: 'x' } }), NOW)
  assert.deepEqual(v.schedule.stops.map((s) => s.name), ['a', 'b', 'd'])
  assert.deepEqual(v.schedule.more, { count: 1, title: 'c' })
  assert.deepEqual(v.notices, ['額度讀取失敗'])
  assert.equal(scheduleTime(NOW + 24 * 3600_000, NOW).startsWith('明天'), true)
})

test('memory: a group per file in the colour of its bot, the shared memory grey and named by its folder', () => {
  const file = (over: Partial<MemoryFile>): MemoryFile => ({ bot: 'bot-a', file: 'MEMORY.md', open: { workspace: 'w', path: 'MEMORY.md' }, changedAt: NOW - 20 * 60_000, changes: [{ op: '+', text: 'a', guess: true }], ...over })
  const s = snap([bot('bot-a')], [], { memory: { ...empty, data: { files: [file({}), file({ bot: null, file: 'areas/server-1/services.md', open: null }), file({ bot: null, file: 'preferences.md' })] }, dataAt: NOW } })
  const v = buildView(s, NOW)
  assert.deepEqual(v.memory.map((g) => [g.source, g.file, g.color]), [['bot-a', 'MEMORY.md', 'var(--l1)'], ['areas/server-1/', null, null], ['preferences.md', null, null]])
  assert.deepEqual(v.memory[0].action, { type: 'file', workspace: 'w', path: 'MEMORY.md' })
  assert.equal(v.memory[1].action, null, 'a file no workspace holds only has a tooltip')
  assert.deepEqual(v.memory[0].entries[0], { op: '+', text: 'a', guess: true, age: '20m', title: '新增 · 在 MEMORY.md 開啟' })
})

test('the real fixtures draw, and the view crosses the bridge as JSON', async () => {
  const overview = createOverview(fakeEnv())
  await overview.refresh()
  const s = overview.snapshot()
  const v = buildView(s, NOW)
  assert.ok(v.lines.length > 0)
  assert.ok(v.updatedAt !== null)
  assert.deepEqual(JSON.parse(JSON.stringify(v)), v)
})
