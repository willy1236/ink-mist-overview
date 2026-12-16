import { assert, test } from 'orca/testing'
import { fixture, NOW } from '../test/support'
import {
  describeSchedule,
  parseAutomations,
  parseBots,
  parseChats,
  parseHandoffs,
  parseSentAt,
  parseWorkerList,
  roleOf,
  parseHomeChat,
  parseWorkerShow,
  parseWorktrees,
  parseItems,
  parsePrRef,
  parsePrStatus,
  parseQuota,
  parseRuns,
  parseWorkers,
  runOutcome,
  unwrapEnvelope
} from './parse'

test('bot list: agent, paused, host and chats', () => {
  const bots = parseBots(unwrapEnvelope(fixture('bot-list.json')))
  assert.equal(bots.length, 6)
  assert.deepEqual(bots[0], { id: bots[0].id, name: 'bot-a', agent: 'claude', paused: false, host: 'local', env: null, chats: 46 })
  assert.equal(bots[1].paused, true)
  // A bot living on a paired server names it and reports no chat count.
  assert.equal(bots[5].host, 'server-1')
  assert.equal(bots[5].env, 'server-1')
  assert.equal(bots[5].chats, null)
})

test('envelope: a failed answer surfaces its message, garbage says so', () => {
  assert.throws(() => unwrapEnvelope('{"ok":false,"error":{"code":"x","message":"No bot named X"}}'), /No bot named X/)
  assert.throws(() => unwrapEnvelope('not json'), /JSON/)
  assert.throws(() => unwrapEnvelope('[]'), /格式/)
})

test('items: open statuses only, stale after seven days without activity', () => {
  const result = unwrapEnvelope(fixture('bot-item-list.json'))
  const items = parseItems(result, 'bot-a', NOW)
  assert.deepEqual(items.map((i) => i.status).sort(), ['in_progress', 'planned', 'planned'])
  const fresh = items.filter((i) => !i.stale)
  assert.ok(items.some((i) => i.stale), 'an old item is stale')
  assert.ok(fresh.length < items.length)
  // Hyphenated status names (the CLI flag spelling) read the same, and a snooze keeps an item from going stale.
  const hyphen = { items: [{ number: 1, title: 't', status: 'needs-you', lastActivityAt: 0, snoozedUntil: NOW + 1 }] }
  const [row] = parseItems(hyphen, 'b', NOW)
  assert.equal(row.status, 'needs_you')
  assert.equal(row.stale, false)
  assert.equal(parseItems({ items: [{ number: 2, status: 'done' }] }, 'b', NOW).length, 0)
})

test('schedule words for the rules Orca writes, raw rule otherwise', () => {
  assert.equal(describeSchedule('FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0'), '每週一 09:00')
  assert.equal(describeSchedule('FREQ=DAILY;BYHOUR=18;BYMINUTE=30'), '每天 18:30')
  assert.equal(describeSchedule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR;BYHOUR=7'), '每 2 週一、五 07:00')
  assert.equal(describeSchedule('FREQ=YEARLY'), 'FREQ=YEARLY')
  assert.equal(describeSchedule(null), '手動')
})

test('automations: runs grouped by automation, newest seven, outcomes classified', () => {
  const list = unwrapEnvelope(fixture('automations-list.json'))
  const runs = parseRuns(unwrapEnvelope(fixture('automations-runs.json')))
  const [a] = parseAutomations(list, runs)
  assert.equal(a.schedule, '每週一 09:00')
  assert.equal(a.enabled, true)
  assert.equal(typeof a.nextRunAt, 'number')
  assert.equal(a.runs.length, 7)
  assert.deepEqual(a.runs.map((r) => r.outcome), ['ok', 'failed', 'skipped', 'active', 'ok', 'ok', 'ok'])
  assert.equal(a.runs[1].error, 'host unavailable')
  assert.equal(parseAutomations(list, parseRuns(unwrapEnvelope(fixture('automations-runs-empty.json'))))[0].runs.length, 0)
})

test('run outcomes', () => {
  assert.equal(runOutcome('completed'), 'ok')
  assert.equal(runOutcome('dispatch_failed'), 'failed')
  assert.equal(runOutcome('skipped_precheck'), 'skipped')
  assert.equal(runOutcome('pending'), 'active')
})

test('workers: rows carry state, workspace and no PR when the CLI names none', () => {
  const workers = parseWorkers(unwrapEnvelope(fixture('bot-work-list.json')), 'bot-a')
  assert.ok(workers.length > 0)
  assert.equal(workers[0].bot, 'bot-a')
  assert.equal(workers[0].state, 'completed')
  assert.equal(workers[0].prRef, null)
})

test('PR references: URL string, repo+number object, or nothing', () => {
  assert.deepEqual(parsePrRef('https://github.com/o/r/pull/7'), { url: 'https://github.com/o/r/pull/7', label: 'o/r#7' })
  assert.deepEqual(parsePrRef({ repo: 'o/r', number: 7 }), { url: 'https://github.com/o/r/pull/7', label: 'o/r#7' })
  assert.deepEqual(parsePrRef({ url: 'https://github.com/o/r/pull/9' }), { url: 'https://github.com/o/r/pull/9', label: 'o/r#9' })
  assert.deepEqual(parsePrRef('o/r#7'), { url: null, label: 'o/r#7' })
  assert.equal(parsePrRef(null), null)
})

test('gh pr view: state and rolled-up checks', () => {
  assert.deepEqual(parsePrStatus(fixture('gh-pr-view.json')).state, 'OPEN')
  const run = (c: object[]) => parsePrStatus(JSON.stringify({ state: 'OPEN', statusCheckRollup: c })).checks
  assert.equal(run([]), 'none')
  assert.equal(run([{ conclusion: 'SUCCESS', status: 'COMPLETED' }]), 'passing')
  assert.equal(run([{ conclusion: 'SUCCESS', status: 'COMPLETED' }, { conclusion: 'FAILURE', status: 'COMPLETED' }]), 'failing')
  assert.equal(run([{ conclusion: '', status: 'IN_PROGRESS' }]), 'pending')
  assert.equal(run([{ state: 'SUCCESS' }]), 'passing')
  assert.throws(() => parsePrStatus('{"state":"WEIRD"}'), /狀態/)
})

test('quota: claude accounts, a failed account keeps its error', () => {
  const accounts = parseQuota(fixture('quota-claude.json'), 'claude')
  assert.equal(accounts.length, 3)
  assert.equal(accounts[0].current, true)
  assert.deepEqual(accounts[0].windows.map((w) => [w.label, w.usedPercent]), [['5 小時', 45], ['每週', 35]])
  assert.equal(typeof accounts[0].windows[0].resetsAt, 'number')
  assert.match(accounts[2].error ?? '', /401/)
  assert.equal(accounts[2].windows.length, 0)
  assert.ok(accounts.every((a) => a.email.endsWith('@example.com')))
})

test('quota: codex monthly window for a free plan', () => {
  const accounts = parseQuota(fixture('quota-codex.json'), 'codex')
  assert.deepEqual(accounts[0].windows.map((w) => w.label), ['5 小時', '每週'])
  assert.deepEqual(accounts[1].windows.map((w) => w.label), ['每月'])
  assert.equal(accounts[1].windows[0].usedPercent, 100)
})

test('items keep the workers and PRs they link, and the question they wait on', () => {
  const [item] = parseItems(unwrapEnvelope(fixture('bot-item-list.json')), 'bot-a', NOW).filter((i) => i.workers.length > 0)
  assert.equal(item.workers[0].ref?.startsWith('ctx_'), true)
  assert.equal(item.workers[0].state, 'working')
  const linked = {
    items: [
      {
        number: 9,
        title: 't',
        status: 'needs_you',
        lastActivityAt: NOW,
        question: { question: 'which one?' },
        links: [
          { kind: 'dispatch', ref: 'ctx_a', title: 'w', state: 'completed', agent: 'codex', startedAt: 5, pr: 'https://github.com/o/r/pull/2' },
          { kind: 'dispatch', ref: 'ctx_b', latest: 'ctx_c', title: 'again', state: 'working' },
          { kind: 'pr', ref: 'https://github.com/o/r/pull/3' },
          { kind: 'url', ref: 'https://example.com' }
        ]
      }
    ]
  }
  const [row] = parseItems(linked, 'b', NOW)
  assert.equal(row.asking, 'which one?')
  assert.equal(row.workers[0].prRef?.label, 'o/r#2')
  assert.deepEqual(row.workers.map((w) => w.ref), ['ctx_a', 'ctx_c'], 'a re-dispatched link is known by its latest dispatch')
  assert.deepEqual(row.prs.map((p) => p.label), ['o/r#3'])
})

test('chats, worktrees and bot-to-bot mail', () => {
  assert.deepEqual([...parseChats(unwrapEnvelope(fixture('bot-chats-bot-a.json')))], [['chat-bot-a-1', 'chat 0'], ['chat-bot-a-2', 'chat 1']])
  const { worktrees, truncated } = parseWorktrees(unwrapEnvelope(fixture('worktree-ps.json')))
  assert.equal(truncated, false)
  // Keyed by the unique id, normalised: two workspaces may share a display name.
  const [first] = worktrees
  assert.deepEqual([first.id, first.rawId, first.repo, first.branch, first.name, first.bot, first.parent], ['repo-a::c:/work/a', 'repo-a::C:/work/a', 'project-panel', 'panel-work', 'panel-work', null, null])
  assert.deepEqual(first.agents.get('term_x'), { state: 'working', since: 1796999000000, agentType: 'claude' })
  const home = worktrees.find((w) => w.botHome)
  assert.deepEqual([home?.bot, home?.unread, home?.path], ['bot-a', true, 'C:/bots/bot'])
  assert.equal(worktrees.find((w) => w.name === 'review')?.parent, 'repo-a::c:/work/a')
  assert.equal(worktrees[3].id, 'repo-d::c:/work/d')
  assert.deepEqual(parseWorkerShow(unwrapEnvelope(fixture('worker-show.json'))), { workspaceId: 'repo-a::c:/work/a', terminal: 'term_x', waitingFor: null })
  // Orca omits the field when not waiting, says 'unknown' when unchecked, and gives the reason when waiting.
  assert.equal(parseWorkerShow(unwrapEnvelope(fixture('worker-show-unknown.json'))).waitingFor, null)
  assert.equal(parseWorkerShow(unwrapEnvelope(fixture('worker-show-waiting.json'))).waitingFor, 'permission prompt (via hook)')
  // gh only gets web URLs.
  assert.equal(parsePrRef({ url: '--web' }), null)
  const chats = new Map([['chat-bot-a-1', 'bot-a'], ['chat-bot-a-2', 'bot-a'], ['chat-bot-b-1', 'bot-b'], ['chat-server-1-1', 'bot-c']])
  const names = new Set(['bot-a', 'bot-b', 'bot-c'])
  const mail = parseHandoffs(unwrapEnvelope(fixture('orchestration-inbox.json')), chats, names)
  // Terminal and dispatch mail, mail to a bot's own chat and mail from an unknown chat are not between bots.
  assert.deepEqual(mail.map((m) => [m.id, m.type, m.from, m.to, m.handled, m.createdAt]), [
    ['m1', 'question', 'bot-a', 'bot-b', false, null],
    ['m2', 'handoff', 'bot-a', 'bot-b', true, null],
    ['m3', 'status', 'bot-b', 'bot-a', true, null],
    ['m4', 'handoff', 'bot-a', 'bot-c', false, null]
  ])
  // Only `inbox --full` says when a message was sent.
  const sentAt = parseSentAt(unwrapEnvelope(fixture('orchestration-inbox-full.json')))
  assert.equal(sentAt.get('m4'), Date.parse('2026-12-09T12:30:00Z'))
  assert.deepEqual(parseHandoffs(unwrapEnvelope(fixture('orchestration-inbox.json')), chats, names, sentAt).map((m) => m.createdAt), [Date.parse('2026-12-09T12:00:00Z'), null, null, Date.parse('2026-12-09T12:30:00Z')])
})

test('the chat to open is the open home chat, else the newest open one', () => {
  const chats = (list: unknown[]) => ({ chats: list })
  assert.equal(parseHomeChat(unwrapEnvelope(fixture('bot-chats-bot-a.json'))), 'chat-bot-a-1')
  assert.equal(parseHomeChat(chats([{ id: 'a', home: true, closed: true }, { id: 'b', lastActivityAt: 1 }, { id: 'c', lastActivityAt: 5 }])), 'c')
  assert.equal(parseHomeChat(chats([{ id: 'a', closed: true }])), null)
})

test('worker-list names each worker with its workspace and terminal; roles come off the title or stay unnamed', () => {
  const workers = parseWorkerList(unwrapEnvelope(fixture('worker-list.json')))
  assert.deepEqual(workers.map((w) => [w.ref, w.agent, w.live, w.workspace]), [
    ['ctx_ws_live', 'codex', true, 'repo-a::c:/work/a/child'],
    ['ctx_ws_abandoned', null, false, 'repo-a::c:/work/a/child'],
    ['ctx_ws_old', 'claude', false, 'repo-a::c:/work/a'],
    ['ctx_000000000001', 'claude', false, 'repo-b::c:/work/b']
  ])
  const roles: [string, string | null][] = [
    ['第 3 輪審查', '審查'], ['implement the panel', '實作'], ['bot-a總覽 plugin 改版', null], ['調查 CI', '調查'], ['驗收測試', '測試'],
    // A fix is not the thing it fixes.
    ['修正 v3 定稿審查意見', null], ['程式審查的修正', null], ['依 Opus 審查修正當沖報告', null], ['依 Opus 複審修正期貨部分', null],
    ['第三階段：依審查修正並產出執行方案', null], ['確認量化修正', null], ['fix the review notes', null],
    // Two roles in one title are ambiguous; a keyword inside a word is not a keyword.
    ['實作並審查', null], ['contest results', null], ['the latest build', null]
  ]
  assert.deepEqual(roles.map(([title]) => roleOf(title)), roles.map(([, role]) => role))
})
