import type { ViewModel } from './view'

export type StatusBar = { text: string; tone: 'neutral' | 'warning' | 'danger'; tooltip: string }

/** `墨嵐` plus the number of things asking for attention; the tooltip names the first two. */
export function summarize(view: ViewModel): StatusBar {
  const rows = view.attention
  return {
    text: rows.length > 0 ? `墨嵐 ${rows.length}` : '墨嵐',
    tone: rows.some((r) => r.tone === 'danger') ? 'danger' : rows.length > 0 ? 'warning' : 'neutral',
    tooltip: rows.slice(0, 2).map((r) => r.text).join('\n') || '沒有要處理的事'
  }
}
