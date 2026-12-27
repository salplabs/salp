import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { temporary } from './temporary.mjs'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { estimates, thresholdFailures } from './compare-criterion.mjs'
import { updateState } from './performance-stability.mjs'
import { run } from './performance.mjs'

test('thresholds are maximum ratios, with the strictest applicable limit', () => {
  const root = temporary('salp-performance-test-'),
    base = join(root, 'base'),
    current = join(root, 'current')
  for (const [directory, value] of [
    [base, 100],
    [current, 50]
  ]) {
    mkdirSync(join(directory, 'warm'), { recursive: true })
    writeFileSync(
      join(directory, 'warm/estimates.json'),
      JSON.stringify({ mean: { point_estimate: value } })
    )
  }
  assert.equal(estimates(base).warm, 100)
  assert.equal(estimates(current).warm, 50)
  assert.deepEqual(thresholdFailures({ warm: 100 }, { warm: 50 }, [['warm', 0.5]]), [])
  assert.deepEqual(thresholdFailures({ warm: 100 }, { warm: 60 }, [['warm', 0.5]]), [['warm', 0.6]])
  assert.deepEqual(thresholdFailures({ warm: 100 }, { warm: 110 }, [['warm', 1.2]], 1.05), [
    ['warm', 1.1]
  ])
  assert.deepEqual(estimates(join(root, 'missing')), {})
})
test('stability promotes three consecutive passes and resets after failure', () => {
  const path = join(temporary('salp-performance-test-'), 'state.json')
  assert.equal(updateState(path, 0), false)
  assert.equal(updateState(path, 0), false)
  assert.equal(updateState(path, 0), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).consecutive_passes, 3)
  assert.equal(updateState(path, 1), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).consecutive_passes, 0)
  assert.equal(updateState(path, 1), false)
  assert.equal(updateState(path, 1, 3, true), true)
})
test('performance children capture failures and terminate after a deadline', async () => {
  assert.equal(
    (await run(process.execPath, ['-e', 'process.stdout.write("ready")'])).stdout,
    'ready'
  )
  await assert.rejects(run(process.execPath, ['-e', 'process.exit(7)']), /exited 7/)
  await assert.rejects(
    run(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeout: 100 }),
    /timed out/
  )
})
test('Criterion usage and malformed thresholds exit two, distinct from regressions', () => {
  const script = fileURLToPath(new URL('./compare-criterion.mjs', import.meta.url))
  for (const args of [
    [],
    ['base', 'current', '--threshold', 'warm/:invalid'],
    ['base', 'current', '--threshold', 'warm/:']
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /Usage|Invalid threshold/)
  }
})
