import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import { compareBranches } from './compare-branches.mjs'
import { run } from './performance.mjs'

async function fixture(t, hasWorkspace = true, benchmarks = ['warm_full_plain-250']) {
  const root = mkdtempSync(join(tmpdir(), 'salp-branch-bench-test-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  await run('git', ['init', '-q', '-b', 'main'], { cwd: root })
  await run('git', ['config', 'user.name', 'Salp fixture'], { cwd: root })
  await run('git', ['config', 'user.email', 'test@example.invalid'], { cwd: root })
  writeFileSync(join(root, 'README'), 'fixture')
  const version = value =>
    writeFileSync(join(root, 'Cargo.toml'), '[workspace.package]\nversion = "' + value + '"\n')
  if (hasWorkspace) version('0.1.0')
  await run('git', ['add', '.'], { cwd: root })
  await run('git', ['commit', '-qm', 'fixture'], { cwd: root })
  version('0.2.0')
  const commands = [],
    packaged = []
  async function execute(command, args, options) {
    if (command !== 'cargo') return run(command, args, options)
    if (args[0] === 'bedrock-data') {
      assert.deepEqual(args, [
        'bedrock-data',
        '--out-dir',
        join(options.cwd, 'target/bedrock-data')
      ])
      packaged.push(options.cwd)
      return { status: 0, stdout: '', stderr: '' }
    }
    assert.equal(
      options.env.SALP_BEDROCK_DATA,
      join(
        options.cwd,
        'target/bedrock-data',
        options.cwd === root ? 'salp-bedrock-0.2.0.bin' : 'salp-bedrock-0.1.0.bin'
      )
    )
    commands.push({ args, cwd: options.cwd, target: options.env.CARGO_TARGET_DIR })
    assert.deepEqual(args.slice(-2), ['--sample-size', '10'])
    for (const benchmark of benchmarks) {
      const directory = join(options.env.CARGO_TARGET_DIR, 'criterion', benchmark, 'new')
      mkdirSync(directory, { recursive: true })
      writeFileSync(
        join(directory, 'estimates.json'),
        JSON.stringify({ mean: { point_estimate: options.cwd === root ? 110 : 100 } })
      )
    }
    return { status: 0, stdout: 'fixture benchmark\n', stderr: '' }
  }
  return {
    root,
    commands,
    packaged,
    execute,
    baseRef: 'HEAD',
    output: join(root, 'results'),
    state: join(root, 'state.json')
  }
}
test('branch benchmarks retain checkout, ten-sample measurements and report-only stability', async t => {
  const options = await fixture(t)
  mkdirSync(join(options.root, 'target/criterion'), { recursive: true })
  writeFileSync(join(options.root, 'target/criterion/user-result'), 'retained')
  await compareBranches(options)
  assert.equal(options.commands.length, 2)
  assert.equal(options.packaged.length, 2, 'each revision packages its own Bedrock bundle')
  assert.equal(options.packaged[1], options.root)
  const targets = options.commands.map(command => command.target)
  assert.equal(new Set(targets).size, 2, 'baseline and candidate must not reuse compiled artifacts')
  assert.match(targets[0], /target-base$/)
  assert.match(targets[1], /target-current$/)
  for (const target of targets)
    assert.equal(existsSync(target), false, 'private Cargo target must be removed')
  assert.match(readFileSync(join(options.output, 'report.txt'), 'utf8'), /threshold failures/)
  assert.equal(JSON.parse(readFileSync(options.state, 'utf8')).consecutive_passes, 0)
  const worktrees = (await run('git', ['worktree', 'list', '--porcelain'], { cwd: options.root }))
    .stdout
  assert.equal((worktrees.match(/^worktree /gm) ?? []).length, 1)
  assert.equal(
    (await run('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: options.root })).stdout.trim(),
    'main'
  )
  assert.equal(readFileSync(join(options.root, 'target/criterion/user-result'), 'utf8'), 'retained')
})
test('reports regressions under the directory names Criterion writes', async t => {
  const benchmarks = [
    'warm_full_plain-250',
    'dev_leaf-update-250',
    'diagnostics_large-json',
    'semantic-tokens_range_large-json',
    'texture-atlas/1000_completion-first-request-after-ranged-edit',
    'texture-atlas/10000_completion-first-request-after-ranged-edit',
    'texture-atlas/100000_completion-first-request-after-ranged-edit',
    'large-project/example',
    'acceptance-corpus/example'
  ]
  const options = await fixture(t, true, [
    ...benchmarks,
    'texture-atlas/1000_completion-first-request-after-edit'
  ])
  await compareBranches(options)
  const report = readFileSync(join(options.output, 'report.txt'), 'utf8')
  const failures = report
    .split('threshold failures:')[1]
    ?.trim()
    .split('\n')
    .map(line => line.trim())
  assert.deepEqual(
    failures,
    benchmarks.sort().map(name => name + '/new: 1.100x')
  )
})

test('enforces a regression after three consecutive passing runs', async t => {
  const options = await fixture(t)
  writeFileSync(options.state, JSON.stringify({ consecutive_passes: 3 }))
  await assert.rejects(compareBranches(options), /threshold enforcement failed/)
  assert.equal(JSON.parse(readFileSync(options.state, 'utf8')).consecutive_passes, 0)
})

test('forced thresholds fail and still clean up the detached benchmark worktree', async t => {
  const options = await fixture(t)
  await assert.rejects(compareBranches({ ...options, force: true }), /threshold enforcement failed/)
  const worktrees = (await run('git', ['worktree', 'list', '--porcelain'], { cwd: options.root }))
    .stdout
  assert.equal((worktrees.match(/^worktree /gm) ?? []).length, 1)
  for (const command of options.commands)
    assert.equal(
      existsSync(command.target),
      false,
      'failed comparison must remove each private Cargo target'
    )
})
test('a merge-base predating Cargo is skipped without losing current reports', async t => {
  const options = await fixture(t, false)
  await compareBranches(options)
  assert.equal(options.commands.length, 1)
  assert.equal(
    existsSync(join(options.output, 'current/warm_full_plain-250/new/estimates.json')),
    true
  )
  assert.match(readFileSync(join(options.output, 'report.txt'), 'utf8'), /new benchmark/)
})
test('comparison execution errors fail without changing performance stability state', async t => {
  const options = await fixture(t)
  let stabilityCalled = false
  const execute = async (command, args, settings) => {
    if (command === process.execPath && args[0].endsWith('compare-criterion.mjs'))
      return { status: 2, stdout: '', stderr: 'invalid comparison arguments\n' }
    if (command === process.execPath && args[0].endsWith('performance-stability.mjs'))
      stabilityCalled = true
    return options.execute(command, args, settings)
  }
  await assert.rejects(compareBranches({ ...options, execute }), /comparison exited 2/)
  assert.equal(stabilityCalled, false)
  assert.equal(existsSync(options.state), false)
})

test('a failed data package stops the comparison before any benchmark', async t => {
  const options = await fixture(t)
  const execute = async (command, args, settings) => {
    if (args[0] === 'bedrock-data') return { status: 1, stdout: '', stderr: 'broken data' }
    return options.execute(command, args, settings)
  }
  await assert.rejects(compareBranches({ ...options, execute }), /base.*bedrock-data/)
  assert.equal(options.commands.length, 0)
  assert.match(readFileSync(join(options.output, 'base.log'), 'utf8'), /broken data/)
})
