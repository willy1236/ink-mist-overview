export const SECTIONS = ['automations', 'quota', 'dispatch', 'memory'] as const
export type Section = (typeof SECTIONS)[number]

export type BotRow = {
  id: string
  name: string
  agent: string
  paused: boolean
  /** `local`, or the name of the paired server the bot lives on. */
  host: string
  /** The `--environment` that reaches the bot's server; null for a local bot. */
  env: string | null
  chats: number | null
}

export type ItemStatus = 'needs_you' | 'in_progress' | 'waiting' | 'planned'
/** A worker an item links to. */
export type LinkedWorker = {
  ref: string | null
  title: string
  /** Null when the CLI does not name it. */
  agent: string | null
  state: string
  startedAt: number | null
  /** When the dispatch settled; null while it runs. */
  settledAt: number | null
  prRef: PrRef | null
}
export type ItemRow = {
  bot: string
  number: number
  title: string
  status: ItemStatus
  stale: boolean
  lastActivityAt: number
  workers: LinkedWorker[]
  prs: PrRef[]
  /** The question the item waits on, when it holds one. */
  asking: string | null
}

export type RunOutcome = 'ok' | 'failed' | 'skipped' | 'active'
export type RunRow = { id: string; outcome: RunOutcome; status: string; at: number; error: string | null }
export type AutomationRow = {
  id: string
  name: string
  schedule: string
  enabled: boolean
  nextRunAt: number | null
  runs: RunRow[]
}
export type AutomationsData = { automations: AutomationRow[] }

export type ChecksState = 'passing' | 'failing' | 'pending' | 'none'
export type PrState = 'OPEN' | 'MERGED' | 'CLOSED'
export type PrRef = { url: string | null; label: string }
export type PrStatus = { state: PrState; checks: ChecksState }
export type QuotaWindow = { label: '5 小時' | '每週' | '每月'; usedPercent: number; resetsAt: number | null }
export type QuotaAccount = {
  agent: 'claude' | 'codex'
  email: string
  plan: string | null
  current: boolean
  windows: QuotaWindow[]
  error: string | null
}
export type QuotaData = { accounts: QuotaAccount[]; warnings: string[] }

/** One worker in the dispatch tree, whichever list it came from. */
/** What the panel draws a worker as: the CLI's own words are folded into these four. */
export type WorkerState = 'running' | 'stuck' | 'waiting' | 'done'
export type TreeWorker = {
  ref: string | null
  title: string
  agent: string | null
  state: WorkerState
  /** Why it waits on a person, as Orca words it; null when it does not. */
  waitingFor: string | null
  /** The state as the CLI reported it. */
  rawState: string
  startedAt: number | null
  /** When it finished, when the CLI says; a finished worker is measured from here, else from `startedAt`. */
  finishedAt: number | null
  workspace: string | null
  /** The workspace's name as Orca shows it; null when unknown. */
  place: string | null
  /** What the worker is for (實作, 審查…), read off its title; null when the title does not say. */
  role: string | null
  /** When it entered its current state; null when Orca does not say. */
  stateAt: number | null
  /** The terminal the dispatch runs in, as `worker-show` names it; null when it has none. */
  terminal: string | null
  repo: string | null
  branch: string | null
  pr: (PrRef & { status: PrStatus | null }) | null
}
export type TreeItem = {
  number: number
  title: string
  status: ItemStatus
  stale: boolean
  lastActivityAt: number
  asking: string | null
  prs: PrRef[]
  workers: TreeWorker[]
}
export type TreeBot = {
  name: string
  /** The workspace of the bot's home, which a click on an unread reply opens; null when it has none. */
  home: string | null
  /** When the bot's reply that nobody has read arrived; null when none waits. */
  unreadAt: number | null
  lastActivityAt: number
  agent: string
  host: string
  /** The `--environment` that reaches the bot's server; null for a local bot. */
  env: string | null
  paused: boolean
  /** The bot's items and workers could not be read; the tree has nothing under it. */
  unreadable: boolean
  items: TreeItem[]
  /** Workers no open item or open conversation holds, newest first. */
  loose: TreeWorker[]
  /** The bot's conversations Orca still lists, newest first, each with the workers it dispatched. */
  sessions: TreeTab[]
}
/** A bot's open conversation, the items whose workers it dispatched, and its workers that no item links to. */
export type TreeTab = TreeSession & { items: TreeItem[]; workers: TreeWorker[] }
/** A conversation the person opened directly; Orca words its state as `working`, `blocked`, `waiting` or `done`. */
export type TreeSession = { id: string; title: string; agent: string | null; state: 'running' | 'waiting' | 'done'; stateAt: number | null }
/**
 * A root without a bot: a conversation the person opened, with the workers it dispatched, or, for workers whose
 * conversation is closed or unknown, the workspace they ran from.
 */
export type TreeWorkspace = {
  /** The workspace, which a click opens. */
  id: string
  name: string
  repo: string
  /** Null for a line of a workspace. */
  session: TreeSession | null
  unreadAt: number | null
  lastActivityAt: number
  loose: TreeWorker[]
}
/** A workspace that waits on a reply but dispatched nothing: it is listed on the platform only. */
export type UnreadWorkspace = { id: string; name: string; repo: string; at: number }
/** A message from one bot to another, as the orchestration inbox lists it. */
export type Handoff = {
  id: string
  type: 'handoff' | 'question' | 'status' | 'escalation' | 'worker_done' | string
  from: string
  to: string
  subject: string
  handled: boolean
  /** When it was sent; null when the inbox does not say. */
  createdAt: number | null
}
/** bot -> item -> worker -> PR, with the messages between bots and what could not be read. */
export type DispatchData = {
  /** Every bot's name in `orca bot list` order: a bot's line colour follows its place here. */
  roster: string[]
  bots: TreeBot[]
  workspaces: TreeWorkspace[]
  unreadWorkspaces: UnreadWorkspace[]
  handoffs: Handoff[]
  warnings: string[]
}

/** A change to one memory entry (a line) since the baseline snapshot. */
export type MemoryChange = { op: '+' | '~' | '−'; text: string; guess: boolean }
export type MemoryFile = {
  /** A bot's name, or null for the shared memory. */
  bot: string | null
  /** The path the group shows, relative to the memory root. */
  file: string
  /** Where a click opens it: a workspace and the file's path inside it; null when no workspace holds the file. */
  open: { workspace: string; path: string } | null
  /** When the file last changed. */
  changedAt: number
  changes: MemoryChange[]
}
export type MemoryData = { files: MemoryFile[] }

/** Finished workers older than this are not drawn, and not looked up. */
export const DONE_SHOWN_MS = 3600 * 1000

export type SectionData = {
  automations: AutomationsData
  quota: QuotaData
  dispatch: DispatchData
  memory: MemoryData
}

/** What the panel draws for one section: the last good data, the last error, and whether a load is running. */
export type SectionState<T> = {
  data: T | null
  error: string | null
  /** When `data` was loaded; stays put while later loads fail. */
  dataAt: number | null
  loading: boolean
}
export type Snapshot = { [S in Section]: SectionState<SectionData[S]> }
