import type { JSX } from '@solidjs/web'

/** Editor geometry may use JavaScript property names; Solid DOM styles use CSS names. */
export function runtimeStyle(value: unknown): JSX.CSSProperties | undefined {
  if (!value || typeof value !== 'object') return undefined
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key.startsWith('--')
        ? key
        : key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`).replace(/^ms-/, '-ms-'),
      entry
    ])
  ) as JSX.CSSProperties
}
