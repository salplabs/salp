#!/usr/bin/env node
/** Compare the current checkout against its merge-base without switching the user's checkout. */
import { parseArgs } from 'node:util'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { bundlePath } from './verify.mjs'
import { ROOT } from './commands.mjs'
import { main, required, run } from './performance.mjs'

// Criterion replaces slashes within a benchmark or group name with underscores.
const THRESHOLDS = [
  'warm_:1.05',
  'dev_:1.05',
  'diagnostics_:1.05',
  'semantic-tokens_:1.05',
  ...[1_000, 10_000, 100_000].map(
    entries => `texture-atlas/${entries}_completion-first-request-after-ranged-edit/:1.05`
  ),
  'large-project/:1.08',
  'acceptance-corpus/:1.08'
]
export async function compareBranches({
  baseRef = 'origin/main',
  output,
  state,
  force = false,
  root = ROOT,
  execute = run
}) {
  output = resolve(output)
  mkdirSync(output, { recursive: true })
  const git = async (...args) => (await execute('git', args, { cwd: root })).stdout.trim()
  const base = await git('merge-base', 'HEAD', baseRef),
    temporary = mkdtempSync(join(tmpdir(), 'salp-branch-bench-')),
    checkout = join(temporary, 'base')
  let attached = false
  try {
    await git('worktree', 'add', '--detach', checkout, base)
    attached = true
    for (const [label, cwd] of [
      ['base', checkout],
      ['current', root]
    ]) {
      const destination = join(output, label)
      rmSync(destination, { recursive: true, force: true })
      mkdirSync(destination, { recursive: true })
      if (!existsSync(join(cwd, 'Cargo.toml'))) {
        console.log(`merge-base ${base} has no Cargo.toml; skipping base benchmarks`)
        continue
      }
      // Cargo artifacts can retain checkout-specific source paths and metadata.
      // Isolate both compiled artifacts and estimates for each revision.
      const target = join(temporary, `target-${label}`)
      const env = { ...process.env, CARGO_TARGET_DIR: target }
      const logs = []
      // Each revision benchmarks against its own Bedrock bundle.
      const packaged = await execute(
        'cargo',
        ['bedrock-data', '--out-dir', join(cwd, 'target/bedrock-data')],
        { cwd, env, check: false }
      )
      logs.push(packaged.stdout, packaged.stderr)
      if (packaged.status !== 0) {
        const log = join(output, label + '.log')
        writeFileSync(log, logs.join('\n'))
        throw new Error(
          `${label} bedrock-data exited ${packaged.status ?? packaged.signal}; see ${log}`
        )
      }
      env.SALP_BEDROCK_DATA = bundlePath(cwd)
      for (const [packageName, benchmark] of [
        ['salp_project', 'build_pipeline'],
        ['salp_lsp', 'lsp_latency']
      ]) {
        if (
          benchmark === 'lsp_latency' &&
          !existsSync(join(cwd, 'crates/lsp/benches/lsp_latency.rs'))
        )
          continue
        console.log(`${label}: ${packageName}/${benchmark}`)
        const result = await execute(
          'cargo',
          [
            'bench',
            '-p',
            packageName,
            '--bench',
            benchmark,
            '--',
            '--noplot',
            '--sample-size',
            '10'
          ],
          { cwd, env, check: false }
        )
        logs.push(result.stdout, result.stderr)
        writeFileSync(join(output, `${label}.log`), logs.join('\n'))
        if (result.status !== 0)
          throw new Error(
            `${label} benchmark exited ${result.status ?? result.signal}; see ${join(output, `${label}.log`)}`
          )
      }
      cpSync(join(target, 'criterion'), destination, { recursive: true })
    }
    const result = await execute(
      process.execPath,
      [
        join(ROOT, '.github/scripts/compare-criterion.mjs'),
        join(output, 'base'),
        join(output, 'current'),
        ...THRESHOLDS.flatMap(value => ['--threshold', value])
      ],
      { cwd: root, check: false }
    )
    const report = result.stdout + result.stderr
    writeFileSync(join(output, 'report.txt'), report)
    process.stdout.write(report)
    // A comparison execution error is never promoted into a successful report-only run.
    if (![0, 1].includes(result.status))
      throw new Error(`Criterion comparison exited ${result.status ?? result.signal}`)
    const stability = await execute(
      process.execPath,
      [
        join(ROOT, '.github/scripts/performance-stability.mjs'),
        state,
        '--result',
        String(result.status),
        ...(force ? ['--force'] : [])
      ],
      { cwd: root, check: false }
    )
    process.stdout.write(stability.stdout)
    process.stderr.write(stability.stderr)
    if (stability.status !== 0) {
      const error = new Error(
        `Performance threshold enforcement failed; see ${join(output, 'report.txt')}`
      )
      error.exitCode = stability.status ?? 1
      throw error
    }
  } finally {
    try {
      if (attached) await git('worktree', 'remove', '--force', checkout)
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
  }
}
await main(import.meta.main, () => {
  const { values } = parseArgs({
    options: {
      'base-ref': { type: 'string', default: 'origin/main' },
      output: { type: 'string', default: join(tmpdir(), 'salp-bench') },
      state: { type: 'string', default: join(tmpdir(), 'salp-performance-state/state.json') },
      force: { type: 'boolean' },
      help: { type: 'boolean' }
    }
  })
  if (values.help)
    return console.log(
      'Usage: node .github/scripts/compare-branches.mjs [--base-ref origin/main] [--output /tmp/salp-bench] [--state /tmp/salp-performance-state/state.json] [--force]'
    )
  required(values, 'output', 'state')
  return compareBranches({
    baseRef: values['base-ref'],
    output: values.output,
    state: values.state,
    force: values.force
  })
})
