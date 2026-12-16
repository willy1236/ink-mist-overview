// One loader per section. Each takes what it needs from `Context` and either returns its data or throws
// a message fit to show; a failure never reaches another section.
import type { Env, RunResult } from './env'
import { baselineOf, diffEntries, nextSnapshots, type Snapshot } from './memory'
import { DONE_SHOWN_MS } from './model'
import type {
  AutomationsData,
  DispatchData,
  Handoff,
  ItemRow,
  RunRow,
  PrRef,
  TreeBot,
  TreeItem,
  TreeWorker,
  TreeSession,
  TreeWorkspace,
  UnreadWorkspace,
  MemoryData,
  MemoryFile,
  BotRow,
  PrStatus,
  QuotaAccount,
  QuotaData,
  SectionData,
} from './model'
import {
  countMessages,
  nextCursor,
  parseDispatchCreator,
  parseWorkerShow,
  parseWorkerList,
  type ListedWorker,
  parseSentAt,
  roleOf,
  RUNS_PER_AUTOMATION,
  parseChats,
  parseHandoffs,
  parseWorktrees,
  type ParsedWorker,
  type Worktree,
  parseAutomations,
  parseBots,
  normalizeWorkerState,
  parseItems,
  parsePrStatus,
  parseQuota,
  parseRuns,
  parseWorkers,
  unwrapEnvelope
} from './parse'

export type Context = {
  env: Env
  /** One load of `load` per key within a short window, so sections that need the same CLI answer share it. */
  memo<T>(key: string, load: () => Promise<T>): Promise<T>
  /**
   * `load` once per key: a value `final` calls final is kept for good, any other for `ttl` (default a few minutes).
   * A failed load is not kept.
   */
  cached<T>(key: string, load: () => Promise<T>, final: (value: T) => boolean, ttl?: number): Promise<T>
}

const CLI_TIMEOUT = 60_000
const QUOTA_TIMEOUT = 90_000
const HANDOFFS_SHOWN = 12
const LOOSE_WORKERS_SHOWN = 6
const INBOX_LIMIT = 200
const PS_LIMIT = 300
/** A running worker's wait state is asked again after this long. */
const WORKER_SHOW_TTL = 60_000
const MAX_PAGES = 5

function describeFailure(what: string, r: RunResult): string {
  if (r.timedOut) return `${what} 逾時`
  const detail = r.stderr.trim().split(/\r?\n/)[0]
  return `${what} 失敗${r.code === null ? '' : `（exit ${r.code}）`}${detail ? `：${detail}` : ''}`
}

async function orcaJson(env: Env, args: string[]): Promise<ReturnType<typeof unwrapEnvelope>> {
  const r = await env.run('orca', [...args, '--json'], CLI_TIMEOUT)
  // The envelope carries the reason, so read it before judging the exit code.
  try {
    return unwrapEnvelope(r.stdout)
  } catch (e) {
    if (r.code !== 0 || r.timedOut) throw new Error(describeFailure(`orca ${args.slice(0, 3).join(' ')}`, r))
    throw e
  }
}

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** A bot on a paired server is reached with `--environment`. */
const reach = (bot: BotRow): string[] => (bot.env ? ['--environment', bot.env] : [])

/** Runs `job` for every bot; a bot that fails becomes a warning, and all failing is an error. */
async function perBot<T>(bots: BotRow[], job: (bot: BotRow) => Promise<T[]>): Promise<{ rows: T[]; warnings: string[] }> {
  const settled = await Promise.allSettled(bots.map(job))
  const rows: T[] = []
  const warnings: string[] = []
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') rows.push(...s.value)
    else warnings.push(`${bots[i].name}：${reason(s.reason)}`)
  })
  if (bots.length > 0 && warnings.length === bots.length) throw new Error(warnings[0])
  return { rows, warnings }
}

export async function loadBots(env: Env): Promise<BotRow[]> {
  return parseBots(await orcaJson(env, ['bot', 'list']))
}
const getBots = (ctx: Context): Promise<BotRow[]> => ctx.memo('bots', () => loadBots(ctx.env))

type Fetched = { rows: ItemRow[]; truncated: boolean }
async function fetchItems(env: Env, bot: BotRow): Promise<Fetched> {
  const rows: ItemRow[] = []
  let cursor: string | null = null
  for (let page = 0; page < MAX_PAGES; page++) {
    const args = ['bot', 'item', 'list', '--bot', bot.name, '--limit', '100', ...reach(bot)]
    const result = await orcaJson(env, cursor ? [...args, '--cursor', cursor] : args)
    rows.push(...parseItems(result, bot.name, env.now()))
    cursor = nextCursor(result)
    if (!cursor) return { rows, truncated: false }
  }
  return { rows, truncated: true }
}
const itemsOf = (ctx: Context, bot: BotRow): Promise<Fetched> => ctx.memo(`items:${bot.name}`, () => fetchItems(ctx.env, bot))

const chatsOf = (ctx: Context, bot: BotRow): Promise<Map<string, string | null>> =>
  ctx.memo(`chats:${bot.name}`, async () => parseChats(await orcaJson(ctx.env, ['bot', 'chats', '--bot', bot.name, ...reach(bot)])))

const workOf = (ctx: Context, bot: BotRow): Promise<ParsedWorker[]> =>
  ctx.memo(`work:${bot.name}`, async () => parseWorkers(await orcaJson(ctx.env, ['bot', 'work', 'list', '--bot', bot.name, ...reach(bot)]), bot.name))

export async function loadAutomations(ctx: Context): Promise<AutomationsData> {
  const list = await orcaJson(ctx.env, ['automations', 'list'])
  const automations = parseAutomations(list, new Map())
  // One request per automation: a shared page would let a frequent one push a weekly one out of it.
  const runs = new Map<string, RunRow[]>()
  const settled = await Promise.allSettled(
    automations.map(async (a) => {
      const page = await orcaJson(ctx.env, ['automations', 'runs', '--id', a.id, '--limit', String(RUNS_PER_AUTOMATION)])
      for (const [id, rows] of parseRuns(page)) runs.set(id, [...(runs.get(id) ?? []), ...rows])
    })
  )
  const failed = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult | undefined
  if (failed && runs.size === 0) throw failed.reason
  return { automations: parseAutomations(list, runs) }
}

/** The PR a worker names, with its state and checks when gh can say. */
async function withPrStatus(ctx: Context, prRef: PrRef | null, warnings: string[]): Promise<(PrRef & { status: PrStatus | null }) | null> {
  if (!prRef) return null
  let status: PrStatus | null = null
  if (prRef.url) {
    const url = prRef.url
    try {
      status = await ctx.cached(`pr:${url}`, () => loadPrStatus(ctx.env, url), (s) => s.state !== 'OPEN')
    } catch (e) {
      warnings.push(`${prRef.label}：${reason(e)}`)
    }
  }
  return { ...prRef, status }
}

export async function loadPrStatus(env: Env, url: string): Promise<PrStatus> {
  const r = await env.run('gh', ['pr', 'view', url, '--json', 'state,statusCheckRollup'], CLI_TIMEOUT)
  if (r.code !== 0) throw new Error(describeFailure('gh pr view', r))
  return parsePrStatus(r.stdout)
}

export async function loadQuota(ctx: Context): Promise<QuotaData> {
  const agents = ['claude', 'codex'] as const
  const settled = await Promise.allSettled(
    agents.map(async (agent) => {
      const r = await ctx.env.run('agent-quota', ['--check', agent, '--all'], QUOTA_TIMEOUT)
      // Exit 1 only means "over the threshold"; 2 means a read failed, which may still leave other accounts.
      if (r.timedOut || r.code === null || r.code > 2) throw new Error(describeFailure(`agent-quota ${agent}`, r))
      try {
        return parseQuota(r.stdout, agent)
      } catch (e) {
        throw r.code === 2 ? new Error(describeFailure(`agent-quota ${agent}`, r)) : e
      }
    })
  )
  const accounts: QuotaAccount[] = []
  const warnings: string[] = []
  settled.forEach((s, i) => {
    if (s.status === 'fulfilled') accounts.push(...s.value)
    else warnings.push(reason(s.reason) || agents[i])
  })
  if (accounts.length === 0) throw new Error(warnings[0] ?? '沒有任何帳號')
  return { accounts, warnings }
}

/** Every workspace of every host the bots live on (and this one), by unique id and by host. */
async function readWorktrees(ctx: Context, bots: BotRow[], warnings: string[]): Promise<{ byId: Map<string, Worktree>; byEnv: Map<string | null, Worktree[]> }> {
  const envs = [...new Set<string | null>([null, ...bots.map((b) => b.env)])]
  const byId = new Map<string, Worktree>()
  const byEnv = new Map<string | null, Worktree[]>()
  await Promise.all(
    envs.map(async (env) => {
      try {
        const result = await ctx.memo(`ps:${env ?? 'local'}`, () =>
          orcaJson(ctx.env, ['worktree', 'ps', '--limit', String(PS_LIMIT), ...(env ? ['--environment', env] : [])])
        )
        const { worktrees, truncated } = parseWorktrees(result)
        byEnv.set(env, worktrees)
        for (const w of worktrees) byId.set(w.id, w)
        if (truncated) warnings.push(`worktree ps${env ? ` (${env})` : ''} 超過 ${PS_LIMIT} 筆，部分 workspace 可能缺`)
      } catch (e) {
        warnings.push(`worktree ps${env ? ` (${env})` : ''}：${reason(e)}`)
      }
    })
  )
  return { byId, byEnv }
}

type Listed = {
  ref: string | null; title: string; agent: string | null; state: string; startedAt: number | null; settledAt: number | null; prRef: PrRef | null
  /** The workspace's display name, when the list names it. */
  place: string | null
}
const MAX_WORKSPACE_WORKERS = 25

export async function loadDispatch(ctx: Context): Promise<DispatchData> {
  const bots = await getBots(ctx)
  const warnings: string[] = []
  // A paused bot starts no work, so only its items are read.
  const settled = await Promise.allSettled(
    bots.map(async (bot) => ({ bot, items: await itemsOf(ctx, bot), work: bot.paused ? [] : await workOf(ctx, bot) }))
  )
  const unreadable: BotRow[] = []
  const loaded = settled.flatMap((s, i) => {
    if (s.status === 'fulfilled') return [s.value]
    warnings.push(`${bots[i].name}：${reason(s.reason)}`)
    unreadable.push(bots[i])
    return []
  })
  if (bots.length > 0 && loaded.length === 0) throw new Error(warnings[0])
  const { byId, byEnv } = await readWorktrees(ctx, bots, warnings)
  const agentOf = new Map([...byId.values()].flatMap((w) => [...w.agents]))
  let unlocated = 0

  const tree = async (bot: { name: string; env: string | null; paused: boolean }, w: Listed, workspaceId: string | null): Promise<TreeWorker> => {
    let workspace = workspaceId
    let place = w.place
    const { state: reported, known } = normalizeWorkerState(w.state)
    if (!known) warnings.push(`worker 狀態未知：${w.state}`)
    let state = reported
    let waitingFor: string | null = null
    let terminal: string | null = null
    let repo: string | null = null
    let branch: string | null = null
    let stateAt: number | null = null
    let agent = w.agent
    const recent = reported !== 'done' || ctx.env.now() - (w.settledAt ?? w.startedAt ?? 0) < DONE_SHOWN_MS
    // Which workspace a dispatch ran in, and whether it waits on a person, only worker-show knows.
    if (w.ref && recent && !bot.paused) {
      const ref = w.ref
      try {
        const shown = await ctx.cached(
          `show:${bot.name}:${ref}`,
          async () => parseWorkerShow(await orcaJson(ctx.env, ['orchestration', 'worker-show', '--dispatch', ref, ...(bot.env ? ['--environment', bot.env] : [])])),
          () => reported === 'done',
          WORKER_SHOW_TTL
        )
        waitingFor = shown.waitingFor
        terminal = shown.terminal
        if (waitingFor && state === 'running') state = 'waiting'
        const wt = shown.workspaceId ? byId.get(shown.workspaceId) : undefined
        repo = wt?.repo || null
        branch = wt?.branch ?? null
        // The work list names a workspace by its display name; `workspace.open` needs the id.
        workspace = wt?.rawId ?? workspace
        place = wt?.name || place
        stateAt = terminal ? (agentOf.get(terminal)?.since ?? null) : null
        // Some dispatches name no agent; the terminal's own agent record still can.
        agent = agent ?? (terminal ? (agentOf.get(terminal)?.agentType ?? null) : null)
      } catch {
        unlocated++
      }
    }
    const finishedAt = reported === 'done' ? (w.settledAt ?? stateAt) : null
    return {
      ref: w.ref, title: w.title, agent, role: roleOf(w.title), state, waitingFor, rawState: w.state, startedAt: w.startedAt, finishedAt, stateAt,
      workspace, place, terminal, repo, branch, pr: await withPrStatus(ctx, w.prRef, warnings)
    }
  }

  const botRefs = new Set<string>()
  const treeBots: TreeBot[] = await Promise.all(
    loaded.map(async ({ bot, items, work }) => {
      for (const w of work) if (w.ref) botRefs.add(w.ref)
      const home = byEnv.get(bot.env)?.find((w) => w.botHome && w.bot === bot.name) ?? null
      const byRef = new Map(work.filter((w) => w.ref).map((w) => [w.ref as string, w]))
      const linked = new Set<string>()
      const treeItems: TreeItem[] = await Promise.all(
        items.rows.map(async (item) => {
          const workers = await Promise.all(
            item.workers.map((lw) => {
              if (lw.ref) linked.add(lw.ref)
              const listed = lw.ref ? byRef.get(lw.ref) : undefined
              return tree(bot, { ...lw, agent: lw.agent ?? listed?.agent ?? null, prRef: lw.prRef ?? listed?.prRef ?? null, place: listed?.workspace ?? null }, null)
            })
          )
          return { number: item.number, title: item.title, status: item.status, stale: item.stale, lastActivityAt: item.lastActivityAt, asking: item.asking, prs: item.prs, workers }
        })
      )
      if (items.truncated) warnings.push(`${bot.name}：item 超過 ${MAX_PAGES} 頁，只顯示前 ${MAX_PAGES} 頁`)
      const sorted = treeItems.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      // A bot's conversation is titled in its chat, renamed or not. A paused bot's chats are not read; a chat
      // that failed to load is reported by the handoffs, so either falls back to the title worktree ps gives.
      const chats = bot.paused || !home?.sessions.length ? new Map<string, string | null>() : await chatsOf(ctx, bot).catch(() => new Map<string, string | null>())
      const sessions = (home?.sessions ?? [])
        .sort((a, b) => (b.since ?? 0) - (a.since ?? 0))
        .map((x) => ({ id: x.id, title: chats.get(x.id) ?? x.title, agent: x.agent, state: sessionState(x.state), stateAt: x.since }))
      // The work list names the dispatching chat by its title only, so a worker goes under the first open chat of
      // that title; one whose chat is closed stays on the bot.
      const groups = new Map<string, ParsedWorker[]>()
      for (const w of work.filter((w) => !w.ref || !linked.has(w.ref)).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))) {
        const key = sessions.find((s) => s.title === w.source)?.id ?? ''
        groups.set(key, [...(groups.get(key) ?? []), w])
      }
      const treeOf = (key: string): Promise<TreeWorker[]> =>
        Promise.all((groups.get(key) ?? []).slice(0, LOOSE_WORKERS_SHOWN).map((w) => tree(bot, { ...w, settledAt: null, place: w.workspace }, null)))
      const loose = await treeOf('')
      // An item goes under the open chat that dispatched its first worker; one with none stays on the bot.
      const tabOf = (item: ItemRow): string =>
        item.workers.map((lw) => sessions.find((s) => lw.ref && s.title === byRef.get(lw.ref)?.source)?.id).find((id) => id !== undefined) ?? ''
      const placed = new Map(items.rows.map((row) => [row.number, tabOf(row)]))
      const tabs = await Promise.all(sessions.map(async (s) => ({ ...s, items: sorted.filter((i) => placed.get(i.number) === s.id), workers: await treeOf(s.id) })))
      return {
        name: bot.name, agent: bot.agent, host: bot.host, env: bot.env, paused: bot.paused, unreadable: false,
        home: home?.rawId ?? null,
        unreadAt: home?.unread ? home.lastActivityAt : null,
        lastActivityAt: Math.max(home?.lastActivityAt ?? 0, sorted[0]?.lastActivityAt ?? 0),
        items: sorted.filter((i) => placed.get(i.number) === ''), loose,
        sessions: tabs
      }
    })
  )

  const { workspaces, unreadWorkspaces } = await workspaceLines(ctx, byEnv.get(null) ?? [], byId, botRefs, tree, warnings)
  if (unlocated > 0) warnings.push(`${unlocated} 個 worker 的 workspace 讀不到`)
  const missing: TreeBot[] = unreadable.map((b) => ({
    name: b.name, agent: b.agent, host: b.host, env: b.env, paused: b.paused, unreadable: true, home: null, unreadAt: null, lastActivityAt: 0, items: [], loose: [], sessions: []
  }))
  return {
    roster: bots.map((b) => b.name),
    bots: [...treeBots, ...missing],
    workspaces,
    unreadWorkspaces,
    handoffs: await loadHandoffs(ctx, bots, warnings),
    warnings: [...new Set(warnings)]
  }
}

/**
 * The roots without a bot: each conversation the person opened that Orca still lists, with the workers it dispatched,
 * and the workspaces that only wait on a reply. A worker whose conversation is not listed belongs to the parent of the
 * workspace it runs in, or to that workspace when it has none.
 */
async function workspaceLines(
  ctx: Context,
  local: Worktree[],
  byId: Map<string, Worktree>,
  botRefs: Set<string>,
  tree: (bot: { name: string; env: null; paused: boolean }, w: Listed, workspace: string | null) => Promise<TreeWorker>,
  warnings: string[]
): Promise<{ workspaces: TreeWorkspace[]; unreadWorkspaces: UnreadWorkspace[] }> {
  const own = (w: Worktree | undefined): w is Worktree => w !== undefined && w.bot === null && !w.archived
  let listed: ListedWorker[] = []
  try {
    listed = parseWorkerList(await ctx.memo('worker-list', () => orcaJson(ctx.env, ['orchestration', 'worker-list', '--limit', '100'])))
  } catch (e) {
    warnings.push(`orchestration worker-list：${reason(e)}`)
  }
  // A worker's own conversation is drawn under its coordinator, not as a root.
  const workerTerminals = new Set(listed.flatMap((w) => (w.terminal ? [w.terminal] : [])))
  const lines = new Map<string, TreeWorkspace>()
  const sessionLine = new Map<string, TreeWorkspace>()
  const unreadShown = new Set<string>()
  for (const wt of local) {
    if (!own(wt) || wt.botHome) continue
    // The workspace's reply that nobody has read goes on its newest conversation only.
    const sessions = wt.sessions.filter((s) => !workerTerminals.has(s.address)).sort((a, b) => (b.since ?? 0) - (a.since ?? 0))
    sessions.forEach((s, i) => {
      const line: TreeWorkspace = {
        id: wt.rawId, name: wt.name, repo: wt.repo,
        session: { id: s.id, title: s.title, agent: s.agent, state: sessionState(s.state), stateAt: s.since },
        unreadAt: i === 0 && wt.unread ? wt.lastActivityAt : null,
        lastActivityAt: s.since ?? wt.lastActivityAt,
        loose: []
      }
      lines.set(`session:${s.id}`, line)
      sessionLine.set(s.id, line)
    })
    if (sessions.length > 0) unreadShown.add(wt.id)
  }
  const creatorOf = async (task: string | null): Promise<string | null> => {
    if (!task) return null
    try {
      // Who dispatched a task never changes.
      return await ctx.cached(`creator:${task}`, async () => parseDispatchCreator(await orcaJson(ctx.env, ['orchestration', 'dispatch-show', '--task', task])), () => true)
    } catch {
      return null
    }
  }
  const mine = listed.filter((w) => !botRefs.has(w.ref)).slice(0, MAX_WORKSPACE_WORKERS)
  await Promise.all(
    mine.map(async (w) => {
      const home = w.workspace ? byId.get(w.workspace) : undefined
      const agent = home?.agents.get(w.terminal ?? '')
      // Without a time a finished worker could never age out.
      if (!w.live && agent?.since == null) return
      const creator = sessionLine.get((await creatorOf(w.task)) ?? '')
      const fallback = home?.parent && own(byId.get(home.parent)) ? byId.get(home.parent) : home
      if (!creator && !own(fallback)) return
      const coordinatorId = creator?.id ?? (fallback as Worktree).rawId
      // An abandoned worker was fenced by its coordinator, which `outcome` still calls failed; only `state` says a worker failed.
      const worker = await tree({ name: coordinatorId, env: null, paused: false }, {
        ref: w.ref, title: '', agent: w.agent ?? agent?.agentType ?? null, state: w.state, startedAt: agent?.since ?? null, settledAt: null, prRef: null,
        place: home?.name ?? null
      }, w.workspace ? (home?.rawId ?? null) : null)
      let line = creator
      if (!line) {
        const ws = fallback as Worktree
        line = lines.get(`workspace:${ws.id}`) ?? { id: ws.rawId, name: ws.name, repo: ws.repo, session: null, unreadAt: ws.unread && !unreadShown.has(ws.id) ? ws.lastActivityAt : null, lastActivityAt: ws.lastActivityAt, loose: [] }
        lines.set(`workspace:${ws.id}`, line)
        unreadShown.add(ws.id)
      }
      line.loose.push({ ...worker, terminal: worker.terminal ?? w.terminal, repo: worker.repo ?? home?.repo ?? null, branch: worker.branch ?? home?.branch ?? null })
    })
  )
  for (const line of lines.values()) line.loose = line.loose.sort((a, b) => (b.stateAt ?? 0) - (a.stateAt ?? 0)).slice(0, LOOSE_WORKERS_SHOWN)
  const unreadWorkspaces = local
    .filter((w) => own(w) && w.unread && !w.botHome && !unreadShown.has(w.id))
    .map((w) => ({ id: w.rawId, name: w.name, repo: w.repo, at: w.lastActivityAt }))
  return { workspaces: [...lines.values()], unreadWorkspaces }
}

const sessionState = (raw: string): TreeSession['state'] => (raw === 'done' ? 'done' : raw === 'blocked' || raw === 'waiting' ? 'waiting' : 'running')

async function loadHandoffs(ctx: Context, bots: BotRow[], warnings: string[]): Promise<Handoff[]> {
  const botOfChat = new Map<string, string>()
  await Promise.all(
    // A paused bot receives nothing, so its chats need no lookup.
    bots.filter((b) => !b.paused).map(async (bot) => {
      try {
        for (const id of (await chatsOf(ctx, bot)).keys()) botOfChat.set(id, bot.name)
      } catch (e) {
        warnings.push(`${bot.name} 的 chats：${reason(e)}`)
      }
    })
  )
  try {
    const inbox = await ctx.memo('inbox', () => orcaJson(ctx.env, ['orchestration', 'inbox', '--limit', String(INBOX_LIMIT)]))
    // The concise rows say who and whether answered; only `--full` says when.
    const sentAt = await ctx
      .memo('inbox-full', async () => parseSentAt(await orcaJson(ctx.env, ['orchestration', 'inbox', '--limit', String(INBOX_LIMIT), '--full'])))
      .catch(() => new Map<string, number>())
    const handoffs = parseHandoffs(inbox, botOfChat, new Set(bots.map((b) => b.name)), sentAt)
    // A full inbox is normal; it matters only when the read window left too few handoffs to fill the list.
    if (countMessages(inbox) >= INBOX_LIMIT && handoffs.length < HANDOFFS_SHOWN) {
      warnings.push(`orchestration inbox 只讀最近 ${INBOX_LIMIT} 封，更早的 handoff 不在內`)
    }
    return handoffs.slice(0, HANDOFFS_SHOWN)
  } catch (e) {
    warnings.push(`orchestration inbox：${reason(e)}`)
    return []
  }
}

// ---- memory ---------------------------------------------------------------------------------

const DAY = 24 * 3600 * 1000

const isSnapshots = (v: unknown): v is Snapshot[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'object' && s !== null && typeof s.at === 'number' && typeof s.files === 'object' && s.files !== null && Object.values(s.files).every((t) => typeof t === 'string' || t === null))

/** The workspace that holds `path` (the deepest when several do), with the path inside it: `editor.open` takes nothing else. */
function workspaceOf(path: string, local: Worktree[]): { workspace: string; path: string } | null {
  const at = path.replace(/\\/g, '/')
  const root = (w: Worktree): string => w.path.replace(/\/$/, '')
  const holders = local
    .filter((w) => !w.archived && w.path !== '' && at.toLowerCase().startsWith(`${root(w).toLowerCase()}/`))
    .sort((a, b) => b.path.length - a.path.length)
  const holder = holders[0]
  return holder ? { workspace: holder.rawId, path: at.slice(root(holder).length + 1) } : null
}

export async function loadMemory(ctx: Context): Promise<MemoryData> {
  const now = ctx.env.now()
  const warnings: string[] = []
  const bots = (await getBots(ctx)).filter((b) => b.env === null)
  const local = (await readWorktrees(ctx, bots, warnings)).byEnv.get(null) ?? []
  type Source = { bot: string | null; root: string; keep: (path: string) => boolean; skipDir: (path: string) => boolean }
  const sharedRoot = await ctx.env.sharedMemoryRoot()
  const sources: Source[] = [
    ...bots.flatMap((b): Source[] => {
      const home = local.find((w) => w.botHome && w.bot === b.name)
      return home ? [{ bot: b.name, root: home.path, keep: (p) => p === 'MEMORY.md' || p.startsWith('memory/'), skipDir: (p) => p.split('/')[0] !== 'memory' }] : []
    }),
    // The shared folder's history, reports and injection log are not memory itself.
    ...(sharedRoot === '' ? [] : [{ bot: null, root: sharedRoot, keep: () => true, skipDir: (p: string) => /(^|\/)(history|reports|_injection-log)$/.test(p) }])
  ]
  const current: Record<string, string> = {}
  const meta = new Map<string, { bot: string | null; file: string; abs: string; mtime: number }>()
  for (const src of sources) {
    for (const f of await ctx.env.readMarkdown(src.root, src.skipDir)) {
      if (!src.keep(f.path)) continue
      const key = `${src.bot ?? ''}::${f.path}`
      current[key] = f.text
      meta.set(key, { bot: src.bot, file: f.path, abs: `${src.root}/${f.path}`, mtime: f.mtime })
    }
  }
  const stored = await ctx.env.loadSnapshots()
  const known = isSnapshots(stored) ? stored : []
  const snapshots = nextSnapshots(known, current, now)
  if (snapshots.length !== known.length || snapshots.at(-1)?.at !== known.at(-1)?.at) await ctx.env.saveSnapshots(snapshots)
  const before = baselineOf(snapshots, now) ?? {}

  const files: MemoryFile[] = []
  for (const key of new Set([...Object.keys(current), ...Object.keys(before)])) {
    const m = meta.get(key)
    const changedAt = m?.mtime ?? now
    if (changedAt < now - DAY) continue
    const changes = diffEntries(before[key] ?? null, key in current ? current[key] : null)
    if (changes.length === 0) continue
    const [bot, ...rest] = key.split('::')
    const file = m?.file ?? rest.join('::')
    files.push({ bot: m ? m.bot : bot || null, file, open: m ? workspaceOf(m.abs, local) : null, changedAt, changes })
  }
  return { files: files.sort((a, b) => b.changedAt - a.changedAt) }
}

export type Loaders = { [S in keyof SectionData]: (ctx: Context) => Promise<SectionData[S]> }
export const LOADERS: Loaders = {
  automations: loadAutomations,
  quota: loadQuota,
  dispatch: loadDispatch,
  memory: loadMemory
}
