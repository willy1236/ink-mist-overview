import { readFileSync } from 'node:fs'
import type { Env, MarkdownFile, RunResult, Tool } from '../src/env'

export const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

export const SHARED_ROOT = 'C:/shared-memory'

export const NOW = 1_797_000_000_000 + 7 * 24 * 3600 * 1000

type Reply = RunResult | Error
export const ok = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: '', timedOut: false })
export const failed = (stderr: string, code = 1): RunResult => ({ code, stdout: '', stderr, timedOut: false })
export const timedOut = (): RunResult => ({ code: null, stdout: '', stderr: '', timedOut: true })

/** The commands the overview runs, answered from fixtures; `override` replaces answers by `tool args` prefix. */
export function fakeEnv(
  override: Record<string, Reply> = {},
  files: Record<string, MarkdownFile[]> = {}
): Env & { calls: string[]; clock: { now: number } } {
  const calls: string[] = []
  const clock = { now: NOW }
  const saved: { value: unknown } = { value: null }
  const answers: Record<string, Reply> = {
    'orca bot list': ok(fixture('bot-list.json')),
    'orca bot item list': ok(fixture('bot-item-list.json')),
    'orca bot work list': ok(fixture('bot-work-list.json')),
    'orca automations list': ok(fixture('automations-list.json')),
    'orca automations runs': ok(fixture('automations-runs.json')),
    'agent-quota --check claude': ok(fixture('quota-claude.json'), 2),
    'agent-quota --check codex': ok(fixture('quota-codex.json'), 1),
    'gh pr view': ok(fixture('gh-pr-view.json')),
    'orca worktree ps': ok(fixture('worktree-ps.json')),
    'orca orchestration worker-show': ok(fixture('worker-show.json')),
    'orca orchestration inbox': ok(fixture('orchestration-inbox.json')),
    'orca orchestration inbox --limit 200 --full': ok(fixture('orchestration-inbox-full.json')),
    'orca orchestration worker-list': ok(fixture('worker-list.json')),
    'orca bot chats': ok(JSON.stringify({ ok: true, result: { bot: 'x', chats: [] } })),
    'orca bot chats --bot bot-a': ok(fixture('bot-chats-bot-a.json')),
    'orca bot chats --bot bot-b': ok(fixture('bot-chats-bot-b.json')),
    'orca bot chats --bot bot-c': ok(fixture('bot-chats-bot-c.json')),
    ...override
  }
  return {
    calls,
    clock,
    now: () => clock.now,
    sharedMemoryRoot: async () => SHARED_ROOT,
    async loadSnapshots() {
      return saved.value
    },
    async saveSnapshots(snapshots: unknown) {
      saved.value = snapshots
    },
    async readMarkdown(root: string) {
      return files[root] ?? []
    },
    async run(tool: Tool, args: string[]) {
      const line = `${tool} ${args.filter((a) => a !== '--json').join(' ')}`
      calls.push(line)
      const key = Object.keys({ ...override, ...answers }).sort((a, b) => b.length - a.length).find((k) => line.startsWith(k))
      if (!key) return failed(`unexpected: ${line}`)
      const reply = (override[key] ?? answers[key]) as Reply
      if (reply instanceof Error) throw reply
      return reply
    }
  }
}
