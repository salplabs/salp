import { afterAll } from 'vitest'

// Node's Web Storage globals can shadow JSDOM's per-window storage (Node 26
// exposes localStorage as undefined without --localstorage-file). Browser tests
// must use their own window's storage, never Node's process-level storage.
const jsdom = (
  globalThis as typeof globalThis & {
    jsdom?: { window: Pick<Window, 'localStorage' | 'sessionStorage'> }
  }
).jsdom

if (jsdom) {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      get: () => jsdom.window[name]
    })
    afterAll(() => {
      if (original) Object.defineProperty(globalThis, name, original)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
} else {
  // Reading Node's own one gives undefined, too, but also prints a warning.
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: undefined
  })
}
