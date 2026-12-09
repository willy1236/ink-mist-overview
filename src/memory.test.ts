import { assert, test } from 'orca/testing'
import { baselineOf, diffEntries, entriesOf, nextSnapshots, type Snapshot } from './memory'

const DAY = 24 * 3600_000

test('entries: the front matter, blank lines and rules are not entries; the bullet and its tag are stripped', () => {
  const text = '---\nname: x\nversion: 1\n---\n\n- [stated] 喜歡深模組\n- [inferred] 偏好暗色\n---\n- [ref] https://x\n普通一行\n'
  assert.deepEqual(entriesOf(text), [
    { text: '喜歡深模組', guess: false },
    { text: '偏好暗色', guess: true },
    { text: 'https://x', guess: false },
    { text: '普通一行', guess: false }
  ])
})

test('a diff reads lines new as +, lines gone as −, and a line next to one it replaced as ~', () => {
  const before = '- [stated] a\n- [stated] b\n- [stated] c\n'
  const after = '- [stated] a\n- [stated] b2\n- [stated] c\n- [inferred] d\n'
  assert.deepEqual(diffEntries(before, after), [
    { op: '~', text: 'b2', guess: false },
    { op: '+', text: 'd', guess: true }
  ])
  assert.deepEqual(diffEntries(before, '- [stated] a\n'), [
    { op: '−', text: 'b', guess: false },
    { op: '−', text: 'c', guess: false }
  ])
  assert.deepEqual(diffEntries(null, '- x\n- y\n').map((c) => c.op), ['+', '+'])
  assert.deepEqual(diffEntries('- x\n', null).map((c) => c.op), ['−'])
  assert.deepEqual(diffEntries(before, before), [])
})

test('a changed version line in the front matter is not a change', () => {
  assert.deepEqual(diffEntries('---\nversion: 1\n---\n- a\n', '---\nversion: 2\n---\n- a\n'), [])
})

test('snapshots hold only what changed; the baseline is the files as they stood a day ago, or in the first snapshot until then', () => {
  const H = 3600_000
  const now = 1_000_000_000_000
  const at = (h: number) => now - h * H
  assert.equal(baselineOf([], now), null)
  const first = nextSnapshots([], { a: 'a1', b: 'b1' }, at(50))
  assert.deepEqual(first, [{ at: at(50), files: { a: 'a1', b: 'b1' } }])
  assert.deepEqual(nextSnapshots(first, { a: 'a1', b: 'b1' }, at(49.5)), first, 'less than an hour on')
  assert.deepEqual(nextSnapshots(first, { a: 'a1', b: 'b1' }, at(40)), first, 'nothing changed, nothing stored')
  const second = nextSnapshots(first, { a: 'a2', b: 'b1', c: 'c1' }, at(30))
  assert.deepEqual(second[1], { at: at(30), files: { a: 'a2', c: 'c1' } })
  const third = nextSnapshots(second, { a: 'a2', c: 'c1' }, at(10))
  assert.deepEqual(third[2], { at: at(10), files: { b: null } })
  // A day ago (at(24)) the files were as after the second snapshot; later changes are not in it.
  assert.deepEqual(baselineOf(third, now), { a: 'a2', b: 'b1', c: 'c1' })
  assert.deepEqual(baselineOf(third, at(20)), { a: 'a1', b: 'b1' }, 'a day before at(20) is at(44): the first snapshot')
  assert.deepEqual(baselineOf(first, now), { a: 'a1', b: 'b1' }, 'a lone snapshot is its own baseline')
})

test('snapshots older than two days fold into one, and one dated in the future is not believed', () => {
  const H = 3600_000
  const now = 1_000_000_000_000
  const snaps: Snapshot[] = [
    { at: now - 100 * H, files: { a: '1' } },
    { at: now - 70 * H, files: { a: '2', b: 'x' } },
    { at: now - 30 * H, files: { c: 'y' } }
  ]
  const next = nextSnapshots(snaps, { a: '2', b: 'x', c: 'y' }, now)
  assert.deepEqual(next, [{ at: now - 70 * H, files: { a: '2', b: 'x' } }, { at: now - 30 * H, files: { c: 'y' } }])
  assert.deepEqual(baselineOf(next, now), { a: '2', b: 'x', c: 'y' })
  const forged = nextSnapshots([{ at: now + 5 * H, files: { a: 'fake' } }], { a: 'real' }, now)
  assert.deepEqual(forged, [{ at: now, files: { a: 'real' } }])
})
