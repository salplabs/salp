export type Json = Record<string, unknown>
export function object(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {}
}
export function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}
