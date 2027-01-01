import { OBSERVE } from 'solid-js'
import { afterAll, afterEach } from 'vite-plus/test'

/** A warning of Solid fails the test that causes it. */
const warnings: { code: string; error: Error }[] = []

OBSERVE?.diagnostics.subscribe(({ code, severity, message, ownerPath, loc }) => {
  // Solid itself is not sure about these and doesn't print them.
  if (severity === 'info') return
  const place = [ownerPath?.join(' › '), loc].filter(Boolean).join('\n  at ')
  // Made here, the error has the stack of the read or write that Solid warns about.
  warnings.push({ code, error: new Error(place ? `${message}\n  in ${place}` : message) })
})

/** For a test that causes warnings on purpose: their codes. They no longer fail it. */
export const takeSolidWarnings = () => warnings.splice(0).map(({ code }) => code)

function failOnWarnings() {
  const [first, ...others] = warnings.splice(0)
  if (!first) return
  if (others.length) first.error.message += `\n\nSolid reported ${others.length} more warnings.`
  throw first.error
}
afterEach(failOnWarnings)
// For those that come after the last test, such as when its components are disposed.
afterAll(failOnWarnings)
