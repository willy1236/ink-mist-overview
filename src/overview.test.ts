import { assert, test } from 'orca/testing'
import { failed, fakeEnv, fixture, NOW, ok, SHARED_ROOT, timedOut } from '../test/support'
import { createOverview } from './overview'
import { buildView } from './view'

test('every section loads from its own source', async () => {
  const env = fakeEnv()
  const overview = createOverview(env)
  await overview.refresh()
  const s = overview.snapshot()
  for (const section of Object.values(s)) assert.equal(section.error, null)
  const itemCalls = env.calls.filter((c) => c.startsWith('orca bot item list'))
  assert.equal(itemCalls.length, 6)
  // The bot on the paired server is reached through its environment.
  assert.ok(itemCalls.some((c) => c.includes('bot-c') && c.endsWith('--environment server-1')))
  assert.equal(env.calls.filter((c) => c === 'orca bot list').length, 1, 'the bot list is read once per refresh')
  assert.equal(s.automations.data?.automations[0].runs.length, 7)
  assert.equal(s.quota.data?.accounts.length, 5)
  assert.ok(s.dispatch.data?.bots.some((b) => b.loose.length > 0))
})

test('one failing command breaks only its own section', async () => {
  const overview = createOverview(fakeEnv({ 'orca automations list': failed('boom', 3), 'orca bot work list': timedOut() }))
  await overview.refresh()
  const s = overview.snapshot()
  assert.match(s.automations.error ?? '', /boom/)
  assert.equal(s.automations.data, null)
  // Only bots that started work are asked for it; each one that timed out is unreadable, not the whole tree.
  assert.ok(s.dispatch.data?.warnings.some((w) => w.includes('逾時')))
  assert.ok(s.dispatch.data?.bots.some((b) => b.unreadable))
  assert.equal(s.quota.error, null)
})

test('the bot list failing shows in the dispatch section, not in quota', async () => {
  const overview = createOverview(fakeEnv({ 'orca bot list': failed('no runtime', 1) }))
  await overview.refresh()
  const s = overview.snapshot()
  assert.match(s.dispatch.error ?? '', /no runtime/)
  assert.equal(s.quota.error, null)
})

test('quota: exit 1 is over-threshold not failure; exit 2 with accounts keeps them; unreadable shows the error', async () => {
  const claude = fixture('quota-claude.json')
  const overview = createOverview(fakeEnv({ 'agent-quota --check codex': failed('cannot read', 2) }))
  await overview.refresh(['quota'])
  const q = overview.snapshot().quota
  assert.equal(q.error, null)
  assert.equal(q.data?.accounts.length, 3)
  assert.match(q.data?.warnings[0] ?? '', /cannot read/)
  const both = createOverview(fakeEnv({ 'agent-quota --check claude': failed('x', 2), 'agent-quota --check codex': failed('y', 2) }))
  await both.refresh(['quota'])
  assert.ok(both.snapshot().quota.error)
  assert.ok(claude.length > 0)
})

test('a failed reload keeps the last good data beside the error', async () => {
  const env = fakeEnv()
  const overview = createOverview(env)
  await overview.refresh(['automations'])
  env.run = async () => failed('later failure')
  await overview.refresh(['automations'])
  const a = overview.snapshot().automations
  assert.match(a.error ?? '', /later failure/)
  assert.equal(a.data?.automations.length, 1)
})

const prWork = (state: string, pr: unknown) =>
  ok(JSON.stringify({ ok: true, result: { items: [{ dispatchId: 'ctx_pr', title: 'w', agent: 'claude', state, workspace: 'x', startedAt: 5, pr }] } }))
const firstWorker = (o: ReturnType<typeof createOverview>) => o.snapshot().dispatch.data?.bots[0].loose[0]

test('PR status comes from gh once, merged PRs are never asked again', async () => {
  const merged = JSON.stringify({ state: 'MERGED', statusCheckRollup: [] })
  const env = fakeEnv({ 'orca bot work list': prWork('completed', 'https://github.com/o/r/pull/3'), 'gh pr view': ok(merged) })
  const overview = createOverview(env)
  await overview.refresh(['dispatch'])
  await overview.refresh(['dispatch'])
  const w = firstWorker(overview)
  assert.equal(w?.pr?.label, 'o/r#3')
  assert.deepEqual(w?.pr?.status, { state: 'MERGED', checks: 'none' })
  assert.equal(w?.state, 'done')
  // Every bot lists the same PR; they and the second refresh share one gh call.
  assert.equal(env.calls.filter((c) => c.startsWith('gh pr view')).length, 1)
})

test('an open PR is asked again after five minutes; a gh failure is a warning', async () => {
  const pr = { repo: 'o/r', number: 4 }
  const env = fakeEnv({ 'orca bot work list': prWork('working', pr), 'gh pr view': ok(fixture('gh-pr-view.json')) })
  const overview = createOverview(env)
  await overview.refresh(['dispatch'])
  env.clock.now += 4 * 60_000
  await overview.refresh(['dispatch'])
  assert.equal(env.calls.filter((c) => c.startsWith('gh pr view')).length, 1)
  env.clock.now += 2 * 60_000
  await overview.refresh(['dispatch'])
  assert.equal(env.calls.filter((c) => c.startsWith('gh pr view')).length, 2)

  const broken = createOverview(fakeEnv({ 'orca bot work list': prWork('working', pr), 'gh pr view': failed('not logged in', 4) }))
  await broken.refresh(['dispatch'])
  assert.equal(broken.snapshot().dispatch.error, null)
  assert.equal(firstWorker(broken)?.pr?.status, null)
  assert.ok(broken.snapshot().dispatch.data?.warnings.some((w) => w.includes('not logged in')))
})

test('worker states fold into running / stuck / waiting / done; an unknown one runs and warns', async () => {
  const states = ['working', 'blocked', 'failed', 'completed', 'stopped', 'mystery']
  const items = states.map((state, i) => ({ dispatchId: `ctx_${i}`, title: state, agent: 'claude', state, workspace: null, startedAt: i, pr: null }))
  const overview = createOverview(fakeEnv({ 'orca bot work list': ok(JSON.stringify({ ok: true, result: { items } })) }))
  await overview.refresh(['dispatch'])
  const bot = overview.snapshot().dispatch.data?.bots[0]
  const byTitle = Object.fromEntries((bot?.loose ?? []).map((w) => [w.title, w.state]))
  assert.deepEqual(byTitle, { working: 'running', blocked: 'waiting', failed: 'stuck', completed: 'done', stopped: 'done', mystery: 'running' })
  assert.deepEqual(overview.snapshot().dispatch.data?.warnings.filter((w) => w.includes('mystery')), ['worker 狀態未知：mystery'])
})

test('tick loads what is missing or older than its allowance, quota waits five minutes', async () => {
  const env = fakeEnv()
  const overview = createOverview(env)
  await overview.tick()
  const first = env.calls.length
  await overview.tick()
  assert.equal(env.calls.length, first, 'nothing is due right after a load')
  env.clock.now += 61_000
  await overview.tick()
  assert.ok(env.calls.some((c) => c === 'orca automations list') && env.calls.filter((c) => c.startsWith('agent-quota')).length === 2)
  const quotaCalls = env.calls.filter((c) => c.startsWith('agent-quota')).length
  assert.equal(quotaCalls, 2, 'quota is not reloaded after one minute')
  env.clock.now += 5 * 60_000
  await overview.tick()
  assert.equal(env.calls.filter((c) => c.startsWith('agent-quota')).length, 4)
})

test('dispatch tree: bot -> item -> worker -> PR, loose workers, mail between bots, workspace repo', async () => {
  const items = JSON.stringify({
    ok: true,
    result: {
      items: [
        {
          number: 7, title: 'ship it', status: 'in_progress', lastActivityAt: NOW, question: null,
          links: [{ kind: 'dispatch', ref: 'ctx_linked', title: 'impl', state: 'working', agent: 'claude', startedAt: 10 }]
        }
      ]
    }
  })
  const work = JSON.stringify({
    ok: true,
    result: {
      items: [
        { dispatchId: 'ctx_linked', title: 'impl', agent: 'claude', state: 'working', workspace: 'panel-work', startedAt: 10, pr: 'https://github.com/o/r/pull/5' },
        { dispatchId: 'ctx_loose', title: 'old', agent: 'codex', state: 'completed', workspace: 'quant-backtest', startedAt: NOW - 1000, pr: null }
      ]
    }
  })
  const shown = (workspace: string) => ok(JSON.stringify({ ok: true, result: { dispatchId: 'x', state: 'ready', workspace } }))
  const env = fakeEnv({
    'orca bot item list': ok(items),
    'orca bot work list': ok(work),
    'orca orchestration worker-show --dispatch ctx_linked': shown('repo-a::C:/work/a'),
    'orca orchestration worker-show --dispatch ctx_loose': shown('repo-b::C:/work/b')
  })
  const overview = createOverview(env)
  await overview.refresh(['dispatch'])
  const d = overview.snapshot().dispatch
  assert.equal(d.error, null)
  const star = d.data?.bots.find((b) => b.name === 'bot-a')
  assert.equal(star?.items.length, 1)
  const worker = star?.items[0].workers[0]
  assert.equal(worker?.title, 'impl')
  // The item's link names the worker; the work list adds its PR; worker-show names the workspace id and worktree ps its repo.
  assert.deepEqual([worker?.repo, worker?.branch], ['project-panel', 'panel-work'])
  assert.equal(worker?.pr?.label, 'o/r#5')
  assert.equal(worker?.pr?.status?.state, 'OPEN')
  assert.deepEqual(star?.loose.map((w) => w.ref), ['ctx_loose'])
  assert.equal(star?.loose[0].repo, 'quant-lab')
  assert.deepEqual(d.data?.bots.find((b) => b.name === 'bot-c')?.host, 'server-1')
  assert.deepEqual(d.data?.handoffs.map((h) => h.id), ['m1', 'm2', 'm3', 'm4'])
  assert.equal(env.calls.filter((c) => c.startsWith('orca worktree ps')).length, 2, 'one read per host')
  // Paused bots start no work, so nobody asks for their work or chats.
  assert.ok(!env.calls.some((c) => (c.startsWith('orca bot work list') || c.startsWith('orca bot chats')) && c.includes('--bot GPT')))
  assert.equal(env.calls.filter((c) => c.startsWith('orca bot item list --bot bot-a')).length, 1)
})

test('worker-show: a finished worker is looked up once, one past an hour is not looked up, waiting comes from waitingOnHuman', async () => {
  const day = 24 * 3600_000
  const work = JSON.stringify({
    ok: true,
    result: {
      items: [
        { dispatchId: 'ctx_done', title: 'done', agent: 'claude', state: 'completed', startedAt: NOW - 30 * 60_000 },
        { dispatchId: 'ctx_ancient', title: 'ancient', agent: 'claude', state: 'completed', startedAt: NOW - 3 * day },
        { dispatchId: 'ctx_wait', title: 'wait', agent: 'claude', state: 'working', startedAt: NOW - 1000 }
      ]
    }
  })
  const env = fakeEnv({
    'orca bot work list': ok(work),
    'orca orchestration worker-show --dispatch ctx_wait': ok(JSON.stringify({ ok: true, result: { workspace: 'repo-a::C:/work/a', waitingOnHuman: 'permission prompt (via hook)' } }))
  })
  const overview = createOverview(env)
  const shows = (ref: string) => env.calls.filter((c) => c.includes(`worker-show --dispatch ${ref}`)).length
  await overview.refresh(['dispatch'])
  const [doneFirst, waitFirst] = [shows('ctx_done'), shows('ctx_wait')]
  env.clock.now += 60_000
  await overview.refresh(['dispatch'])
  const bot = overview.snapshot().dispatch.data?.bots.find((b) => b.name === 'bot-a')
  assert.equal(bot?.loose.find((w) => w.ref === 'ctx_wait')?.state, 'waiting')
  assert.equal(bot?.loose.find((w) => w.ref === 'ctx_wait')?.waitingFor, 'permission prompt (via hook)')
  assert.ok(doneFirst > 0)
  assert.equal(shows('ctx_done'), doneFirst, 'a finished worker never changes, so it is not asked again')
  assert.equal(shows('ctx_ancient'), 0)
  assert.equal(shows('ctx_wait'), waitFirst * 2, 'a running worker is asked again')
})

test('automations: one runs request per automation, so a frequent one cannot push out a weekly one', async () => {
  const env = fakeEnv()
  const overview = createOverview(env)
  await overview.refresh(['automations'])
  const calls = env.calls.filter((c) => c.startsWith('orca automations runs'))
  assert.equal(calls.length, 1)
  assert.match(calls[0], /--id .+ --limit 7$/)
})

test('limits are reported: items past five pages, an inbox that came back full', async () => {
  const page = (n: number) => JSON.stringify({ ok: true, result: { items: [{ number: n, title: 't', status: 'planned', lastActivityAt: 1 }], nextCursor: `c${n}` } })
  const env = fakeEnv()
  const real = env.run
  let n = 0
  env.run = async (tool, args, ms) => (args.includes('item') && args.includes('bot-a') ? ok(page(++n)) : real(tool, args, ms))
  const overview = createOverview(env)
  await overview.refresh(['dispatch'])
  // Truncation keeps what was read and adds a notice.
  const star = overview.snapshot().dispatch.data?.bots.find((b) => b.name === 'bot-a')
  assert.equal(star?.items.filter((i) => i.title === 't').length, 5)
  assert.ok(overview.snapshot().dispatch.data?.warnings.some((w) => w.includes('5 頁')))

  const messages = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, type: 'status', from: 'term_x', to: 'run:r', subject: 's', handled: true }))
  const full = createOverview(fakeEnv({ 'orca orchestration inbox': ok(JSON.stringify({ ok: true, result: { messages } })) }))
  await full.refresh(['dispatch'])
  // Nothing in it is a handoff, so the list is empty and the cut matters.
  assert.ok(full.snapshot().dispatch.data?.warnings.some((w) => w.includes('inbox')))
})

test('dispatch tree: unreadable mail or worktrees become warnings, the tree still shows', async () => {
  const overview = createOverview(fakeEnv({ 'orca orchestration inbox': failed('no inbox', 1), 'orca worktree ps': failed('no ps', 1) }))
  await overview.refresh(['dispatch'])
  const d = overview.snapshot().dispatch
  assert.equal(d.error, null)
  assert.ok((d.data?.bots.length ?? 0) > 0)
  assert.deepEqual(d.data?.handoffs, [])
  assert.ok(d.data?.warnings.some((w) => w.includes('inbox')) && d.data.warnings.some((w) => w.includes('worktree ps')))
})

test('listeners hear a load start and finish for each section', async () => {
  const overview = createOverview(fakeEnv())
  const heard: string[] = []
  const off = overview.onChange((c) => heard.push(`${c.section}:${c.state.loading ? 'start' : 'end'}`))
  await overview.refresh(['quota'])
  assert.deepEqual(heard, ['quota:start', 'quota:end'])
  off()
  await overview.refresh(['quota'])
  assert.equal(heard.length, 2)
})

test('memory: the first load only takes the snapshot; a day later what changed is listed', async () => {
  const bots = '{"ok":true,"result":{"bots":[{"id":"1","name":"bot-a","agent":"claude","paused":false,"chats":{"count":1,"home":true}}]}}'
  const files: Record<string, { path: string; text: string; mtime: number }[]> = {
    'C:/bots/bot': [{ path: 'MEMORY.md', text: '- [stated] a\n', mtime: NOW }, { path: 'memory/journal/d.md', text: '- j\n', mtime: NOW }],
    [SHARED_ROOT]: [{ path: 'preferences.md', text: '- [stated] p\n', mtime: NOW - 3600_000 }, { path: 'areas/old.md', text: '- o\n', mtime: NOW - 3 * 24 * 3600_000 }]
  }
  const env = fakeEnv({ 'orca bot list': ok(bots) }, files)
  const overview = createOverview(env)
  await overview.refresh(['memory'])
  assert.deepEqual(overview.snapshot().memory.data?.files, [], 'nothing to compare with yet')
  env.clock.now += 25 * 3600_000
  files['C:/bots/bot'] = [{ path: 'MEMORY.md', text: '- [stated] a\n- [inferred] new\n', mtime: env.clock.now - 60_000 }]
  files[SHARED_ROOT] = [
    { path: 'preferences.md', text: '- [stated] p2\n', mtime: env.clock.now - 3600_000 },
    { path: 'areas/old.md', text: '- o\n- changed long ago\n', mtime: env.clock.now - 3 * 24 * 3600_000 }
  ]
  await overview.refresh(['memory'])
  const listed = overview.snapshot().memory.data?.files ?? []
  // Newest first. A file deleted since the snapshot has no time of its own, so it counts as changed now; a file untouched for days is not listed.
  assert.deepEqual(listed.map((f) => [f.bot, f.file, f.changes.map((c) => c.op)]), [
    ['bot-a', 'memory/journal/d.md', ['−']],
    ['bot-a', 'MEMORY.md', ['+']],
    [null, 'preferences.md', ['~']]
  ])
  assert.equal(listed[1].changes[0].guess, true)
  // `editor.open` takes a path inside the workspace; no workspace holds the shared memory here, so its file only has a tooltip.
  assert.deepEqual(listed[1].open, { workspace: 'folder:home-bot-a', path: 'MEMORY.md' })
  assert.equal(listed[2].open, null)
})

test('memory: without a shared memory folder in the settings only the bots\' own memory is read', async () => {
  const bots = '{"ok":true,"result":{"bots":[{"id":"1","name":"bot-a","agent":"claude","paused":false,"chats":{"count":1,"home":true}}]}}'
  const files: Record<string, { path: string; text: string; mtime: number }[]> = {
    'C:/bots/bot': [{ path: 'MEMORY.md', text: '- [stated] a\n', mtime: NOW }],
    [SHARED_ROOT]: [{ path: 'preferences.md', text: '- [stated] p\n', mtime: NOW }]
  }
  const env = fakeEnv({ 'orca bot list': ok(bots) }, files)
  env.sharedMemoryRoot = async () => ''
  const overview = createOverview(env)
  await overview.refresh(['memory'])
  env.clock.now += 25 * 3600_000
  files['C:/bots/bot'] = [{ path: 'MEMORY.md', text: '- [stated] a2\n', mtime: env.clock.now }]
  files[SHARED_ROOT] = [{ path: 'preferences.md', text: '- [stated] p2\n', mtime: env.clock.now }]
  await overview.refresh(['memory'])
  assert.deepEqual(overview.snapshot().memory.data?.files.map((f) => f.file), ['MEMORY.md'])
})

test('workspaces: a worker no bot started belongs to the workspace it runs in or that workspace\'s parent; unread replies are read off the homes and workspaces', async () => {
  const overview = createOverview(fakeEnv())
  await overview.refresh(['dispatch'])
  const d = overview.snapshot().dispatch.data
  // ctx_ws_live runs in the child `review`, so its coordinator is the parent; ctx_ws_old has no time and no live terminal, and ctx_000000000001 is a bot's own.
  assert.deepEqual(d?.workspaces.map((w) => [w.name, w.loose.map((l) => [l.ref, l.agent, l.state])]), [['panel-work', [['ctx_ws_live', 'codex', 'running'], ['ctx_ws_abandoned', 'codex', 'done']]]])
  assert.deepEqual(d?.unreadWorkspaces.map((w) => w.name), ['quant-backtest'])
  const star = d?.bots.find((b) => b.name === 'bot-a')
  assert.deepEqual([star?.home, star?.unreadAt], ['folder:home-bot-a', 1796990000000])
  assert.deepEqual(d?.roster.slice(0, 2), ['bot-a', 'GPT'])
})

test('an abandoned worker of a workspace is over, not failed, and does not count as an abnormality', async () => {
  const env = fakeEnv()
  const overview = createOverview(env)
  await overview.refresh(['dispatch'])
  const line = overview.snapshot().dispatch.data?.workspaces[0]
  const abandoned = line?.loose.find((w) => w.ref === 'ctx_ws_abandoned')
  assert.deepEqual([abandoned?.state, abandoned?.rawState], ['done', 'abandoned'])
  // Its terminal's record is older than the hour a finished worker stays drawn, so the view leaves it out.
  const v = buildView(overview.snapshot(), env.now())
  assert.equal(v.counts.bad, 0)
})

test('a dispatch that names no agent takes it from its terminal\'s record', async () => {
  const work = JSON.stringify({ ok: true, result: { items: [{ dispatchId: 'ctx_noagent', title: 'x', state: 'working', startedAt: NOW - 1000 }] } })
  const overview = createOverview(fakeEnv({ 'orca bot work list': ok(work) }))
  await overview.refresh(['dispatch'])
  const star = overview.snapshot().dispatch.data?.bots.find((b) => b.name === 'bot-a')
  assert.equal(star?.loose[0].agent, 'claude')
})

test('a conversation the person opened is a root; the workers it dispatched hang under it, a worker\'s own conversation is not a root', async () => {
  const agent = (over: Record<string, unknown>) => ({ state: 'done', stateStartedAt: NOW - 60_000, agentType: 'claude', parentPaneKey: null, activity: { listed: true }, ...over })
  const ps = JSON.stringify({ ok: true, result: { worktrees: [
    { displayName: 'main', repo: 'app', path: 'C:/work/app', worktreeId: 'repo-x::C:/work/app', unread: true, lastActivityAt: NOW - 1000, bot: null, botHome: false, agents: [
      agent({ address: 'orca_session_id:s-run', orcaSessionId: 's-run', state: 'working', conversationName: '修 bug' }),
      agent({ address: 'orca_session_id:s-old', orcaSessionId: 's-old', stateStartedAt: NOW - 3600_000, conversationName: '舊對話' }),
      agent({ address: 'orca_session_id:s-closed', orcaSessionId: 's-closed', conversationName: '關掉的', activity: { listed: false } })
    ] },
    { displayName: 'bot-a', repo: '', path: 'C:/bots/a', worktreeId: 'folder:home-bot-a', lastActivityAt: 0, bot: 'bot-a', botHome: true, agents: [
      agent({ address: 'orca_session_id:b1', orcaSessionId: 'b1', conversationName: 'bot-a', prompt: '幫我查天氣' }),
      agent({ address: 'orca_session_id:b2', orcaSessionId: 'b2', stateStartedAt: NOW - 120_000, conversationName: 'bot-a', prompt: '——— From: orca_session_id:x ———\nhi', activity: { listed: true, title: '轉來的事' } }),
      agent({ address: 'orca_session_id:b3', orcaSessionId: 'b3', stateStartedAt: NOW - 240_000, conversationName: 'bot-a', prompt: '改' })
    ] },
    { displayName: 'child', repo: 'app', path: 'C:/work/app/child', worktreeId: 'repo-x::C:/work/app/child', parentWorktreeId: 'repo-x::C:/work/app', lastActivityAt: 0, bot: null, botHome: false, agents: [
      agent({ address: 'term_w', orcaSessionId: 's-worker', state: 'working', conversationName: 'worker 的對話' })
    ] }
  ] } })
  const workers = JSON.stringify({ ok: true, result: { workers: [
    { dispatchId: 'ctx_w', taskId: 'task_w', state: 'ready', liveness: 'live', agent: 'codex', terminal: 'term_w', workspace: 'repo-x::C:/work/app/child' }
  ] } })
  const creator = JSON.stringify({ ok: true, result: { dispatch: { id: 'ctx_w', creator_orca_session_id: 's-old' } } })
  const chats = JSON.stringify({ ok: true, result: { bot: 'bot-a', chats: [{ id: 'b1', title: null }, { id: 'b3', title: '規劃無人值守模式' }] } })
  const overview = createOverview(fakeEnv({
    'orca bot chats --bot bot-a': ok(chats),
    'orca worktree ps': ok(ps), 'orca orchestration worker-list': ok(workers), 'orca orchestration dispatch-show --task task_w': ok(creator),
    'orca orchestration worker-show': ok(JSON.stringify({ ok: true, result: { workspace: 'repo-x::C:/work/app/child', terminal: 'term_w' } }))
  }))
  await overview.refresh(['dispatch'])
  const d = overview.snapshot().dispatch.data
  assert.deepEqual(d?.workspaces.map((w) => [w.session?.title, w.session?.state, w.unreadAt !== null, w.loose.map((l) => l.ref)]), [
    ['修 bug', 'running', true, []],
    ['舊對話', 'done', false, ['ctx_w']]
  ])
  assert.deepEqual(d?.unreadWorkspaces, [], 'the unread reply is on the newest conversation')
  // A bot's conversation goes by its chat's title; worktree ps names it after the bot, so without a chat title
  // it goes by its prompt, or Orca's title for a relayed one.
  assert.deepEqual(d?.bots.find((b) => b.name === 'bot-a')?.sessions.map((s) => s.title), ['幫我查天氣', '轉來的事', '規劃無人值守模式'])
})
