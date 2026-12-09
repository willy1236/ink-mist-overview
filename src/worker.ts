// Read-only: it runs CLIs, never writes; the only actions it takes are the navigation in nav.ts.
import type { OrcaWorkerApi } from 'orca/worker'
import { createEnv, type Env } from './env'
import { openTarget } from './nav'
import { createOverview } from './overview'
import { summarize } from './status'
import { buildView } from './view'
import './protocol'

const TICK_MS = 15_000
/** Changes come in bursts (an agent finishing, its worker starting, a workspace opened); one reload covers what arrives within this. */
const STATUS_SETTLE_MS = 2_000
const STATUS_ITEM = 'summary'

let stop: (() => void) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  stop = activateWith(orca, createEnv(async () => {
    const root = await orca.settings.get('sharedMemoryRoot')
    return typeof root === 'string' ? root.trim() : ''
  }))
}

export function deactivate(): void {
  stop?.()
}

/** Separate from `activate` so a test can hand it a fake machine. */
export function activateWith(orca: OrcaWorkerApi, env: Env): () => void {
  const overview = createOverview(env)
  const view = () => buildView(overview.snapshot(), env.now())

  overview.onChange((change) => {
    // A listener that throws must not take the worker down with it.
    try {
      if (change.state.error) orca.log(`${change.section}: ${change.state.error}`)
      const now = view()
      orca.panels.post('view.changed', now)
      if (!change.state.loading) {
        const bar = summarize(now)
        orca.host
          .call('statusBar.update', { id: STATUS_ITEM, text: bar.text, tone: bar.tone, tooltip: bar.tooltip })
          .catch((e: Error) => orca.log(`statusBar.update: ${e.message}`))
      }
    } catch (e) {
      orca.log(`view.changed: ${e instanceof Error ? e.message : String(e)}`)
    }
  })

  orca.panels.handle('view.get', () => {
    void overview.tick()
    return view()
  })
  // The CLIs can take tens of seconds, so answer at once; each section reports through 'view.changed'.
  orca.panels.handle('view.refresh', () => {
    void overview.refresh()
    return view()
  })
  orca.panels.handle('nav.open', async (target) => ({ via: await openTarget(orca, env, target) }))
  orca.commands.register('refresh', async () => {
    await overview.refresh()
    return '已重新整理'
  })

  // A conversation or worker changing state shows within seconds, not at the next two-minute reload.
  let settle: ReturnType<typeof setTimeout> | null = null
  let reloading = false
  let again = false
  const reloadDispatch = async (): Promise<void> => {
    if (reloading) {
      again = true
      return
    }
    reloading = true
    try {
      do {
        again = false
        await overview.refresh(['dispatch'])
      } while (again)
    } finally {
      reloading = false
    }
  }
  const soon = (): void => {
    settle ??= setTimeout(() => {
      settle = null
      void reloadDispatch()
    }, STATUS_SETTLE_MS)
  }
  // Opening a workspace is how a reply gets read; Orca clears its unread mark but reports no agent change for it.
  const subs = [orca.events.on('agent.status.changed', soon), orca.events.on('workspace.changed', soon)]

  void overview.tick()
  const timer = setInterval(() => void overview.tick(), TICK_MS)
  timer.unref?.()
  return () => {
    clearInterval(timer)
    if (settle) clearTimeout(settle)
    for (const sub of subs) sub.dispose()
  }
}
