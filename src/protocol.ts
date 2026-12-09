// The panel <-> worker contract, declared once: panel/index.html and src/worker.ts both read it.
import type { NavTarget } from './nav'
import type { ViewModel } from './view'

declare module 'orca' {
  interface PluginRequests {
    /** What to draw now; never waits for a load. */
    'view.get': { output: ViewModel }
    /** Starts reloading every section and answers at once with what is drawn now; the result arrives as `view.changed`. */
    'view.refresh': { output: ViewModel }
    /** Brings a worker's terminal or a bot's chat to the front. Rejects with the reason when it cannot. */
    'nav.open': { input: NavTarget; output: { via: string } }
  }
  interface PluginPanelEvents {
    /** Something changed on screen: a section loaded or failed. */
    'view.changed': ViewModel
  }
}
