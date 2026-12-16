import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { fakeEnv, ok } from '../test/support'
import { activateWith } from './worker'

test('serves the view, refreshes on request and on the command, and updates the status bar', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, fakeEnv()) }, { host })
  const first = await worker.request('view.refresh')
  assert.ok(Array.isArray(first.lines))
  // The refresh answers at once; wait for the loads to land.
  for (let i = 0; i < 50 && worker.posts.length < 6; i++) await new Promise((r) => setTimeout(r, 10))
  const view = await worker.request('view.get')
  assert.ok(view.lines.length > 0)
  assert.ok(worker.posts.some((p) => p.event === 'view.changed'))
  assert.ok(host.callsOf('statusBar.update').length > 0)
  assert.equal(await worker.command('refresh'), '已重新整理')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a worker opens its terminal, falls back to its workspace, and says why when neither opens', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'terminal.focus': { focused: true }, 'workspace.open': { opened: true } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, fakeEnv()) }, { host })
  assert.deepEqual(await worker.request('nav.open', { type: 'worker', terminal: 'term_1', workspace: 'ws' }), { via: 'terminal' })
  assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'term_1' }])
  assert.deepEqual(await worker.request('nav.open', { type: 'worker', terminal: null, workspace: 'ws' }), { via: 'workspace' })
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'ws' }])
  await assert.rejects(worker.request('nav.open', { type: 'worker', terminal: null, workspace: null }), /沒有/)
  await worker.deactivate()
})

test('a terminal that is gone falls back to the workspace', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'terminal.focus': hostError('action_failed', 'no such terminal'), 'workspace.open': { opened: true } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, fakeEnv()) }, { host })
  assert.deepEqual(await worker.request('nav.open', { type: 'worker', terminal: 't', workspace: 'ws' }), { via: 'workspace' })
  await worker.deactivate()
})

test('a bot opens its home chat through the CLI, on the server the bot lives on', async () => {
  const env = fakeEnv({ 'orca bot chats open': ok('{"ok":true}') })
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, env) }, { host })
  assert.deepEqual(await worker.request('nav.open', { type: 'bot', name: 'bot-a', env: 'server-1' }), { via: 'chat' })
  const open = env.calls.find((c) => c.startsWith('orca bot chats open'))
  assert.equal(open, 'orca bot chats open chat-bot-a-1 --bot bot-a --environment server-1 --focus')
  await worker.deactivate()
})

test('a tab opens its own chat without looking up the home one', async () => {
  const env = fakeEnv({ 'orca bot chats open': ok('{"ok":true}') })
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, env) }, { host })
  assert.deepEqual(await worker.request('nav.open', { type: 'bot', name: 'bot-a', env: null, chat: 'chat-x' }), { via: 'chat' })
  assert.equal(env.calls.find((c) => c.startsWith('orca bot chats open')), 'orca bot chats open chat-x --bot bot-a --focus')
  await worker.deactivate()
})

test('a workspace and a file open through the host', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'workspace.open': { opened: true }, 'editor.open': { opened: true } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, fakeEnv()) }, { host })
  assert.deepEqual(await worker.request('nav.open', { type: 'workspace', workspace: 'ws' }), { via: 'workspace' })
  assert.deepEqual(await worker.request('nav.open', { type: 'file', workspace: 'ws', path: 'MEMORY.md' }), { via: 'file' })
  assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'ws', path: 'MEMORY.md' }])
  await worker.deactivate()
})

test('an agent changing state reloads the dispatch map within seconds, once per burst', async () => {
  const env = fakeEnv()
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, env) }, { host })
  const reads = () => env.calls.filter((c) => c.startsWith('orca worktree ps')).length
  for (let i = 0; i < 100 && worker.posts.filter((p) => p.event === 'view.changed').length < 8; i++) await new Promise((r) => setTimeout(r, 10))
  await new Promise((r) => setTimeout(r, 50))
  const before = reads()
  const change = { workspaceId: 'ws', paneKey: 'p', state: 'done' as const, receivedAt: Date.now() }
  await worker.emit('agent.status.changed', change)
  await worker.emit('agent.status.changed', { ...change, state: 'working' })
  assert.equal(reads(), before, 'nothing reloads before the burst settles')
  await new Promise((r) => setTimeout(r, 2_300))
  assert.ok(reads() > before, 'the burst reloads the map')
  const after = reads()
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(reads(), after, 'one reload for the burst')
  // Opening a workspace reads its reply, which no agent change reports.
  await worker.emit('workspace.changed', { context: { workspaceId: 'ws', branch: 'main', displayName: 'main', terminals: [] } })
  await new Promise((r) => setTimeout(r, 2_300))
  assert.ok(reads() > after, 'switching workspace reloads the map')
  await worker.deactivate()
})
