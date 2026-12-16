// The panel's only actions: bring a worker's terminal, a bot's chat, a workspace or a file to the front. Nothing here changes
// Orca's data; every call is navigation.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Env } from './env'
import { parseHomeChat, unwrapEnvelope } from './parse'

export type NavTarget =
  | { type: 'worker'; terminal: string | null; workspace: string | null }
  /** `chat` opens that chat's tab; without it, the bot's home chat. */
  | { type: 'bot'; name: string; env: string | null; chat?: string }
  | { type: 'workspace'; workspace: string }
  | { type: 'file'; workspace: string; path: string }

const CLI_TIMEOUT = 30_000
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** The worker's terminal; the workspace when it has no terminal or the terminal is gone. Resolves to what opened. */
async function openWorker(host: OrcaWorkerApi['host'], t: { terminal: string | null; workspace: string | null }): Promise<string> {
  let failure = 'worker 沒有終端機也沒有 workspace'
  if (t.terminal) {
    try {
      if ((await host.call('terminal.focus', { terminalId: t.terminal })).focused) return 'terminal'
      failure = '終端機沒有切到前景'
    } catch (e) {
      failure = message(e)
    }
  }
  if (t.workspace) {
    try {
      await host.call('workspace.open', { workspaceId: t.workspace })
      return 'workspace'
    } catch (e) {
      failure = message(e)
    }
  }
  throw new Error(failure)
}

/** A bot's chat, its home one unless named. Orca's plugin host API has no call for it, so this runs the CLI that opens it. */
async function openBot(env: Env, t: { name: string; env: string | null; chat?: string }): Promise<string> {
  const reach = t.env ? ['--environment', t.env] : []
  const chat = t.chat ?? parseHomeChat(unwrapEnvelope((await env.run('orca', ['bot', 'chats', '--bot', t.name, ...reach, '--json'], CLI_TIMEOUT)).stdout))
  if (!chat) throw new Error(`${t.name} 沒有可開啟的聊天`)
  const opened = await env.run('orca', ['bot', 'chats', 'open', chat, '--bot', t.name, ...reach, '--focus', '--json'], CLI_TIMEOUT)
  if (opened.code !== 0) throw new Error(opened.stderr.trim().split(/\r?\n/)[0] || `開啟 ${t.name} 的聊天失敗`)
  return 'chat'
}

export async function openTarget(orca: OrcaWorkerApi, env: Env, target: NavTarget): Promise<string> {
  switch (target.type) {
    case 'worker':
      return openWorker(orca.host, target)
    case 'bot':
      return openBot(env, target)
    case 'workspace':
      await orca.host.call('workspace.open', { workspaceId: target.workspace })
      return 'workspace'
    case 'file':
      await orca.host.call('editor.open', { workspaceId: target.workspace, path: target.path })
      return 'file'
  }
}
