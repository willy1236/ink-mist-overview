// The worker's whole data layer: ask for a snapshot, ask for a refresh, hear about changes.
// Which command or file each section comes from, how long it is cached and how it fails stay inside.
import type { Env } from './env'
import { LOADERS, type Context } from './loaders'
import { SECTIONS, type Section, type SectionData, type SectionState, type Snapshot } from './model'

const MINUTE = 60_000
/** How old a section may get before `tick` loads it again. */
const MAX_AGE: Record<Section, number> = {
  automations: 2 * MINUTE,
  quota: 5 * MINUTE,
  dispatch: 2 * MINUTE,
  memory: 2 * MINUTE
}
/** How long a value that may still change is kept (a PR that is open, a worker still running). */
const KEEP_TTL = 5 * MINUTE
/** Within this window sections that need the same CLI answer share one load of it. */
const MEMO_WINDOW = 10_000

export type Change = { [S in Section]: { section: S; state: SectionState<SectionData[S]> } }[Section]
export type Overview = {
  snapshot(): Snapshot
  /** Reloads the given sections (all by default) and resolves when each has settled. */
  refresh(sections?: readonly Section[]): Promise<void>
  /** Reloads every section older than its allowance. */
  tick(): Promise<void>
  onChange(listener: (change: Change) => void): () => void
}

const empty = <T>(): SectionState<T> => ({ data: null, error: null, dataAt: null, loading: false })

export function createOverview(env: Env): Overview {
  const state = Object.fromEntries(SECTIONS.map((s) => [s, empty()])) as { [S in Section]: SectionState<SectionData[S]> }
  const inFlight = new Map<Section, Promise<void>>()
  /** When each section last started a load, so a failing one is not retried on every tick. */
  const attempted = new Map<Section, number>()
  const listeners = new Set<(change: Change) => void>()
  const kept = new Map<string, { promise: Promise<unknown>; at: number; final: boolean }>()
  const memo = new Map<string, { at: number; promise: Promise<unknown> }>()

  const publish = <S extends Section>(section: S, next: SectionState<SectionData[S]>): void => {
    ;(state as Record<Section, unknown>)[section] = next
    for (const l of listeners) l({ section, state: next } as Change)
  }

  const ctx: Context = {
    env,
    memo<T>(key: string, load: () => Promise<T>): Promise<T> {
      const hit = memo.get(key)
      if (hit && env.now() - hit.at <= MEMO_WINDOW) return hit.promise as Promise<T>
      const entry = { at: env.now(), promise: load() }
      memo.set(key, entry)
      return entry.promise
    },
    cached<T>(key: string, load: () => Promise<T>, final: (value: T) => boolean, ttl = KEEP_TTL): Promise<T> {
      const hit = kept.get(key)
      if (hit && (hit.final || env.now() - hit.at < ttl)) return hit.promise as Promise<T>
      const entry = { promise: load(), at: env.now(), final: false }
      kept.set(key, entry)
      entry.promise.then(
        (value) => (entry.final = final(value)),
        () => kept.get(key) === entry && kept.delete(key)
      )
      return entry.promise
    }
  }

  function load<S extends Section>(section: S): Promise<void> {
    const running = inFlight.get(section)
    if (running) return running
    const job = (async () => {
      attempted.set(section, env.now())
      publish(section, { ...state[section], loading: true })
      try {
        const data = (await LOADERS[section](ctx)) as SectionData[S]
        publish(section, { data, error: null, dataAt: env.now(), loading: false })
      } catch (e) {
        // Keep the last good data on screen next to the error.
        publish(section, { ...state[section], error: e instanceof Error ? e.message : String(e), loading: false })
      } finally {
        inFlight.delete(section)
      }
    })()
    inFlight.set(section, job)
    return job
  }

  return {
    snapshot: () => ({ ...state }),
    async refresh(sections = SECTIONS) {
      memo.clear()
      await Promise.all(sections.map((s) => load(s)))
    },
    async tick() {
      const now = env.now()
      const due = SECTIONS.filter((s) => now - (attempted.get(s) ?? -Infinity) >= MAX_AGE[s])
      await Promise.all(due.map((s) => load(s)))
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
