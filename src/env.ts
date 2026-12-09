// The only file that touches the machine: child processes.
import { execFile } from 'node:child_process'
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

export type Tool = 'orca' | 'agent-quota' | 'gh'
/** `code` is the exit code, or null when the process never ran or was killed. */
export type RunResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean }

/** A markdown file under a memory root: `path` is relative to it, with forward slashes. */
export type MarkdownFile = { path: string; text: string; mtime: number }

export type Env = {
  run(tool: Tool, args: string[], timeoutMs: number): Promise<RunResult>
  /** Every `.md` under `root` outside the folders `skipDir` names (by path relative to root); [] when root is absent. */
  readMarkdown(root: string, skipDir: (path: string) => boolean): Promise<MarkdownFile[]>
  /** The memory snapshots saved earlier; null when there are none or the file cannot be read. */
  loadSnapshots(): Promise<unknown>
  saveSnapshots(snapshots: unknown): Promise<void>
  now(): number
  /** The shared memory folder the person set in the plugin's settings; '' when none is set. */
  sharedMemoryRoot(): Promise<string>
}

// The worker runs inside Orca's own Electron binary as a plain Node process; a child that inherits this
// flag would run as Node too, and `orca.exe` would then try to load its arguments as a script.
const childEnv = (): NodeJS.ProcessEnv => {
  const { ELECTRON_RUN_AS_NODE: _flag, ...rest } = process.env
  return rest
}

// Node cannot spawn the .cmd shims on Windows, so name the executables. Windows also searches the
// running program's own folder first, where Orca's `Orca.exe` would answer to `orca.exe`; so look the
// tool up on PATH ourselves and skip that folder.
const exeName = (tool: Tool): string => (process.platform === 'win32' ? `${tool}.exe` : tool)

const resolved = new Map<Tool, Promise<string>>()
/** The tool's absolute path on PATH; rejects when there is none, so nothing falls back to a bare name. */
function resolveTool(tool: Tool): Promise<string> {
  let found = resolved.get(tool)
  if (!found) {
    found = (async () => {
      const own = dirname(process.execPath).toLowerCase()
      for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
        // A relative entry would resolve against the worker's cwd.
        if (!isAbsolute(dir) || dir.toLowerCase() === own) continue
        const candidate = join(dir, exeName(tool))
        try {
          await access(candidate)
          return candidate
        } catch {
          // Not in this folder.
        }
      }
      throw new Error(`找不到 ${tool}`)
    })()
    resolved.set(tool, found)
    // A tool installed later, or a fixed PATH, must be found without restarting the worker.
    found.catch(() => resolved.get(tool) === found && resolved.delete(tool))
  }
  return found
}

/** At most this many child processes at once; a refresh would otherwise start dozens together. */
const MAX_PARALLEL = 4
let running = 0
const waiting: (() => void)[] = []
async function slot<T>(job: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((go) => waiting.push(go))
  running++
  try {
    return await job()
  } finally {
    running--
    waiting.shift()?.()
  }
}

/** execFile's timeout stops only the direct child; the launcher may have started others, so kill the tree. */
function runChild(file: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    let timedOut = false
    const child = execFile(
      file,
      args,
      { maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8', env: childEnv() },
      (error, stdout, stderr) => {
        clearTimeout(timer)
        const failure = error as NodeJS.ErrnoException | null
        resolve({
          code: failure === null ? 0 : typeof failure.code === 'number' ? failure.code : null,
          stdout,
          stderr: failure && typeof failure.code !== 'number' ? `${stderr}${failure.message}` : stderr,
          timedOut
        })
      }
    )
    const timer = setTimeout(() => {
      timedOut = true
      if (process.platform === 'win32' && child.pid) {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined)
      } else {
        child.kill('SIGKILL')
      }
    }, timeoutMs)
  })
}

async function readMarkdown(root: string, skipDir: (path: string) => boolean): Promise<MarkdownFile[]> {
  const found: MarkdownFile[] = []
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(join(root, dir), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const path = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isDirectory()) {
        if (!skipDir(path)) await walk(join(dir, e.name), path)
      } else if (e.isFile() && e.name.endsWith('.md')) {
        try {
          const file = join(root, dir, e.name)
          found.push({ path, text: await readFile(file, 'utf8'), mtime: (await stat(file)).mtimeMs })
        } catch {
          // Gone between listing and reading.
        }
      }
    }
  }
  await walk('', '')
  return found
}

// The only file this plugin writes: Orca's data folder for plugins, in a folder of its own, away from the
// memory folders and the bots' homes. Orca hands a trusted worker the data root as ORCA_USER_DATA_PATH.
const snapshotFile = (): string => {
  const root = process.env.ORCA_USER_DATA_PATH
  if (!root) throw new Error('找不到 Orca 的資料夾（ORCA_USER_DATA_PATH）')
  return join(root, 'plugins-data', 'ink-mist-overview', 'memory-snapshots.json')
}

async function loadSnapshots(): Promise<unknown> {
  try {
    return JSON.parse(await readFile(snapshotFile(), 'utf8'))
  } catch {
    return null
  }
}

async function saveSnapshots(snapshots: unknown): Promise<void> {
  const file = snapshotFile()
  await mkdir(dirname(file), { recursive: true })
  // Written beside and renamed, so a crash never leaves half a snapshot behind.
  await writeFile(`${file}.tmp`, JSON.stringify(snapshots), 'utf8')
  await rename(`${file}.tmp`, file)
}

export function createEnv(sharedMemoryRoot: () => Promise<string>): Env {
  return {
    sharedMemoryRoot,
    readMarkdown,
    loadSnapshots,
    saveSnapshots,
    run: (tool, args, timeoutMs) =>
      slot(async () => {
        try {
          return await runChild(await resolveTool(tool), args, timeoutMs)
        } catch (e) {
          return { code: null, stdout: '', stderr: e instanceof Error ? e.message : String(e), timedOut: false }
        }
      }),
    now: () => Date.now()
  }
}
