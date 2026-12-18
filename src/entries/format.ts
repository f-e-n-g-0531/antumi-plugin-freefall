import type { WindowInfo } from '../windows.js'

/** Compact one-line summaries for the listWindows command result. */
export function windowsSummary(wins: WindowInfo[]): string {
  const nl = String.fromCharCode(10)
  return wins.map((w) => oneSummary(w)).join(nl)
}

function oneSummary(w: WindowInfo): string {
  const flag = w.minimized ? ' [最小化] ' : ' '
  return w.processName + ' pid=' + String(w.pid) + flag + w.title.slice(0, 48)
}
