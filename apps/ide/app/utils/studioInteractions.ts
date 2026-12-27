/** Shared navigation and precision rules; studios adapt their own data formats. */
export function adjacentStudioTime(
  times: readonly number[],
  focus: number,
  direction: 'previous' | 'next'
): number | null {
  const sorted = [...new Set(times.filter(Number.isFinite))].sort((a, b) => a - b)
  if (!sorted.length) return null
  return direction === 'previous'
    ? ([...sorted].reverse().find(time => time < focus - 1e-6) ?? sorted.at(-1)!)
    : (sorted.find(time => time > focus + 1e-6) ?? sorted[0]!)
}
export function studioPrecision(event: { shiftKey: boolean; altKey: boolean }): number {
  return event.shiftKey ? 10 : event.altKey ? 0.1 : 1
}
export function studioGraphNudge(event: {
  key: string
  shiftKey: boolean
  altKey: boolean
}): { axis: 'time' | 'value'; delta: number } | null {
  const scale = studioPrecision(event)
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
    return { axis: 'time', delta: (event.key === 'ArrowLeft' ? -0.01 : 0.01) * scale }
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown')
    return { axis: 'value', delta: (event.key === 'ArrowUp' ? 0.1 : -0.1) * scale }
  return null
}
export function studioLiteralNumber(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const text = String(value).trim()
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null
  const number = Number(text)
  return Number.isFinite(number) ? number : null
}
