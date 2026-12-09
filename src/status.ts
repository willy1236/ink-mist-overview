import type { ViewModel } from './view'

export type StatusBar = { text: string; tone: 'neutral' | 'warning' | 'danger'; tooltip: string }

/** `墨嵐` plus what the panel's 等你 and 異常 tiles count; the tooltip reads all three tiles. Quota is the panel's to show. */
export function summarize(view: ViewModel): StatusBar {
  const { wait, bad, run } = view.counts
  const n = wait + bad
  return {
    text: n > 0 ? `墨嵐 ${n}` : '墨嵐',
    tone: bad > 0 ? 'danger' : wait > 0 ? 'warning' : 'neutral',
    tooltip: `等你 ${wait} · 異常 ${bad} · 執行中 ${run}`
  }
}
