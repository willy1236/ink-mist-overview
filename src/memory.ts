// What changed in the memory files: neither memory folder is under git, so the worker keeps snapshots of the
// files (hourly, and only the files that changed since the last one) and compares the files now with how they
// stood a day ago. Pure.
import type { MemoryChange } from './model'

const HOUR = 3600 * 1000
const DAY = 24 * HOUR

/** The files that changed at one moment, by `<source>::<path>`: their text, or null once deleted. The first holds them all. */
export type Snapshot = { at: number; files: Record<string, string | null> }
export type Files = Record<string, string>

/** The files as they stood at `at`: every snapshot up to then laid over one another. */
function stateAt(snapshots: Snapshot[], at: number): Files {
  const state: Files = {}
  for (const s of [...snapshots].sort((a, b) => a.at - b.at)) {
    if (s.at > at) break
    for (const [key, text] of Object.entries(s.files)) {
      if (text === null) delete state[key]
      else state[key] = text
    }
  }
  return state
}

/** The files a day ago; as they were in the first snapshot until one is a day old. Null before any exists. */
export function baselineOf(snapshots: Snapshot[], now: number): Files | null {
  if (snapshots.length === 0) return null
  const first = Math.min(...snapshots.map((s) => s.at))
  return stateAt(snapshots, Math.max(first, now - DAY))
}

/**
 * Adds what changed since the newest snapshot once that is an hour old, and folds the ones older than two days into
 * one, so a day-old baseline always has a snapshot at or before it. Snapshots dated after `now` are not believed.
 */
export function nextSnapshots(snapshots: Snapshot[], current: Files, now: number): Snapshot[] {
  const known = snapshots.filter((s) => s.at <= now)
  const newest = known.reduce((a, s) => Math.max(a, s.at), -Infinity)
  let all = known
  if (known.length === 0) {
    all = [{ at: now, files: current }]
  } else if (now - newest >= HOUR) {
    const last = stateAt(known, now)
    const delta: Snapshot['files'] = {}
    for (const [key, text] of Object.entries(current)) if (last[key] !== text) delta[key] = text
    for (const key of Object.keys(last)) if (!(key in current)) delta[key] = null
    if (Object.keys(delta).length > 0) all = [...known, { at: now, files: delta }]
  }
  const old = all.filter((s) => s.at < now - 2 * DAY)
  if (old.length < 2) return all
  const cut = Math.max(...old.map((s) => s.at))
  return [{ at: cut, files: stateAt(all, cut) }, ...all.filter((s) => s.at > cut)]
}

type Entry = { text: string; guess: boolean }

/** A memory entry is one line; the front matter, blank lines and rules between them are not entries. */
export function entriesOf(text: string): Entry[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let from = 0
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---')
    if (end > 0) from = end + 1
  }
  const out: Entry[] = []
  for (const raw of lines.slice(from)) {
    const line = raw.trim()
    if (line === '' || /^[-*_]{3,}$/.test(line)) continue
    const body = line.replace(/^[-*]\s+/, '')
    out.push({ text: body.replace(/^\[(?:stated|inferred|ref)\]\s*/, ''), guess: /^\[inferred\]/.test(body) })
  }
  return out
}

/** Longest common subsequence of two line lists, as which lines of each it keeps. */
function common(a: string[], b: string[]): { a: boolean[]; b: boolean[] } {
  const w = b.length + 1
  const len = new Uint32Array((a.length + 1) * w)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      len[i * w + j] = a[i] === b[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1])
    }
  }
  const keepA = a.map(() => false)
  const keepB = b.map(() => false)
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      keepA[i++] = keepB[j++] = true
    } else if (len[(i + 1) * w + j] >= len[i * w + j + 1]) i++
    else j++
  }
  return { a: keepA, b: keepB }
}

/** A file's entry changes: lines gone and lines new side by side are edits, the rest are adds or deletes. */
export function diffEntries(before: string | null, after: string | null): MemoryChange[] {
  const old = entriesOf(before ?? '')
  const now = entriesOf(after ?? '')
  const kept = common(
    old.map((e) => `${e.guess}${e.text}`),
    now.map((e) => `${e.guess}${e.text}`)
  )
  const changes: MemoryChange[] = []
  let i = 0
  let j = 0
  while (i < old.length || j < now.length) {
    const gone: Entry[] = []
    const added: Entry[] = []
    while (i < old.length && !kept.a[i]) gone.push(old[i++])
    while (j < now.length && !kept.b[j]) added.push(now[j++])
    const edits = Math.min(gone.length, added.length)
    for (let k = 0; k < edits; k++) changes.push({ op: '~', text: added[k].text, guess: added[k].guess })
    for (const e of added.slice(edits)) changes.push({ op: '+', text: e.text, guess: e.guess })
    for (const e of gone.slice(edits)) changes.push({ op: '−', text: e.text, guess: e.guess })
    if (i < old.length && kept.a[i]) i++
    if (j < now.length && kept.b[j]) j++
  }
  return changes
}
