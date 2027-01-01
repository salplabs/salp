#!/usr/bin/env node
/** Run the same quick, full or release verification locally and in CI. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { isMain, ROOT, run } from './commands.mjs'

export const AREAS = ['tools', 'architecture', 'rust', 'ide', 'desktop', 'vscode']
/** Rust code is in every product: the engines of the IDE, the desktop app and the CLI in VS Code. */
const AREA_FILES = [
  [/^(?:crates|fuzz|examples|\.cargo)\/|(?:^|\/)Cargo\.(?:toml|lock)$/, AREAS],
  // Rust tests read these packages.
  [/^packages\/(?:protocol|data|example-ui-extension|ide-runtime\/src\/generated)\//, AREAS],
  [/^packages\//, ['tools', 'architecture', 'ide', 'desktop', 'vscode']],
  [/^apps\/ide\//, ['tools', 'architecture', 'ide', 'desktop']],
  [/^apps\/site\//, ['architecture', 'ide']],
  [/^apps\/desktop\//, ['tools', 'architecture', 'desktop']],
  [/^apps\/vscode\//, ['tools', 'architecture', 'vscode']],
  [/^(?:docs\/.*|[^/]+\.md|\.github\/.*\.md)$/, ['tools', 'architecture']]
]
const MODES = ['quick', 'full', 'release']
/** What the engines of the IDE are built from, for the cache in CI. */
const ENGINE_FILES =
  /^(?:crates|extensions|\.cargo)\/|^(?:Cargo\.(?:toml|lock)|rust-toolchain\.toml|data\.json)$|^packages\/(?:salp-wasm\/|(?:molang|image-codec)\/scripts\/|protocol\/src\/frame\.ts$)/
const ENGINE_PACKAGE = 'packages/salp-wasm'
/** Also compiles the data, like the script that prepares the desktop app. */
const RUST_TESTS = '.github/scripts/test-rust.mjs'
const PREPARES_DATA = [RUST_TESTS, 'apps/desktop/scripts/prepare-resources.mjs']
const rustPart = ([, operation]) => ([RUST_TESTS, 'test'].includes(operation) ? 'test' : 'lint')
/** Parts of an area that CI runs at the same time, each on a machine of its own. */
const PARTS = {
  rust: rustPart,
  // The policy covers every file. The rest only changes with Rust code.
  architecture: command =>
    command[0] === 'pnpm' || command.includes('salp_architecture') ? 'policy' : rustPart(command),
  ide: command => {
    if (command.includes(ENGINE_PACKAGE)) return 'engines'
    if (command.at(-1) === 'test') return command.includes('ide') ? 'app' : 'packages'
    return command[1] === 'check' || command.at(-1) === 'typecheck' ? 'types' : 'build'
  }
}
const node = process.execPath

/** The areas that a change to `files` can break. A file that no rule knows affects all of them. */
export function affectedAreas(files) {
  const affected = new Set(
    files.flatMap(file => AREA_FILES.find(([pattern]) => pattern.test(file))?.[1] ?? AREAS)
  )
  return AREAS.filter(area => affected.has(area))
}

/** Changes when the engines have to be built again. `tree` is the output of `git ls-tree -r`. */
export function enginesKey(tree) {
  const files = tree.split('\n').filter(line => ENGINE_FILES.test(line.split('\t')[1]))
  return createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 20)
}

// Feature-isolated engines whose own tests must pass without the rest of the workspace.
const ISOLATED_QUERY_OWNERS = [
  ['salp_project', 'native,build'],
  ['salp_analysis', 'native']
]

// Runtime tests load this checkout's Bedrock bundle, independent of executable
// placement or a target directory shared with another checkout. Packaged CLI
// and WASM smoke tests separately verify their staged bundles.
export function bundlePath(root = ROOT) {
  const version = readFileSync(join(root, 'Cargo.toml'), 'utf8').match(
    /\[workspace\.package\][^[]*?\nversion = "([^"]+)"/
  )[1]
  return join(root, 'target/bedrock-data', `salp-bedrock-${version}.bin`)
}

export function commandEnvironment(command, args, env = process.env, root = ROOT) {
  // Package scripts regenerate the embedded Molang compiler; verify what ships.
  if (command === 'pnpm') return { ...env, SALP_STANDALONE_WASM_PROFILE: 'release' }
  if (!args.includes(RUST_TESTS) && (command !== 'cargo' || !['test', 'bench'].includes(args[0])))
    return env
  return { ...env, SALP_BEDROCK_DATA: env.SALP_BEDROCK_DATA ?? bundlePath(root) }
}

/** Write the checkout's Bedrock bundle before the first Rust test or benchmark needs it. */
function withBundle(plan, flags) {
  const first = plan.findIndex(
    ([command, operation]) => command === 'cargo' && ['test', 'bench'].includes(operation)
  )
  const packaged = plan
    .slice(0, Math.max(first, 0))
    .some(command => command.some(argument => PREPARES_DATA.includes(argument)))
  if (first < 0 || packaged) return plan
  return [
    ...plan.slice(0, first),
    ['cargo', 'run', '-q', ...flags, '-p', 'salp_bedrock_bundle', '--bin', 'package_bedrock_data'],
    ...plan.slice(first)
  ]
}

export function commands(mode, area, offline = false, part) {
  const flags = ['--locked', ...(offline ? ['--offline'] : [])]
  const plan = areaCommands(mode, area, offline)
  if (area === 'all') return plan
  if (!part) return withBundle(plan, flags)
  const selected = plan.filter(command => PARTS[area]?.(command) === part)
  if (!selected.length) throw new Error(`Unknown part of ${area}: ${part}`)
  return withBundle(selected, flags)
}

function areaCommands(mode, area, offline) {
  if (!MODES.includes(mode)) throw new Error(`Unknown verification mode: ${mode}`)
  if (area === 'all')
    return [
      ...new Map(
        AREAS.flatMap(selected => commands(mode, selected, offline)).map(command => [
          JSON.stringify(command),
          command
        ])
      ).values()
    ]
  const flags = ['--locked', ...(offline ? ['--offline'] : [])]
  const protocol = [
    'cargo',
    'run',
    '-p',
    'salp_protocol',
    '--features',
    'typescript',
    '--bin',
    'export_protocol',
    ...flags,
    '--',
    '--check'
  ]
  switch (area) {
    case 'tools':
      // Repository tooling lives with its owners; each owner runs its own tests.
      return [
        ['cargo', 'fetch', ...flags],
        // First, as it links the data that the tests below read.
        ['cargo', 'test', '-p', 'salp_bedrock_bundle', ...flags],
        ['pnpm', 'exec', 'vp', 'test', '--root', '.github/scripts'],
        ['pnpm', '-C', 'apps/ide', 'exec', 'vp', 'test', '--project', 'tooling'],
        ['pnpm', '-C', 'apps/desktop', 'test'],
        ['pnpm', '-C', 'packages/salp-wasm', 'test'],
        ['bash', '-n', 'scripts/install.sh']
      ]
    case 'architecture': {
      const checks = [
        // Ownership, feature, license and tooling policy (crates/architecture).
        ['cargo', 'test', '-p', 'salp_architecture', ...flags],
        // Presentation catalogs are cheap Node projections; keep them fresh in quick too.
        [
          'pnpm',
          '-C',
          'packages/ide-runtime',
          'exec',
          'vp',
          'test',
          '--config',
          '../../vite.config.ts',
          'scripts'
        ]
      ]
      if (mode === 'quick') return checks
      const plan = [['cargo', 'fetch', ...flags], ...checks]
      plan.push(
        [
          'cargo',
          'clippy',
          '-p',
          'salp_bedrock_formats',
          '--no-default-features',
          '--all-targets',
          ...flags,
          '--',
          '-D',
          'warnings'
        ],
        ['cargo', 'test', '-p', 'salp_bedrock_formats', '--no-default-features', ...flags],
        [
          'cargo',
          'check',
          '-p',
          'salp_bedrock_formats',
          '--target',
          'wasm32-unknown-unknown',
          '--no-default-features',
          ...flags
        ]
      )
      for (const [packageName, feature] of ISOLATED_QUERY_OWNERS) {
        const selection = [
          '-p',
          packageName,
          '--no-default-features',
          '--features',
          feature,
          ...flags
        ]
        plan.push(
          ['cargo', 'clippy', ...selection, '--all-targets', '--', '-D', 'warnings'],
          ['cargo', 'test', ...selection, '--lib']
        )
      }
      plan.push(
        [
          'cargo',
          'test',
          '-p',
          'salp_project',
          '--no-default-features',
          '--features',
          'native',
          '--lib',
          '--test',
          'utility_resources',
          ...flags
        ],
        ['cargo', 'check', '-p', 'salp_lint', '--no-default-features', ...flags],
        [
          'cargo',
          'test',
          '-p',
          'salp_service',
          '--no-default-features',
          '--features',
          'native',
          '--lib',
          ...flags
        ],
        [
          'cargo',
          'check',
          '-p',
          'salp_service',
          '--no-default-features',
          '--features',
          'native,build',
          ...flags
        ],
        [
          'cargo',
          'check',
          '-p',
          'salp_service',
          '--target',
          'wasm32-unknown-unknown',
          '--no-default-features',
          '--features',
          'wasm',
          ...flags
        ],
        [
          'cargo',
          'check',
          '-p',
          'salp_service',
          '--no-default-features',
          '--features',
          'native,language',
          ...flags
        ]
      )
      for (const features of ['build,language', 'world']) {
        plan.push([
          'cargo',
          'clippy',
          '-p',
          'salp_wasm',
          '--target',
          'wasm32-unknown-unknown',
          '--no-default-features',
          '--features',
          features,
          ...flags,
          '--',
          '-D',
          'warnings'
        ])
      }
      plan.push(protocol)
      return plan
    }
    case 'rust': {
      const result = [['cargo', 'fmt', '--all', '--', '--check'], protocol]
      if (mode === 'quick') return [...result, ['cargo', 'check', '-p', 'salp_cli', ...flags]]
      result.push(
        [
          'cargo',
          'clippy',
          '--workspace',
          '--exclude',
          'salp_desktop',
          '--all-targets',
          ...flags,
          '--',
          '-D',
          'warnings'
        ],
        // Reports the failures of every crate, not only of the first.
        [node, RUST_TESTS, ...flags],
        ['cargo', 'test', '--workspace', '--exclude', 'salp_desktop', '--doc', ...flags]
      )
      if (mode === 'release') {
        result.push([node, '.github/scripts/cli-size.mjs', ...(offline ? ['--offline'] : [])])
        for (const crate of ['salp_json', 'salp_bedrock'])
          result.push(['cargo', 'bench', '-p', crate, ...flags])
      }
      return result
    }
    case 'ide':
      return mode === 'quick'
        ? [['pnpm', 'check']]
        : [
            ['pnpm', 'check'],
            [
              'pnpm',
              '-C',
              ENGINE_PACKAGE,
              mode === 'release' ? 'package' : 'verify',
              '--release',
              ...(offline ? ['--offline'] : [])
            ],
            // The engines and Bedrock bundle are prepared above; run checks/build directly
            // so root preparation does not rebuild them or replace release bindings.
            ...[
              ['./packages/**', 'test'],
              ['ide', 'site', 'test'],
              ['ide', 'site', './packages/**', 'typecheck']
            ].map(names => [
              'pnpm',
              'exec',
              'vp',
              'run',
              ...names.slice(0, -1).flatMap(name => ['--filter', name]),
              names.at(-1)
            ]),
            ['pnpm', '-C', 'apps/ide', 'exec', 'vp', 'build'],
            ['pnpm', '-C', 'apps/site', 'build'],
            [node, 'apps/ide/build/checkWebBuild.mjs'],
            ['pnpm', 'package:agent'],
            ['pnpm', '-C', 'packages/pegea', 'package']
          ]
    case 'desktop':
      return mode === 'quick'
        ? []
        : [
            [node, 'apps/desktop/scripts/prepare-resources.mjs'],
            [
              'cargo',
              'clippy',
              '-p',
              'salp_desktop',
              '--all-targets',
              ...flags,
              '--',
              '-D',
              'warnings'
            ],
            ['cargo', 'check', '-p', 'salp_desktop', ...flags],
            ['cargo', 'test', '-p', 'salp_desktop', '--lib', ...flags]
          ]
    case 'vscode':
      return mode === 'quick'
        ? []
        : ['typecheck', 'test', 'package'].map(script => ['pnpm', '-C', 'apps/vscode', script])
    default:
      throw new Error(`Unknown verification area: ${area}`)
  }
}

export function main(args = process.argv.slice(2), runner = run) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      area: { type: 'string', default: 'all' },
      part: { type: 'string' },
      offline: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      base: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    }
  })
  if (values.help) {
    console.log(
      `Usage: node .github/scripts/verify.mjs [quick|full|release] [--area all|${AREAS.join('|')}] [--offline] [--dry-run]\n       node .github/scripts/verify.mjs areas [--base COMMIT]\n       node .github/scripts/verify.mjs engines-key`
    )
    return
  }
  if (positionals[0] === 'areas') {
    // Without a commit to compare with, as on `main`, everything is affected.
    const areas = values.base
      ? affectedAreas(
          runner('git', ['diff', '--name-only', '--no-renames', `${values.base}...HEAD`], {
            stdio: 'pipe',
            encoding: 'utf8'
          })
            .stdout.split('\n')
            .filter(Boolean)
        )
      : AREAS
    console.log(JSON.stringify(areas))
    return
  }
  if (positionals[0] === 'engines-key') {
    const tree = runner('git', ['ls-tree', '-r', 'HEAD'], {
      stdio: 'pipe',
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024
    })
    console.log(enginesKey(tree.stdout))
    return
  }
  if (positionals.length > 1)
    throw new Error('Expected one verification mode: quick, full or release')
  const mode = positionals[0] ?? 'quick'
  for (const [command, ...argv] of commands(mode, values.area, values.offline, values.part)) {
    console.log(
      `+ ${[command, ...argv].map(arg => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`
    )
    if (!values['dry-run']) runner(command, argv, { env: commandEnvironment(command, argv) })
  }
  console.log(
    `Verification ${mode}/${values.area} ${values['dry-run'] ? 'plan printed' : 'passed'}.`
  )
}

if (isMain(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = error.exitCode ?? 1
  }
}
