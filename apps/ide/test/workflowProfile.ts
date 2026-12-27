import { flush } from 'solid-js'
import { Session } from 'node:inspector'
import { whenSettled } from '../app/runtime/settled'

export const tick = async () => {
  flush()
  await Promise.resolve()
  flush()
  await whenSettled()
  flush()
}

export function connectProfiler() {
  const profiler = new Session()
  profiler.connect()
  const post = (method: string, params: object = {}) =>
    new Promise<any>((resolve, reject) =>
      profiler.post(method as never, params, (error, result) =>
        error ? reject(error) : resolve(result)
      )
    )
  return { profiler, post }
}
