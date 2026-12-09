import { assert, test } from 'orca/testing'
import { fakeEnv, NOW } from '../test/support'
import { createOverview } from './overview'
import { summarize } from './status'
import { buildView } from './view'

test('status bar: the panel’s 等你 and 異常 tiles, never quota', async () => {
  const overview = createOverview(fakeEnv())
  assert.equal(summarize(buildView(overview.snapshot(), NOW)).text, '墨嵐')
  await overview.refresh()
  const v = buildView(overview.snapshot(), NOW)
  const bar = summarize(v)
  const n = v.counts.wait + v.counts.bad
  assert.equal(bar.text, n > 0 ? `墨嵐 ${n}` : '墨嵐')
  assert.equal(bar.tooltip, `等你 ${v.counts.wait} · 異常 ${v.counts.bad} · 執行中 ${v.counts.run}`)
  // The fixtures hold a codex account at 100% of its monthly quota; that alone makes nothing red here.
  const quiet = summarize({ ...v, counts: { wait: 0, bad: 0, run: 1 } })
  assert.deepEqual([quiet.text, quiet.tone], ['墨嵐', 'neutral'])
})
