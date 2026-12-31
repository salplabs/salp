export const round = value => value.toFixed(value < 100 ? 1 : 0)

export function report(label, value, limit, unit) {
  if (value === undefined) return ''
  const measured = label.padEnd(9) + round(value).padStart(6)
  if (limit === undefined) return `${measured} ${unit} (no limit)`
  if (value > limit) process.exitCode = 1
  return `${measured} of ${limit} ${unit}${value > limit ? ' TOO MUCH' : ''}`
}
