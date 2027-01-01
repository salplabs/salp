import { createEffect, createMemo, createSignal, flush, Loading, OBSERVE } from 'solid-js'
import { render } from '@solidjs/testing-library'
import { describe, expect, it, vi } from 'vitest'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { captureSolidAttribution } from '../../test/solidAttribution'
import { takeSolidWarnings } from '../../../../packages/ui/test/solidWarnings'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => {
    resolve = accept
  })
  return { promise, resolve }
}

/** Known-bad fixtures prove the opt-in checks actually observe native graph facts. */
describe('native attribution canaries', () => {
  it('detects effect-relayed derived state', async () => {
    const capture = captureSolidAttribution(),
      scope = createLifetime()
    const values = scope.run(() => {
      const [source, setSource] = createSignal(0),
        [copy, setCopy] = createSignal(0)
      createEffect(source, value => {
        setCopy(value)
      })
      createEffect(
        () => [source(), copy()],
        () => {}
      )
      return { setSource }
    })
    try {
      await whenSettled()
      for (const value of [1, 2, 3, 4]) {
        values.setSource(value)
        await whenSettled()
      }
      expect(capture.findings().some(event => event.code === 'EFFECT_RELAY_TEAR')).toBe(true)
      expect(takeSolidWarnings()).toEqual(['EFFECT_RELAY_TEAR'])
    } finally {
      scope.dispose()
      capture.stop()
    }
  })

  it('detects a serial async dependency chain', async () => {
    const capture = captureSolidAttribution()
    const first = deferred<string>(),
      second = deferred<string>(),
      third = deferred<string>()
    const started: string[] = []
    const view = render(() => {
      const a = createMemo(async () => {
        started.push('first')
        return first.promise
      })
      const b = createMemo(async () => {
        const input = a()
        started.push(input)
        return second.promise
      })
      const c = createMemo(async () => {
        const input = b()
        started.push(input)
        return third.promise
      })
      return (
        <Loading fallback={<p>Starting</p>}>
          <p>{c()}</p>
        </Loading>
      )
    })
    try {
      first.resolve('second')
      await vi.waitFor(() => expect(started).toContain('second'))
      second.resolve('third')
      await vi.waitFor(() => expect(started).toContain('third'))
      third.resolve('Done')
      await view.findByText('Done')
      expect(capture.findings().some(event => event.code === 'ASYNC_WATERFALL')).toBe(true)
      expect(takeSolidWarnings()).toEqual(['ASYNC_WATERFALL'])
    } finally {
      view.unmount()
      capture.stop()
    }
  })

  it('detects a held interaction with no pending feedback', async () => {
    const capture = captureSolidAttribution(),
      pending = deferred<string>()
    let select!: () => void
    const view = render(() => {
      const [id, setId] = createSignal(0)
      const value = createMemo(() => (id() ? pending.promise : Promise.resolve('Old')))
      select = () => {
        setId(1)
      }
      return (
        <Loading fallback={<p>Starting</p>}>
          <p>
            {id()}:{value()}
          </p>
        </Loading>
      )
    })
    try {
      await view.findByText('0:Old')
      OBSERVE!.attribution.withInteraction({ type: 'click', target: 'button#select' }, select)
      flush()
      expect(view.queryByText('0:Old')).not.toBeNull()
      pending.resolve('New')
      await view.findByText('1:New')
      expect(capture.findings().some(event => event.code === 'SILENT_HOLD')).toBe(true)
    } finally {
      view.unmount()
      capture.stop()
    }
  })
})
