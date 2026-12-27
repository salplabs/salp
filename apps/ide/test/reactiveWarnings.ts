import { expect } from 'vitest'

export function expectNoReactiveWarnings(capture: { events: readonly { code: string }[] }) {
  expect(
    capture.events.filter(event =>
      /STRICT_READ_UNTRACKED|REACTIVE_WRITE|PRIMITIVE_IN/.test(event.code)
    )
  ).toEqual([])
}
