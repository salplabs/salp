import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { onTestFinished, test, vi } from 'vite-plus/test'
import {
  AREAS,
  affectedAreas,
  bundlePath,
  commands,
  commandEnvironment,
  enginesKey,
  main
} from './verify.mjs'
import { run } from './commands.mjs'

const has = (plan, text) => plan.some(command => command.join(' ').includes(text))

test('quick verification avoids archives and release benchmarks', () => {
  const plan = commands('quick', 'all', true)
  assert.ok(!has(plan, 'packages/salp-wasm verify') && !has(plan, 'package --release'))
  assert.ok(!plan.some(command => command.includes('bench')))
  assert.ok(has(plan, 'cargo test -p salp_architecture'))
  // Both toolchains' format checks are cheap enough for every tier.
  assert.ok(plan.some(command => command.join(' ') === 'cargo fmt --all -- --check'))
  assert.ok(plan.some(command => command.join(' ') === 'pnpm check'))
})

test('production frontend verification prepares release WASM once before building', () => {
  for (const [mode, operation] of [
    ['full', 'verify'],
    ['release', 'package']
  ]) {
    const plan = commands(mode, 'ide', true)
    assert.deepEqual(
      plan.filter(command => command.includes('packages/salp-wasm')),
      [['pnpm', '-C', 'packages/salp-wasm', operation, '--release', '--offline']]
    )
    assert.ok(plan.some(command => command.slice(-3).join(' ') === 'exec vp build'))
    for (const task of ['test', 'typecheck']) {
      assert.ok(!plan.some(command => command.join(' ') === `pnpm ${task}`))
      for (const owner of ['ide', 'site', './packages/**'])
        assert.equal(
          plan.filter(command => command.at(-1) === task && command.includes(owner)).length,
          1,
          `${task} ${owner}`
        )
    }
  }
})

test('CI checks only what a change can break, and everything if that is unclear', () => {
  assert.deepEqual(affectedAreas(['docs/ide.md', 'README.md']), ['tools', 'architecture'])
  assert.deepEqual(affectedAreas(['apps/vscode/src/extension.ts']), [
    'tools',
    'architecture',
    'vscode'
  ])
  assert.ok(!affectedAreas(['packages/pegea/src/index.ts']).includes('rust'))
  for (const file of [
    'crates/json/src/lib.rs',
    'packages/protocol/src/generated/protocol.ts',
    'pnpm-lock.yaml',
    'data.json',
    '.github/workflows/ci.yml',
    'some-new-file'
  ])
    assert.deepEqual(affectedAreas(['README.md', file]), AREAS, file)
})

test('the parts of an area in CI are the whole area', () => {
  const ci = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8')
  const parts = {
    rust: ['lint', 'test'],
    architecture: ['policy', 'lint', 'test'],
    ide: ['engines', 'types', 'packages', 'app', 'build']
  }
  // Every part with tests prepares the data for them.
  const sorted = plan => [...new Set(plan.map(command => command.join(' ')))].sort()
  for (const [area, names] of Object.entries(parts)) {
    assert.deepEqual(
      sorted(names.flatMap(name => commands('full', area, false, name))),
      sorted(commands('full', area))
    )
    for (const name of names) assert.match(ci, new RegExp(`\\b${name}\\b`))
  }
  assert.throws(() => commands('full', 'rust', false, 'tests'), /Unknown part of rust/)
  assert.throws(() => commands('full', 'vscode', false, 'test'), /Unknown part of vscode/)
})

test('the cached engines change with their sources only', () => {
  const tree = files => files.map(([path, hash]) => `100644 blob ${hash}\t${path}`).join('\n')
  const key = enginesKey(
    tree([
      ['crates/json/src/lib.rs', 'a'],
      ['apps/ide/index.html', 'a']
    ])
  )
  assert.equal(
    enginesKey(
      tree([
        ['crates/json/src/lib.rs', 'a'],
        ['apps/ide/index.html', 'b'],
        ['packages/pegea/src/index.ts', 'a']
      ])
    ),
    key
  )
  for (const file of [
    'crates/json/src/lib.rs',
    'Cargo.lock',
    'data.json',
    'crates/extension_host/tests/guests/yaml/manifest.json',
    'packages/salp-wasm/scripts/order.mjs'
  ])
    assert.notEqual(
      enginesKey(
        tree([
          ['crates/json/src/lib.rs', 'a'],
          [file, 'b']
        ])
      ),
      key,
      file
    )
})

test('every tooling owner runs its own tests in the tools area', () => {
  const plan = commands('quick', 'tools')
  for (const owner of [
    'vp test --root .github/scripts',
    'apps/ide exec vp test --project tooling',
    'apps/desktop test',
    'packages/salp-wasm test',
    'cargo test -p salp_bedrock_bundle'
  ])
    assert.ok(has(plan, owner), owner)
  assert.ok(!plan.some(command => command.includes('--test') && command[0] !== 'cargo'))
})

test('full keeps architecture and desktop verification separate', () => {
  assert.ok(has(commands('full', 'architecture'), 'salp_service --target wasm32-unknown-unknown'))
  for (const mode of ['full', 'release']) {
    const [prepare, ...cargo] = commands(mode, 'desktop', true)
    assert.deepEqual(prepare.slice(1), ['apps/desktop/scripts/prepare-resources.mjs'])
    assert.deepEqual(
      cargo.map(command => command.slice(0, 4)),
      [
        ['cargo', 'clippy', '-p', 'salp_desktop'],
        ['cargo', 'check', '-p', 'salp_desktop'],
        ['cargo', 'test', '-p', 'salp_desktop']
      ]
    )
    assert.ok(cargo.every(command => command.includes('--locked') && command.includes('--offline')))
  }
  assert.throws(() => commands('quick', 'unknown'), /Unknown verification area/)
  assert.throws(() => commands('unknown', 'all'), /Unknown verification mode/)
})

test('combined plans include every area command once', () => {
  for (const mode of ['quick', 'full', 'release'])
    for (const offline of [false, true]) {
      const plan = commands(mode, 'all', offline)
      assert.deepEqual(
        plan.map(command => JSON.stringify(command)),
        [
          ...new Set(
            AREAS.flatMap(area => commands(mode, area, offline)).map(command =>
              JSON.stringify(command)
            )
          )
        ]
      )
      assert.equal(plan.filter(command => command.includes('export_protocol')).length, 1)
      assert.equal(plan.filter(command => command[1] === 'fetch').length, 1)
    }
})

test('combined dry run prints the executable plan without running commands', () => {
  const output = []
  const log = vi.spyOn(console, 'log').mockImplementation((...args) => output.push(args.join(' ')))
  onTestFinished(() => log.mockRestore())
  main(['full', '--offline', '--dry-run'], () => assert.fail('dry run must not execute commands'))
  const printed = output.filter(line => line.startsWith('+ '))
  assert.equal(printed.length, commands('full', 'all', true).length)
  assert.equal(printed.filter(line => line.includes('export_protocol')).length, 1)
})

test('command runner preserves child arguments and nonzero status', () => {
  const value = 'path with spaces; $literal'
  const result = run(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', value], {
    stdio: 'pipe',
    encoding: 'utf8'
  })
  assert.equal(result.stdout, value)
  assert.throws(
    () => run(process.execPath, ['-e', 'process.exit(7)'], { stdio: 'pipe' }),
    error => error.exitCode === 7
  )
})

test('runtime verification pins the checkout bundle and honors explicit bundle overrides', () => {
  const env = { LANG: 'C' }
  assert.deepEqual(commandEnvironment('cargo', ['test', '--workspace'], env), {
    LANG: 'C',
    SALP_BEDROCK_DATA: bundlePath()
  })
  assert.match(bundlePath(), /target[\\/]bedrock-data[\\/]salp-bedrock-[^/\\]+\.bin$/)
  assert.equal(
    commandEnvironment('cargo', ['bench'], { SALP_BEDROCK_DATA: '/explicit/bundle.bin' })
      .SALP_BEDROCK_DATA,
    '/explicit/bundle.bin'
  )
  assert.equal(commandEnvironment('cargo', ['check'], env), env)
  // Package test, typecheck and build scripts regenerate the shipped Molang compiler.
  assert.deepEqual(commandEnvironment('pnpm', ['exec', 'vp', 'run', 'test'], env), {
    LANG: 'C',
    SALP_STANDALONE_WASM_PROFILE: 'release'
  })
  assert.equal(commandEnvironment('node', ['.github/scripts/smoke-cli.mjs'], env), env)
})

test('every Rust test plan writes the bundle before its first test', () => {
  for (const mode of ['quick', 'full', 'release'])
    for (const area of [...AREAS, 'all']) {
      const plan = commands(mode, area, true)
      const first = plan.findIndex(
        ([command, operation]) => command === 'cargo' && ['test', 'bench'].includes(operation)
      )
      if (first < 0) continue
      const packaged = plan.findIndex(
        command =>
          command.includes('package_bedrock_data') ||
          command.includes('.github/scripts/test-rust.mjs') ||
          command.includes('apps/desktop/scripts/prepare-resources.mjs')
      )
      assert.ok(packaged >= 0 && packaged < first, `${mode}/${area}`)
    }
})
