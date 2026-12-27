import { OBSERVE, type DiagnosticCode } from 'solid-js'
import { attribution } from 'solid-js/attribution'

const feedbackCodes = new Set<DiagnosticCode>([
  'SILENT_HOLD',
  'ASYNC_WATERFALL',
  'EFFECT_RELAY_TEAR',
  'EFFECT_WRITES_OWN_SOURCE'
])

/** A scoped native engine hold; callers release only their own capture. */
export function captureSolidAttribution() {
  if (!OBSERVE) throw new Error('Solid attribution requires the development or observe runtime.')
  const capture = OBSERVE.diagnostics.capture()
  const release = attribution.enable({
    log: false,
    values: 'none',
    checks: false,
    holds: { infoMs: 0, warnMs: Number.POSITIVE_INFINITY },
    waterfalls: { minFlightMs: 0 },
    longHolds: false
  })
  return {
    findings: () => capture.events.filter(event => feedbackCodes.has(event.code)),
    history: attribution.history,
    stop() {
      capture.stop()
      release()
    }
  }
}
