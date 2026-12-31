import { expect, test, vi } from 'vite-plus/test'
import { run } from './commands.mjs'
import { prepareResources } from './prepare-resources.mjs'

vi.mock('../../../.github/scripts/fetch-crates.mjs', () => ({ fetchCrates: vi.fn() }))
vi.mock('./commands.mjs', () => ({ ROOT: '/salp', isMain: () => false, run: vi.fn() }))

test('a new checkout gets the data before the agent host collects its licenses', () => {
  prepareResources()
  const steps = run.mock.calls.map(([, [step]]) => step)
  expect(steps).toEqual(['bedrock-data', 'packages/agent-host/scripts/package.mjs'])
})
