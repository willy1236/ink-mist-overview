// Pure parsers: CLI JSON / file text in, typed rows out. No I/O, so each runs against a fixture.
import type {
  AutomationRow,
  Handoff,
  BotRow,
  ChecksState,
  ItemRow,
  ItemStatus,
  LinkedWorker,
  PrRef,
  PrStatus,
  QuotaAccount,
  QuotaWindow,
  RunOutcome,
  RunRow,
  WorkerState
} from './model'

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : [])

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('輸出不是有效的 JSON')
  }
}

/** `orca … --json` wraps every answer as `{ ok, result | error }`. */
export function unwrapEnvelope(text: string): Json {
  const body = parseJson(text)
  if (!isObject(body)) throw new Error('輸出格式不符')
  if (body.ok === false) {
    const error = isObject(body.error) ? str(body.error.message) : null
    throw new Error(error ?? '指令回報失敗')
  }
  if (!isObject(body.result)) throw new Error('輸出缺少 result')
  return body.result
}

export function nextCursor(result: Json): string | null {
  return str(result.nextCursor) ?? str(result.cursor)
}

export function parseBots(result: Json): BotRow[] {
  return list(result.bots).map((b) => ({
    id: str(b.id) ?? '',
    name: str(b.name) ?? '(未命名)',
    agent: str(b.agent) ?? '?',
    paused: b.paused === true,
    host: isObject(b.server) ? (str(b.server.name) ?? 'remote') : 'local',
    env: isObject(b.server) ? (str(b.server.on) ?? str(b.server.name)) : null,
    chats: isObject(b.chats) ? num(b.chats.count) : null
  }))
}

const OPEN_STATUSES: readonly ItemStatus[] = ['needs_you', 'in_progress', 'waiting', 'planned']
export const STALE_AFTER_MS = 7 * 24 * 3600 * 1000

function parseLinks(links: unknown): { workers: LinkedWorker[]; prs: PrRef[] } {
  const workers: LinkedWorker[] = []
  const prs: PrRef[] = []
  for (const l of list(links)) {
    if (l.kind === 'dispatch') {
      workers.push({
        // A re-dispatched link keeps its first ref; the work list and worker-show know it by the latest.
        ref: str(l.latest) ?? str(l.ref),
        title: str(l.title) ?? str(l.ref) ?? '(worker)',
        agent: str(l.agent),
        state: str(l.state) ?? 'unknown',
        startedAt: num(l.startedAt),
        settledAt: num(l.settledAt),
        prRef: parsePrRef(l.pr)
      })
    } else if (l.kind === 'pr') {
      const ref = parsePrRef(str(l.url) ?? str(l.ref) ?? l.pr)
      if (ref) prs.push(ref)
    }
  }
  return { workers, prs }
}

/** The question an item waits on: plain text, or the `question` / `text` of an object. */
function parseAsking(q: unknown): string | null {
  if (typeof q === 'string') return str(q)
  if (isObject(q)) return str(q.question) ?? str(q.text) ?? str(q.title) ?? '(有提問)'
  return null
}

export function parseItems(result: Json, bot: string, now: number): ItemRow[] {
  const rows: ItemRow[] = []
  for (const i of list(result.items)) {
    const status = (str(i.status) ?? '').replace(/-/g, '_') as ItemStatus
    if (!OPEN_STATUSES.includes(status)) continue
    const lastActivityAt = num(i.lastActivityAt) ?? num(i.updatedAt) ?? 0
    const snoozedUntil = num(i.snoozedUntil)
    rows.push({
      bot,
      number: num(i.number) ?? 0,
      title: str(i.title) ?? '(無標題)',
      status,
      stale: now - lastActivityAt > STALE_AFTER_MS && !(snoozedUntil !== null && snoozedUntil > now),
      lastActivityAt,
      ...parseLinks(i.links),
      asking: parseAsking(i.question)
    })
  }
  return rows
}

const WEEKDAYS: Record<string, string> = { MO: '一', TU: '二', WE: '三', TH: '四', FR: '五', SA: '六', SU: '日' }

/** Common recurrence rules in words; anything else stays as the raw rule. */
export function describeSchedule(rrule: string | null): string {
  if (!rrule) return '手動'
  const parts = Object.fromEntries(rrule.split(';').map((p) => p.split('=') as [string, string]))
  const hour = parts.BYHOUR !== undefined ? Number(parts.BYHOUR) : null
  const minute = parts.BYMINUTE !== undefined ? Number(parts.BYMINUTE) : 0
  const at = hour === null ? '' : ` ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
  const every = Number(parts.INTERVAL ?? 1)
  switch (parts.FREQ) {
    case 'DAILY':
      return `${every > 1 ? `每 ${every} 天` : '每天'}${at}`
    case 'WEEKLY': {
      const days = (parts.BYDAY ?? '').split(',').map((d) => WEEKDAYS[d]).filter(Boolean)
      return `${every > 1 ? `每 ${every} 週` : '每週'}${days.length ? days.join('、') : ''}${at}`
    }
    case 'MONTHLY':
      return `${every > 1 ? `每 ${every} 個月` : '每月'}${parts.BYMONTHDAY ? ` ${parts.BYMONTHDAY} 日` : ''}${at}`
    case 'HOURLY':
      return every > 1 ? `每 ${every} 小時` : '每小時'
    default:
      return rrule
  }
}

export function runOutcome(status: string): RunOutcome {
  if (status === 'completed') return 'ok'
  if (status === 'dispatch_failed') return 'failed'
  if (status.startsWith('skipped_')) return 'skipped'
  return 'active'
}

export function parseRuns(result: Json): Map<string, RunRow[]> {
  const byAutomation = new Map<string, RunRow[]>()
  for (const r of list(result.runs)) {
    const automationId = str(r.automationId)
    if (!automationId) continue
    const status = str(r.status) ?? 'unknown'
    const row: RunRow = {
      id: str(r.id) ?? '',
      outcome: runOutcome(status),
      status,
      at: num(r.startedAt) ?? num(r.scheduledFor) ?? num(r.createdAt) ?? 0,
      error: str(r.error)
    }
    byAutomation.set(automationId, [...(byAutomation.get(automationId) ?? []), row])
  }
  return byAutomation
}

export const RUNS_PER_AUTOMATION = 7

export function parseAutomations(result: Json, runs: Map<string, RunRow[]>): AutomationRow[] {
  return list(result.automations).map((a) => {
    const id = str(a.id) ?? ''
    return {
      id,
      name: str(a.name) ?? '(未命名)',
      schedule: describeSchedule(str(a.rrule)),
      enabled: a.enabled !== false,
      nextRunAt: num(a.nextRunAt),
      runs: (runs.get(id) ?? []).sort((x, y) => y.at - x.at).slice(0, RUNS_PER_AUTOMATION)
    }
  })
}

/** A PR reference as the CLI reports it: a URL string, or an object carrying a url / repo and number. */
export function parsePrRef(pr: unknown): PrRef | null {
  if (typeof pr === 'string' && pr !== '') return { url: /^https?:/.test(pr) ? pr : null, label: prLabel(pr) }
  if (!isObject(pr)) return null
  // Only web URLs go on to gh; anything else could be read there as an option.
  const raw = str(pr.url) ?? str(pr.href)
  const url = raw && /^https?:\/\//.test(raw) ? raw : null
  const repo = str(pr.repo)
  const number = num(pr.number)
  if (url) return { url, label: prLabel(url) }
  if (repo && number !== null) return { url: `https://github.com/${repo}/pull/${number}`, label: `${repo}#${number}` }
  return null
}

function prLabel(ref: string): string {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(ref)
  return m ? `${m[1]}#${m[2]}` : ref
}

export type ParsedWorker = {
  bot: string
  title: string
  agent: string | null
  state: string
  workspace: string | null
  startedAt: number | null
  prRef: PrRef | null
  ref: string | null
  /** The title of the bot's chat that dispatched it; null when Orca does not say. */
  source: string | null
}

export function parseWorkers(result: Json, bot: string): ParsedWorker[] {
  return list(result.items).map((w) => ({
    bot,
    title: str(w.title) ?? '(無標題)',
    agent: str(w.agent),
    state: str(w.state) ?? 'unknown',
    workspace: str(w.workspace),
    startedAt: num(w.startedAt),
    prRef: parsePrRef(w.pr),
    ref: str(w.dispatchId),
    source: isObject(w.source) ? str(w.source.title) : null
  }))
}

/** `gh pr view --json state,statusCheckRollup`. */
export function parsePrStatus(text: string): PrStatus {
  const body = parseJson(text)
  if (!isObject(body)) throw new Error('gh 輸出格式不符')
  const state = str(body.state)
  if (state !== 'OPEN' && state !== 'MERGED' && state !== 'CLOSED') throw new Error('gh 沒有回傳 PR 狀態')
  const checks = list(body.statusCheckRollup)
  let result: ChecksState = checks.length === 0 ? 'none' : 'passing'
  for (const c of checks) {
    const verdict = str(c.conclusion) ?? str(c.state) ?? ''
    const status = str(c.status)
    if (['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE', 'ACTION_REQUIRED'].includes(verdict)) {
      result = 'failing'
      break
    }
    if ((status && status !== 'COMPLETED') || ['PENDING', 'EXPECTED', ''].includes(verdict)) result = 'pending'
  }
  return { state, checks: result }
}

const toMs = (iso: unknown): number | null => {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN
  return Number.isNaN(t) ? null : t
}

/** `agent-quota --check <agent> --all`: `{ <agent>: [account…] }`. A failed account carries `error`. */
export function parseQuota(text: string, agent: 'claude' | 'codex'): QuotaAccount[] {
  const body = parseJson(text)
  if (!isObject(body)) throw new Error('agent-quota 輸出格式不符')
  return list(body[agent]).map((a) => {
    const account = isObject(a.account) ? a.account : {}
    const windows: QuotaWindow[] = []
    for (const [key, label] of [
      ['five_hour', '5 小時'],
      ['weekly', '每週'],
      ['monthly', '每月']
    ] as const) {
      const w = a[key]
      if (isObject(w) && num(w.used_percent) !== null) {
        windows.push({ label, usedPercent: num(w.used_percent) as number, resetsAt: toMs(w.resets_at) })
      }
    }
    return {
      agent,
      email: str(account.email) ?? '(未知帳號)',
      plan: str(account.plan),
      current: account.current === true,
      windows,
      error: str(a.error)
    }
  })
}

/** `orca orchestration inbox --full`: when each message was sent, by id; the concise rows carry no time. */
export function parseSentAt(result: Json): Map<string, number> {
  const at = new Map<string, number>()
  for (const m of list(result.messages)) {
    const id = str(m.id)
    const t = typeof m.created_at === 'string' ? Date.parse(m.created_at) : NaN
    if (id && !Number.isNaN(t)) at.set(id, t)
  }
  return at
}

export const countMessages = (result: Json): number => list(result.messages).length

/**
 * Chat titles of `orca bot chats` by chat id, null when the chat has none. The id is what an orchestration
 * address `orca_session_id:<chat id>` and a session's `orcaSessionId` name.
 */
export function parseChats(result: Json): Map<string, string | null> {
  return new Map(list(result.chats).flatMap((c): [string, string | null][] => (str(c.id) ? [[str(c.id) as string, str(c.title)]] : [])))
}

/** The chat to open for a bot: its open home chat, else the most recent open one. */
export function parseHomeChat(result: Json): string | null {
  const open = list(result.chats).filter((c) => c.closed !== true && str(c.id))
  const chat = open.find((c) => c.home === true) ?? open.sort((a, b) => (num(b.lastActivityAt) ?? 0) - (num(a.lastActivityAt) ?? 0))[0]
  return chat ? (str(chat.id) as string) : null
}

const SESSION = 'orca_session_id:'

/**
 * Messages between bots from `orca orchestration inbox`. An endpoint belongs to a bot when it is
 * `orca_session_id:<chat id>` of one of that bot's chats, or `bot:<name>`; mail to or from terminals,
 * dispatches and runs is not between bots and is left out, as is mail a bot sent to its own chat.
 */
export function parseHandoffs(result: Json, botOfChat: Map<string, string>, botNames: Set<string>, sentAt: Map<string, number> = new Map()): Handoff[] {
  const owner = (address: string | null): string | null => {
    if (!address) return null
    if (address.startsWith(SESSION)) return botOfChat.get(address.slice(SESSION.length)) ?? null
    if (address.startsWith('bot:') && botNames.has(address.slice(4))) return address.slice(4)
    return null
  }
  const out: Handoff[] = []
  for (const m of list(result.messages)) {
    const from = owner(str(m.from))
    const to = owner(str(m.to))
    if (!from || !to || from === to) continue
    const id = str(m.id) ?? ''
    out.push({ id, type: str(m.type) ?? 'status', from, to, subject: str(m.subject) ?? '', handled: m.handled === true, createdAt: sentAt.get(id) ?? null })
  }
  return out
}

/** What a workspace's agent terminal reports: its state and when it entered it. */
export type AgentState = { state: string; since: number | null; agentType: string | null }
/** An agent conversation of a workspace that is still open in Orca, or still working: the person's own, or a worker's. */
export type Session = { id: string; address: string; title: string; agent: string | null; state: string; since: number | null }
export type Worktree = {
  /** Normalized for comparing; `rawId` is what the host's calls take. */
  id: string
  rawId: string
  repo: string
  branch: string | null
  name: string
  path: string
  /** The bot whose home or workspace this is; null for the person's own. */
  bot: string | null
  botHome: boolean
  unread: boolean
  lastActivityAt: number
  parent: string | null
  archived: boolean
  /** By terminal handle. */
  agents: Map<string, AgentState>
  sessions: Session[]
}

/** Ids differ in slash direction and drive-letter case between commands. */
export const normalizeWorkspaceId = (id: string): string => id.replace(/\\/g, '/').toLowerCase()

/** `orca worktree ps`: each workspace by its unique id (`<repoId>::<path>`, or `folder:<id>`), with what the panel needs of it. */
export function parseWorktrees(result: Json): { worktrees: Worktree[]; truncated: boolean } {
  const worktrees = list(result.worktrees).map((w) => ({
    id: normalizeWorkspaceId(str(w.worktreeId) ?? ''),
    rawId: str(w.worktreeId) ?? '',
    repo: str(w.repo) ?? '',
    branch: str(w.branch)?.replace(/^refs\/heads\//, '') ?? null,
    name: str(w.displayName) ?? '',
    path: str(w.path)?.replace(/\\/g, '/') ?? '',
    bot: str(w.bot),
    botHome: w.botHome === true,
    unread: w.unread === true,
    lastActivityAt: num(w.lastActivityAt) ?? 0,
    parent: str(w.parentWorktreeId) ? normalizeWorkspaceId(w.parentWorktreeId as string) : null,
    archived: w.isArchived === true,
    agents: new Map(
      list(w.agents).flatMap((a): [string, AgentState][] => {
        const address = str(a.address)
        return address ? [[address, { state: str(a.state) ?? '', since: num(a.stateStartedAt), agentType: str(a.agentType) }]] : []
      })
    ),
    sessions: list(w.agents).flatMap((a): Session[] => {
      const id = str(a.orcaSessionId)
      const address = str(a.address)
      const state = str(a.state) ?? ''
      // A subagent belongs to its parent's conversation; a finished conversation counts while Orca still lists it.
      const open = (isObject(a.activity) && a.activity.listed === true) || state !== 'done'
      if (!id || !address || str(a.parentPaneKey) || !open) return []
      // A bot's conversation is named after the bot, which says nothing on the bot's own line; its last prompt does.
      const named = str(a.conversationName)
      // A prompt another agent relayed starts with its routing header, which names no task; Orca's activity title does.
      const prompt = str(a.prompt)
      const said = prompt !== null && !/^[\s\-—─]*From:/i.test(prompt) ? prompt : null
      const activity = isObject(a.activity) ? str(a.activity.title) : null
      const title = (named !== null && named !== str(w.displayName) ? named : null) ?? str(a.taskTitle) ?? said ?? activity ?? named ?? str(a.agentType) ?? 'agent'
      return [{ id, address, title, agent: str(a.agentType), state, since: num(a.stateStartedAt) }]
    })
  }))
  return { worktrees, truncated: result.truncated === true }
}

export type ListedWorker = { ref: string; task: string | null; agent: string | null; state: string; outcome: string | null; live: boolean; terminal: string | null; workspace: string | null }

/** `orca orchestration worker-list`: every supervised worker on this host, newest first. It names no title, time or coordinator. */
export function parseWorkerList(result: Json): ListedWorker[] {
  return list(result.workers).flatMap((w) => {
    const ref = str(w.dispatchId)
    if (!ref) return []
    return [{
      ref,
      task: str(w.taskId),
      agent: str(w.agent)?.split('/')[0] ?? null,
      state: str(w.state) ?? 'unknown',
      outcome: str(w.outcome),
      live: w.liveness === 'live' && str(w.state) === 'ready',
      terminal: str(w.terminal),
      workspace: str(w.workspace) ? normalizeWorkspaceId(w.workspace as string) : null
    }]
  })
}

const ROLES: [RegExp, string][] = [
  [/審查|複審|\breview/i, '審查'],
  [/實作|\bimplement|開發/i, '實作'],
  [/調查|研究|\bresearch|\binvestigat/i, '調查'],
  [/測試|驗收|\btests?\b/i, '測試']
]
/** A title that says the work fixes something: "修正審查意見" is not a review, whatever else the title names. */
const FIXING = /修正|修改|修復|\bfix/i

/**
 * What a worker is for, read off its title. Only when the title is unambiguous: one role matches and the title
 * does not say it fixes something. A wrong role is worse than none, so everything else is null.
 */
export function roleOf(title: string): string | null {
  if (FIXING.test(title)) return null
  const roles = ROLES.filter(([pattern]) => pattern.test(title))
  return roles.length === 1 ? roles[0][1] : null
}

/** `orca orchestration dispatch-show --task`: the conversation that dispatched the task, as `worktree ps` names its session. */
export function parseDispatchCreator(result: Json): string | null {
  return isObject(result.dispatch) ? str(result.dispatch.creator_orca_session_id) : null
}

/** `orca orchestration worker-show`: the workspace and terminal the dispatch ran in, and whether it waits on a person. */
export function parseWorkerShow(result: Json): { workspaceId: string | null; terminal: string | null; waitingFor: string | null } {
  // Orca omits the field when the worker is checked and not waiting, says 'unknown' when nobody checked,
  // and otherwise gives the reason, e.g. "permission prompt (via hook)".
  const waiting = str(result.waitingOnHuman)
  return {
    workspaceId: str(result.workspace) ? normalizeWorkspaceId(result.workspace as string) : null,
    terminal: str(result.terminal),
    waitingFor: waiting !== null && waiting !== 'unknown' ? waiting : null
  }
}

const WORKER_STATES: Record<string, WorkerState> = {
  completed: 'done', done: 'done', stopped: 'done', canceled: 'done', cancelled: 'done', success: 'done', succeeded: 'done', finished: 'done',
  working: 'running', running: 'running', active: 'running', dispatched: 'running', starting: 'running', ready: 'running', pending: 'running',
  blocked: 'waiting', waiting: 'waiting', permission: 'waiting', needs_input: 'waiting', awaiting: 'waiting',
  // A failed or interrupted worker needs a person as much as a stuck one does.
  // A worker fenced by its coordinator is over; whether it failed is told by `outcome`.
  abandoned: 'done',
  stuck: 'stuck', stalled: 'stuck', failed: 'stuck', error: 'stuck', interrupted: 'stuck', timed_out: 'stuck'
}

/** Folds the CLI's worker states into the four the panel draws; an unknown one reads as running and says so. */
export function normalizeWorkerState(raw: string): { state: WorkerState; known: boolean } {
  const state = WORKER_STATES[raw.toLowerCase().replace(/-/g, '_')]
  return state ? { state, known: true } : { state: 'running', known: false }
}
