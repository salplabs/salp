import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { isOutage, lastLines } from './rerun.mjs'

const passed = { name: 'Desktop', conclusion: 'success' }
const noRunner = {
  name: 'Rust, test (macos-latest)',
  conclusion: 'cancelled',
  annotations: [
    'The job was not acquired by Runner of type hosted even after multiple attempts',
    'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.'
  ]
}
const offline = {
  name: 'Package CLI and desktop (darwin-aarch64)',
  conclusion: 'failure',
  annotations: ['Process completed with exit code 1.'],
  log: "fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com\n##[error]Process completed with exit code 1."
}
const broken = {
  name: 'Rust, test (windows-latest)',
  conclusion: 'failure',
  annotations: ['Process completed with exit code 1.'],
  log: 'test result: FAILED. 10 passed; 1 failed\n##[error]Process completed with exit code 1.'
}
const summary = { ...broken, name: 'CI passed' }
const outage = (...jobs) =>
  isOutage(jobs, { annotations: async job => job.annotations ?? [], log: async job => job.log })

test('only runs that failed without a runner or network are restarted', async () => {
  assert.equal(await outage(passed, noRunner, offline, summary), true)
  assert.equal(await outage(passed, noRunner, broken, summary), false)
  assert.equal(await outage(passed), false)
  // A newer push or a person stopped it.
  const stopped = {
    name: 'Engines',
    conclusion: 'cancelled',
    annotations: ['The run was canceled']
  }
  assert.equal(await outage(noRunner, stopped), false)
})

test('a network problem that a retry solved is not the cause of a later failure', () => {
  const later = Array.from({ length: 100 }, (_, line) => `line ${line}`).join('\n')
  const log = `##[error]Unable to make request: ETIMEDOUT\n${later}\n##[error]Failed\nCleaning up`
  assert.doesNotMatch(lastLines(log), /ETIMEDOUT|Cleaning/)
  assert.match(lastLines(log), /line 99\n##\[error\]Failed$/)
})
