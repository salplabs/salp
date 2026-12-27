import { afterEach, expect, it } from 'vite-plus/test'
import { isPageUnloading, markPageUnloading, resetPageUnloadingForTests } from './pageLifecycle'

afterEach(resetPageUnloadingForTests)

it('reports unloading only after the page is marked', () => {
  expect(isPageUnloading()).toBe(false)
  markPageUnloading()
  expect(isPageUnloading()).toBe(true)
})
