/**
 * The deferred half of a split engine (`scripts/split.mjs`).
 *
 * The primary module imports a placeholder for every deferred function it can
 * call. The first placeholder called instantiates the deferred module, which
 * overwrites the placeholders in the shared function table, and then runs the
 * real function. WASM cannot wait for a promise there, so the module comes from
 * `provide` or a synchronous request, which browsers allow in workers.
 */
export function createDeferredEngine({ url, table, primary, imports }) {
  let module
  let loaded = false

  function load() {
    if (loaded) return
    try {
      module ??= new WebAssembly.Module(readSync(url))
      new WebAssembly.Instance(module, { ...imports(), primary: primary() })
    } catch (error) {
      // The exception leaves the engine's locks held, so it is over, like after a
      // panic: let the page replace this worker (see `salp_wasm`'s panic hook).
      globalThis.salpReportPanic?.(`The rest of the engine could not load: ${error.message}`)
      throw error
    }
    loaded = true
    module = undefined
  }

  const placeholders = new Proxy(
    {},
    {
      get:
        (_, slot) =>
        (...args) => {
          load()
          return primary()[table].get(Number(slot))(...args)
        }
    }
  )

  return {
    placeholders,
    /** Hand over the compiled module, so that a first call needs no request. */
    provide(compiled) {
      if (!loaded) module = compiled
    }
  }
}

function readSync(url) {
  if (typeof XMLHttpRequest === 'undefined')
    return globalThis.process.getBuiltinModule('node:fs').readFileSync(new URL(url))
  const request = new XMLHttpRequest()
  request.open('GET', url, false)
  request.responseType = 'arraybuffer'
  request.send()
  if (request.status !== 200)
    throw new Error(`Deferred engine request failed (${request.status}): ${url}`)
  return request.response
}
