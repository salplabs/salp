import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openBrowser, servePage } from '@salpland/pegea/bench'

const root = fileURLToPath(new URL('browser', import.meta.url))
await servePage(root, async url => {
  const browser = await openBrowser({ scale: 1 })
  try {
    for (const hosted of [false, true]) {
      await browser.load(url + '?host=' + hosted, '!!window.stress')
      const result = await browser.evaluate('checkEngines(' + hosted + ')')
      console.log('Three engines, then two', { hosted, result })
      assert.deepEqual(
        result,
        hosted
          ? [[3], [2]]
          : [
              [1, 1, 1],
              [1, 1]
            ]
      )
    }
    await browser.load(url + '?edit', '!!window.checkEngines')
    console.log(
      'Live text, graph, model and terrain',
      await browser.evaluate("checkEngines('edit')")
    )
    await browser.load(url + '?resident', '!!window.checkResident')
    console.log('Resident particles and gallery', await browser.evaluate('checkResident()'))
  } finally {
    await browser.close()
  }
})

if (!process.argv.includes('--engines-only')) {
  const run = shared =>
    execFileSync(
      process.execPath,
      [
        'bench/browser.mjs',
        '--stress',
        '--aa',
        '--readback',
        ...(shared ? ['--shared', '--loss'] : [])
      ],
      {
        cwd: fileURLToPath(new URL('../', import.meta.url)),
        env: { ...process.env, BACKENDS: 'gl gpu', CASES: 'combined:50000', RAW: '1' },
        encoding: 'utf8'
      }
    )
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
      .filter(run => run.stats)
  const baseline = run(false)
  const shared = run(true)
  assert.deepEqual(
    shared.map(run => run.backend),
    ['gl', 'gpu']
  )
  for (const [index, result] of shared.entries()) {
    const control = baseline[index]
    for (const key of ['backend', 'before', 'after', 'fingerprints'])
      assert.deepEqual(result[key], control[key])
    assert.equal(result.fingerprints.length, 2 * result.rows.length)
    for (const [i, row] of result.rows.entries()) {
      assert.equal(row.draws, control.rows[i].draws)
      if (result.backend === 'gpu') {
        assert.equal(control.rows[i].submissions, 2)
        assert.equal(row.submissions, 1)
      }
    }
    console.log(
      result.backend,
      'matching frames',
      result.rows.length,
      'blocking readback p95 ms',
      control.stats.ready[1],
      result.stats.ready[1]
    )
  }
}
