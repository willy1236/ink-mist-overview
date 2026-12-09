// Everything the panel draws, decided here from a snapshot: the platform, the route map (one line per
// dispatcher, as rows plus the shapes behind them), the counters, memory changes, quota and schedule.
// Pure, so the panel only turns this into HTML (DESIGN.md).
import { DONE_SHOWN_MS } from './model'
import type { AutomationRow, Handoff, MemoryFile, PrRef, QuotaAccount, QuotaWindow, Snapshot, TreeBot, TreeItem, TreeSession, TreeWorker, TreeWorkspace } from './model'
import type { NavTarget } from './nav'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// ---- time -----------------------------------------------------------------------------------

/** `<1m` under a minute, then `12m`, `2h`, `3d`. */
export function duration(ms: number): string {
  if (ms < MINUTE) return '<1m'
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`
  return `${Math.floor(ms / DAY)}d`
}

export const clock = (ms: number): string =>
  new Date(ms).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })

const startOfDay = (ms: number): number => new Date(ms).setHours(0, 0, 0, 0)
const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六']

/** `15:00` today, `明天 07:30`, otherwise `週一 09:00`. */
export function scheduleTime(ms: number, now: number): string {
  const days = Math.round((startOfDay(ms) - startOfDay(now)) / DAY)
  if (days === 0) return clock(ms)
  return `${days === 1 ? '明天' : `週${WEEKDAY[new Date(ms).getDay()]}`} ${clock(ms)}`
}

// ---- view model -----------------------------------------------------------------------------

/** The shapes the map and the legend share; the panel draws each from one function, so they cannot drift apart. */
export type Glyph = 'terminus' | 'workspace' | 'station' | 'waiting' | 'wait' | 'run' | 'bad' | 'stuck' | 'done' | 'transfer'
export type Shape =
  | { type: 'path'; d: string; stroke: string; width: number; dash?: string; round?: boolean }
  | { type: 'glyph'; glyph: Glyph; x: number; y: number; color: string | null; unread: boolean }

/** What a click does. A PR is opened by the panel itself, since only a click inside the frame may open a page. */
export type Action = NavTarget | { type: 'pr'; url: string }
/** A counter tile jumps to the next row carrying its tag. */
export type Tag = 'bad' | 'run'
export type Lamp = 'run' | 'wait' | 'bad' | 'stuck' | 'done'

export type Pr = { label: string; tone: 'bad' | 'ok' | null; action: Action | null }
export type MapRow =
  | { kind: 'gap' }
  | {
      kind: 'start'; name: string; badge: string | null; unreadAge: string | null; failed: boolean; action: Action; title: string
      /** A conversation's own state; null for a bot or a workspace. */
      session: { lamp: 'run' | 'wait' | 'done'; text: string; age: string; tag: Tag | null } | null
    }
  | { kind: 'item'; title: string; age: string | null; tooltip: string; action: Action }
  | { kind: 'worker'; label: string; stateText: string; stateTone: 'wait' | 'bad' | null; age: string; waiting: boolean; done: boolean; tag: Tag | null; pr: Pr | null; title: string; action: Action }
  | { kind: 'handoff'; to: string; color: string; what: string; subject: string; age: string | null; title: string; action: Action }

/** One dispatcher's route: a bot or a workspace of the person's own. */
export type Line = { id: string; kind: 'bot' | 'workspace'; activityAt: number; rows: MapRow[]; shapes: Shape[]; height: number }
/** A thing that waits on the person. */
export type PlatformRow = { who: string; color: string | null; title: string; quiet: boolean; age: string; tooltip: string; action: Action }

export type MemoryGroup = {
  source: string
  /** The path under the source; the shared memory shows its folder or file as the source instead. */
  file: string | null
  color: string | null
  title: string
  action: Action | null
  entries: { op: '+' | '~' | '−'; text: string; guess: boolean; age: string; title: string }[]
}

export type QuotaCell = { label: string; percent: number; tone: 'hot' | 'bad' | null; reset: string | null; title: string }
export type QuotaLine = { agent: string; account: string | null; title: string; error: boolean; cells: (QuotaCell | null)[] }
export type Stop = { when: string; name: string; bad: boolean; title: string }
export type Attention = { tone: 'warning' | 'danger'; text: string }

export type ViewModel = {
  /** When the oldest section on screen was loaded; null before the first load. */
  updatedAt: number | null
  counts: { wait: number; bad: number; run: number }
  platform: PlatformRow[]
  /** Newest activity first; the panel moves the workspaces after the bots when the viewer asks for it. */
  lines: Line[]
  memory: MemoryGroup[]
  quota: { columns: string[]; lines: QuotaLine[] } | null
  schedule: { stops: Stop[]; more: { count: number; title: string } | null }
  /** A section has not answered yet, so what is drawn may be missing parts. */
  loading: boolean
  /** A section that failed and has nothing to show. */
  notices: string[]
  /** What the status bar names: everything that wants a person. */
  attention: Attention[]
}

// ---- quota ----------------------------------------------------------------------------------

/** 5 小時 ≥80% and the longer windows ≥90% are hot, as `agent-quota` judges them; ≥100% is bad. */
export function quotaTone(w: QuotaWindow): 'hot' | 'bad' | null {
  if (w.usedPercent >= 100) return 'bad'
  return w.usedPercent >= (w.label === '5 小時' ? 80 : 90) ? 'hot' : null
}

/**
 * Two accounts of one agent are told apart by the email before the @, less the start the stems share, so a narrow
 * column does not cut both down to the same text: `alice607` and `alice1236` read `…607` and `…1236`.
 */
function accountLabel(a: QuotaAccount, all: QuotaAccount[]): string | null {
  const stems = all.filter((x) => x.agent === a.agent).map((x) => x.email.split('@')[0])
  if (stems.length < 2) return null
  const stem = a.email.split('@')[0]
  // Accounts that differ only in the domain have nothing to tell apart in the stem, so the whole address is the label.
  if (stems.filter((s) => s === stem).length > 1) return a.email
  let shared = 0
  while (stems.every((s) => s[shared] !== undefined && s[shared] === stems[0][shared])) shared++
  return shared > 0 && stem.length > shared ? `…${stem.slice(shared)}` : stem
}

const WINDOW_ORDER: QuotaWindow['label'][] = ['5 小時', '每週', '每月']

/** One line per account, claude first and the account in use first; a column exists when any account has that window. */
function quotaView(accounts: QuotaAccount[], now: number): ViewModel['quota'] {
  if (accounts.length === 0) return null
  const rank = (a: QuotaAccount): number => (a.agent === 'claude' ? 0 : 1)
  const sorted = [...accounts].sort((a, b) => rank(a) - rank(b) || Number(b.current) - Number(a.current))
  const columns = WINDOW_ORDER.filter((l) => sorted.some((a) => a.windows.some((w) => w.label === l)))
  return {
    columns,
    lines: sorted.map((a) => ({
      agent: a.agent,
      account: accountLabel(a, sorted),
      title: a.email,
      error: a.error !== null,
      cells: columns.map((label) => {
        const w = a.windows.find((x) => x.label === label)
        if (!w) return null
        const reset = w.resetsAt === null ? null : duration(Math.max(0, w.resetsAt - now))
        return { label, percent: Math.round(w.usedPercent), tone: quotaTone(w), reset, title: `${label} 已用 ${Math.round(w.usedPercent)}%${reset ? ` · ${reset} 後重置` : ''}` }
      })
    }))
  }
}

// ---- schedule -------------------------------------------------------------------------------

const SCHEDULE_SHOWN = 3
const failedLast = (a: AutomationRow): boolean => a.runs[0]?.outcome === 'failed'

/** At most three stops: a failed one always stays, the rest are the next departures. */
function scheduleView(automations: AutomationRow[], now: number): ViewModel['schedule'] {
  const enabled = automations.filter((a) => a.enabled).sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity))
  const failed = enabled.filter(failedLast).slice(0, SCHEDULE_SHOWN)
  const rest = enabled.filter((a) => !failed.includes(a))
  const shown = [...failed, ...rest.slice(0, SCHEDULE_SHOWN - failed.length)]
  const hidden = enabled.filter((a) => !shown.includes(a))
  const stop = (a: AutomationRow): Stop => ({
    when: a.nextRunAt === null ? '—' : scheduleTime(a.nextRunAt, now),
    name: a.name,
    bad: failedLast(a),
    title: `${a.schedule} · ${a.name}${failedLast(a) ? ' · 上次失敗' : ''}`
  })
  return {
    stops: shown.sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity)).map(stop),
    more: hidden.length > 0 ? { count: hidden.length, title: hidden.map((a) => a.name).join('、') } : null
  }
}

// ---- workers --------------------------------------------------------------------------------

/** `PR #88`, from the label `owner/repo#88`. */
export const prShort = (label: string): string => {
  const n = /#(\d+)$/.exec(label)?.[1]
  return n ? `PR #${n}` : label
}

const ended = (w: TreeWorker): number => w.finishedAt ?? w.stateAt ?? w.startedAt ?? 0
const FAILED = new Set(['failed', 'error', 'interrupted', 'timed_out', 'timed-out'])
const failing = (w: TreeWorker): boolean => w.pr?.status?.checks === 'failing'

/** Blue filled runs, amber filled waits on the person, red filled failed, red hollow stuck, grey dot finished. */
export function lampOf(w: TreeWorker): Lamp {
  if (failing(w) || (w.state === 'stuck' && FAILED.has(w.rawState.toLowerCase()))) return 'bad'
  if (w.state === 'stuck') return 'stuck'
  if (w.state === 'done') return 'done'
  return w.state === 'waiting' ? 'wait' : 'run'
}

/** What a worker waits for, from the reason Orca gives: an approval, an answer, or only "you". */
export function waitText(reason: string | null): string {
  if (reason && /permission|approv|核准/i.test(reason)) return '等核准'
  if (reason && /question|answer|input|reply|回答/i.test(reason)) return '等你回答'
  return '等你'
}

const STATE_TEXT: Record<'bad' | 'stuck', string> = { bad: '失敗', stuck: '卡住' }
const LAMP_RANK: Record<Lamp, number> = { bad: 0, stuck: 1, wait: 1, run: 2, done: 3 }

type Drawn = { worker: TreeWorker; lamp: Lamp }
type DrawnItem = { item: TreeItem | null; workers: Drawn[] }

const keepWorker = (w: TreeWorker, now: number): boolean => w.state !== 'done' || now - ended(w) < DONE_SHOWN_MS
const draw = (ws: TreeWorker[], now: number): Drawn[] =>
  ws
    .filter((w) => keepWorker(w, now))
    .map((worker) => ({ worker, lamp: lampOf(worker) }))
    .sort((a, b) => LAMP_RANK[a.lamp] - LAMP_RANK[b.lamp] || ended(b.worker) - ended(a.worker))

/** An item is drawn when it waits on the person, or is not stale; a stale one with nothing recent under it is not. */
function drawnItems(bot: TreeBot, now: number): DrawnItem[] {
  const items: DrawnItem[] = []
  for (const item of bot.items) {
    if (item.stale && item.status !== 'needs_you') continue
    items.push({ item, workers: draw(item.workers, now) })
  }
  const urgency = (d: DrawnItem): number =>
    d.item?.status === 'needs_you' ? -1 : Math.min(...d.workers.map((w) => LAMP_RANK[w.lamp]), 4)
  return items.sort((a, b) => urgency(a) - urgency(b) || (b.item?.lastActivityAt ?? 0) - (a.item?.lastActivityAt ?? 0))
}

const asksOf = (bot: TreeBot, handoffs: Handoff[]): Handoff[] =>
  handoffs.filter((h) => h.from === bot.name && !h.handled && (h.type === 'question' || h.type === 'handoff'))

// ---- the map --------------------------------------------------------------------------------

const X = { trunk: 9, lamp: 30, rootLamp: 26 }
const H = { start: 32, row: 26 }
const COLORS = 4
const NEUTRAL = 'var(--neutral-line)'

/** A bot keeps its colour: it follows the bot's place in the full list, not in today's active ones. */
const lineColor = (roster: string[], name: string): string => {
  const i = roster.indexOf(name)
  return i < 0 ? NEUTRAL : `var(--l${(i % COLORS) + 1})`
}

type Counters = { run: number; bad: number; attention: Attention[]; platform: (PlatformRow & { since: number })[] }

const spur = (fromY: number, toY: number, color: string, dash?: string): Shape => ({
  type: 'path',
  d: `M${X.trunk} ${fromY} V${toY - 8} Q${X.trunk} ${toY} ${X.trunk + 8} ${toY} H${X.lamp}`,
  stroke: color,
  width: 2,
  ...(dash ? { dash } : {})
})
const glyph = (g: Glyph, x: number, y: number, color: string | null = null, unread = false): Shape => ({ type: 'glyph', glyph: g, x, y, color, unread })

type Who = {
  /** Name on the platform and the start row. */
  name: string
  color: string
  kind: 'bot' | 'workspace'
  session: TreeSession | null
  badge: string | null
  open: Action
  openText: string
  unreadAt: number | null
  failed: boolean
  loose: Drawn[]
  items: DrawnItem[]
  asks: Handoff[]
  /** A bot's conversations, drawn as rows under its start. */
  sessions: TreeSession[]
}

function drawLine(who: Who, id: string, roster: string[], envOf: (name: string) => string | null, now: number, c: Counters): Line {
  const rows: MapRow[] = []
  const stations: Shape[] = []
  const lines: Shape[] = []
  const startY = H.start / 2
  let y = H.start
  let lastY = startY
  rows.push({
    kind: 'start',
    name: who.name,
    badge: who.badge,
    unreadAge: who.unreadAt === null ? null : duration(now - who.unreadAt),
    failed: who.failed,
    action: who.open,
    title: who.openText,
    session: who.session ? sessionRow(who, who.session, now, c) : null
  })
  if (who.unreadAt !== null) {
    c.platform.push({ who: who.name, color: who.kind === 'bot' ? who.color : null, title: '回覆了你', quiet: true, age: duration(now - who.unreadAt), since: who.unreadAt, tooltip: `${who.openText} · 回覆了你，還沒讀`, action: who.open })
  }

  const worker = ({ worker: w, lamp }: Drawn, fromY: number, spare: PrRef | undefined): PrRef | undefined => {
    const wy = y + H.row / 2
    lines.push(spur(fromY, wy, who.color))
    stations.push(glyph(lamp, X.lamp, wy))
    const own = w.pr ?? spare
    const status = w.pr?.status
    const pr: Pr | null = own
      ? { label: prShort(own.label), tone: lamp === 'bad' && failing(w) ? 'bad' : status?.state === 'MERGED' || status?.checks === 'passing' ? 'ok' : null, action: own.url ? { type: 'pr', url: own.url } : null }
      : null
    const text = lamp === 'wait' ? waitText(w.waitingFor) : lamp === 'bad' || lamp === 'stuck' ? STATE_TEXT[lamp] : ''
    const since = w.stateAt ?? w.startedAt
    const place = [w.repo, w.branch].filter(Boolean).join(' / ')
    // Only what is known: role and agent, either alone, and the bare word only when neither is.
    const label = [w.role, w.agent].filter(Boolean).join(' · ') || 'worker'
    if (lamp === 'run') c.run++
    if (lamp === 'bad' || lamp === 'stuck') {
      c.bad++
      c.attention.push({ tone: 'danger', text: `${STATE_TEXT[lamp]} ${w.title}` })
    }
    if (lamp === 'wait') {
      c.platform.push({
        who: who.name, color: who.kind === 'bot' ? who.color : null, title: `${label} ${text}`, quiet: false,
        age: duration(now - (since ?? now)), since: since ?? now, tooltip: `${w.title}${w.waitingFor ? ` · ${w.waitingFor}` : ''} · 開啟終端機`,
        action: { type: 'worker', terminal: w.terminal, workspace: w.workspace }
      })
    }
    rows.push({
      kind: 'worker',
      label,
      stateText: text,
      stateTone: lamp === 'wait' ? 'wait' : lamp === 'bad' || lamp === 'stuck' ? 'bad' : null,
      age: lamp === 'done' ? duration(now - ended(w)) : since === null ? '—' : duration(now - since),
      waiting: lamp === 'wait',
      done: lamp === 'done',
      tag: lamp === 'run' ? 'run' : lamp === 'bad' || lamp === 'stuck' ? 'bad' : null,
      pr,
      title: `${w.title}${place ? ` · ${place}` : ''}${w.waitingFor ? ` · ${w.waitingFor}` : ''} · 開啟終端機`,
      action: { type: 'worker', terminal: w.terminal, workspace: w.workspace }
    })
    y += H.row
    return w.pr ? spare : undefined
  }

  for (const s of who.sessions) {
    const sy = y + H.row / 2
    const state = sessionRow(who, s, now, c, s.title)
    lines.push(spur(startY, sy, who.color))
    stations.push(glyph(state.lamp, X.lamp, sy))
    rows.push({
      kind: 'worker', label: s.title, stateText: state.text === '完成' ? '' : state.text, stateTone: state.lamp === 'wait' ? 'wait' : null,
      age: state.age, waiting: state.lamp === 'wait', done: state.lamp === 'done', tag: state.tag, pr: null,
      title: `${s.title}${s.agent ? ` · ${s.agent}` : ''} · ${who.openText}`, action: who.open
    })
    y += H.row
  }
  for (const w of who.loose) worker(w, startY, undefined)
  for (const d of who.items) {
    const itemY = y + H.row / 2
    const waiting = d.item?.status === 'needs_you'
    if (d.item) {
      if (waiting) {
        c.attention.push({ tone: 'warning', text: `等你 ${d.item.title}` })
        c.platform.push({ who: who.name, color: who.kind === 'bot' ? who.color : null, title: d.item.title, quiet: false, age: duration(now - d.item.lastActivityAt), since: d.item.lastActivityAt, tooltip: `${d.item.title} · ${who.openText}`, action: who.open })
      }
      rows.push({
        kind: 'item',
        title: d.item.title,
        age: waiting ? duration(now - d.item.lastActivityAt) : null,
        tooltip: `${d.item.title} · ${who.openText}`,
        action: who.open
      })
      stations.push(glyph(waiting ? 'waiting' : 'station', X.trunk, itemY, who.color))
      y += H.row
      lastY = itemY
    }
    // One PR the item names goes on its first worker that carries none of its own.
    let spare: PrRef | undefined = d.item?.prs[0]
    for (const w of d.workers) spare = worker(w, lastY, spare)
  }
  for (const h of who.asks) {
    const ay = y + H.row / 2
    const to = lineColor(roster, h.to)
    lines.push(spur(lastY, ay, who.color, '3 3'))
    stations.push(glyph('transfer', X.lamp, ay, to))
    const what = h.type === 'question' ? '問' : '交辦'
    rows.push({
      kind: 'handoff', to: h.to, color: to, what, subject: h.subject,
      age: h.createdAt === null ? null : duration(now - h.createdAt),
      title: `${h.to} ${what}：${h.subject} · 開啟 ${h.to} 的聊天`,
      action: { type: 'bot', name: h.to, env: envOf(h.to) }
    })
    y += H.row
  }
  // The trunk runs from the start to the last item, under the stations; the start sits on top of it.
  const trunk: Shape[] = lastY > startY ? [{ type: 'path', d: `M${X.trunk} ${startY} V${lastY}`, stroke: who.color, width: 3.5, round: true }] : []
  stations.push(glyph(who.kind === 'bot' ? 'terminus' : 'workspace', X.trunk, startY, who.color, who.unreadAt !== null))
  // A conversation's own lamp sits right of its start, the same lamps its workers use; the panel moves the name past it.
  const own = rows[0].kind === 'start' ? rows[0].session : null
  if (own) stations.push(glyph(own.lamp, X.rootLamp, startY))
  const times = [...who.loose, ...who.items.flatMap((d) => d.workers)].map((d) => d.worker.stateAt ?? d.worker.startedAt ?? 0)
  for (const s of [who.session, ...who.sessions]) if (s?.stateAt) times.push(s.stateAt)
  return { id, kind: who.kind, activityAt: Math.max(0, ...times), rows, shapes: [...trunk, ...lines, ...stations], height: y }
}

/** A running conversation counts as running, a waiting one goes on the platform, a finished one is drawn grey. */
function sessionRow(who: Who, s: TreeSession, now: number, c: Counters, title = '等你'): NonNullable<Extract<MapRow, { kind: 'start' }>['session']> {
  const age = s.stateAt === null ? '—' : duration(now - s.stateAt)
  if (s.state === 'running') {
    c.run++
    return { lamp: 'run', text: '', age, tag: 'run' }
  }
  if (s.state === 'waiting') {
    c.attention.push({ tone: 'warning', text: `等你 ${who.name}` })
    c.platform.push({ who: who.name, color: who.kind === 'bot' ? who.color : null, title, quiet: false, age, since: s.stateAt ?? now, tooltip: `${who.openText}`, action: who.open })
    return { lamp: 'wait', text: '等你', age, tag: null }
  }
  return { lamp: 'done', text: '完成', age, tag: null }
}

function botWho(bot: TreeBot, roster: string[], handoffs: Handoff[], now: number): Who | null {
  const items = bot.unreadable || bot.paused ? [] : drawnItems(bot, now)
  const loose = bot.unreadable || bot.paused ? [] : draw(bot.loose, now)
  const asks = bot.paused ? [] : asksOf(bot, handoffs)
  const sessions = bot.unreadable ? [] : bot.sessions
  if (!bot.unreadable && items.length === 0 && loose.length === 0 && asks.length === 0 && sessions.length === 0 && bot.unreadAt === null) return null
  return {
    name: bot.name,
    color: lineColor(roster, bot.name),
    kind: 'bot',
    session: null,
    badge: bot.host === 'local' ? null : bot.host,
    open: { type: 'bot', name: bot.name, env: bot.env },
    openText: `開啟 ${bot.name} 的聊天 · ${bot.agent}`,
    unreadAt: bot.unreadAt,
    failed: bot.unreadable,
    loose,
    items,
    asks,
    sessions
  }
}

function workspaceWho(ws: TreeWorkspace, now: number): Who | null {
  const loose = draw(ws.loose, now)
  if (loose.length === 0 && ws.session === null) return null
  const s = ws.session
  return {
    name: s ? s.title : ws.name,
    color: NEUTRAL,
    kind: 'workspace',
    session: s,
    badge: (s ? ws.repo || ws.name : ws.repo) || null,
    open: { type: 'workspace', workspace: ws.id },
    openText: s ? `開啟工作區 ${ws.name}${s.agent ? ` · ${s.agent}` : ''}` : `開啟工作區 ${ws.name}`,
    unreadAt: ws.unreadAt,
    failed: false,
    loose,
    items: [],
    asks: [],
    sessions: []
  }
}

// ---- memory ---------------------------------------------------------------------------------

const OP_TEXT = { '+': '新增', '~': '修改', '−': '刪除' } as const

/** The shared memory names a file by its folder once it is a level or more down, e.g. `areas/server-1/`. */
const sharedLabel = (file: string): string => {
  const parts = file.split('/')
  return parts.length >= 3 ? `${parts.slice(0, -1).join('/')}/` : file
}

function memoryView(files: MemoryFile[], roster: string[], now: number): MemoryGroup[] {
  return files.map((f) => {
    const action: Action | null = f.open ? { type: 'file', workspace: f.open.workspace, path: f.open.path } : null
    const age = duration(now - f.changedAt)
    return {
      source: f.bot ?? sharedLabel(f.file),
      file: f.bot === null ? null : f.file,
      color: f.bot === null ? null : lineColor(roster, f.bot),
      title: `${f.bot ?? '共用記憶'} · ${f.file}`,
      action,
      entries: f.changes.map((m) => ({ op: m.op, text: m.text, guess: m.guess, age, title: `${OP_TEXT[m.op]} · 在 ${f.file} 開啟` }))
    }
  })
}

// ---- the whole view -------------------------------------------------------------------------

export function buildView(s: Snapshot, now: number): ViewModel {
  const dispatch = s.dispatch.data
  const roster = dispatch?.roster ?? []
  const handoffs = dispatch?.handoffs ?? []
  const c: Counters = { run: 0, bad: 0, attention: [], platform: [] }
  const envOf = (name: string): string | null => dispatch?.bots.find((b) => b.name === name)?.env ?? null

  const lines: Line[] = []
  const bots = dispatch?.bots ?? []
  const whos: [Who, string][] = [
    ...bots.flatMap((b): [Who, string][] => {
      const who = botWho(b, roster, handoffs, now)
      return who ? [[who, `bot:${b.name}`]] : []
    }),
    ...(dispatch?.workspaces ?? []).flatMap((w): [Who, string][] => {
      const who = workspaceWho(w, now)
      return who ? [[who, w.session ? `session:${w.session.id}` : `workspace:${w.id}`]] : []
    })
  ]
  // Lines hold bots in list order and workspaces after them; equal activity keeps that order.
  for (const [who, id] of whos) lines.push(drawLine(who, id, roster, envOf, now, c))
  lines.sort((a, b) => b.activityAt - a.activityAt)
  for (const w of dispatch?.unreadWorkspaces ?? []) {
    c.platform.push({ who: w.name, color: null, title: '回覆了你', quiet: true, age: duration(now - w.at), since: w.at, tooltip: `開啟工作區 ${w.name} · 回覆了你，還沒讀`, action: { type: 'workspace', workspace: w.id } })
  }
  const platform = [...c.platform].sort((a, b) => a.since - b.since).map(({ since: _since, ...row }): PlatformRow => row)

  const automations = s.automations.data?.automations ?? []
  const failedRuns = automations.filter((a) => a.enabled && failedLast(a))
  const attention = [...c.attention, ...failedRuns.map((a): Attention => ({ tone: 'danger', text: `失敗 ${a.name}` }))]
  const quota = s.quota.data ? quotaView(s.quota.data.accounts, now) : null
  for (const line of quota?.lines ?? []) {
    for (const cell of line.cells) if (cell?.tone) attention.push({ tone: cell.tone === 'bad' ? 'danger' : 'warning', text: `額度 ${line.agent} ${cell.label} ${cell.percent}%` })
  }
  const notices = (['dispatch', 'quota', 'automations', 'memory'] as const)
    .filter((k) => s[k].data === null && s[k].error !== null)
    .map((k) => `${{ dispatch: '派工', quota: '額度', automations: '排程', memory: '記憶' }[k]}讀取失敗`)
  // Quota is read every few minutes by design, so it does not make the rest look stale.
  const loadedAt = (['dispatch', 'automations', 'memory'] as const).flatMap((k) => (s[k].dataAt === null ? [] : [s[k].dataAt as number]))
  return {
    updatedAt: loadedAt.length > 0 ? Math.min(...loadedAt) : null,
    counts: { wait: platform.length, bad: c.bad + failedRuns.length, run: c.run },
    platform,
    lines,
    memory: memoryView(s.memory.data?.files ?? [], roster, now),
    quota,
    schedule: scheduleView(automations, now),
    loading: Object.values(s).some((x) => x.data === null && x.error === null),
    notices,
    attention: [...attention, ...platform.filter((p) => p.quiet).map((p): Attention => ({ tone: 'warning', text: `${p.who} 回覆了你` }))]
  }
}
