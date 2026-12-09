import { assert, test } from 'orca/testing'
import { fakeEnv, NOW } from '../test/support'
import { createOverview } from './overview'
import { summarize } from './status'
import { buildView } from './view'

test('status bar: plain name when quiet, count and tone when something needs attention', async () => {
  const overview = createOverview(fakeEnv())
  assert.equal(summarize(buildView(overview.snapshot(), NOW)).text, '墨嵐')
  await overview.refresh()
  const bar = summarize(buildView(overview.snapshot(), NOW))
  // The fixtures include a codex account at 100% of its monthly quota, which is the danger tone.
  assert.match(bar.text, /^墨嵐 \d+$/)
  assert.equal(bar.tone, 'danger')
  assert.match(bar.tooltip, /額度/)
})
