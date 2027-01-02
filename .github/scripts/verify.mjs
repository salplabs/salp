#!/usr/bin/env node
/** Run the same quick, full or release verification locally and in CI. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT, run } from './commands.mjs'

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
  const plan = []
  // Keep the local execution order when CI runs these groups separately.
  function add(group, ...commands) {
    if (!part || part === group) plan.push(...commands)
  }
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
      add(
        null,
        ['cargo', 'fetch', ...flags],
        // First, as it links the data that the tests below read.
        ['cargo', 'test', '-p', 'salp_bedrock_bundle', ...flags],
        ['pnpm', 'exec', 'vp', 'test', '--root', '.github/scripts'],
        ['pnpm', '-C', 'apps/ide', 'exec', 'vp', 'test', '--project', 'tooling'],
        ['pnpm', '-C', 'apps/desktop', 'test'],
        ['pnpm', '-C', 'packages/salp-wasm', 'test'],
        ['bash', '-n', 'scripts/install.sh']
      )
      break
    case 'architecture': {
      if (mode !== 'quick') add('lint', ['cargo', 'fetch', ...flags])
      add(
        'policy',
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
      )
      if (mode === 'quick') break
      add('lint', [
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
      ])
      add('test', [
        'cargo',
        'test',
        '-p',
        'salp_bedrock_formats',
        '--no-default-features',
        ...flags
      ])
      add('lint', [
        'cargo',
        'check',
        '-p',
        'salp_bedrock_formats',
        '--target',
        'wasm32-unknown-unknown',
        '--no-default-features',
        ...flags
      ])
      for (const [packageName, feature] of ISOLATED_QUERY_OWNERS) {
        const selection = [
          '-p',
          packageName,
          '--no-default-features',
          '--features',
          feature,
          ...flags
        ]
        add('lint', ['cargo', 'clippy', ...selection, '--all-targets', '--', '-D', 'warnings'])
        add('test', ['cargo', 'test', ...selection, '--lib'])
      }
      add('test', [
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
      ])
      add('lint', ['cargo', 'check', '-p', 'salp_lint', '--no-default-features', ...flags])
      add('test', [
        'cargo',
        'test',
        '-p',
        'salp_service',
        '--no-default-features',
        '--features',
        'native',
        '--lib',
        ...flags
      ])
      add(
        'lint',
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
        add('lint', [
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
      add('lint', protocol)
      break
    }
    case 'rust': {
      add('lint', ['cargo', 'fmt', '--all', '--', '--check'], protocol)
      if (mode === 'quick') {
        add('lint', ['cargo', 'check', '-p', 'salp_cli', ...flags])
        break
      }
      add('lint', [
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
      ])
      add(
        'test',
        // Reports the failures of every crate, not only of the first.
        [node, RUST_TESTS, ...flags],
        ['cargo', 'test', '--workspace', '--exclude', 'salp_desktop', '--doc', ...flags]
      )
      if (mode === 'release') {
        add('lint', [node, '.github/scripts/cli-size.mjs', ...(offline ? ['--offline'] : [])])
        for (const crate of ['salp_json', 'salp_bedrock'])
          add('lint', ['cargo', 'bench', '-p', crate, ...flags])
      }
      break
    }
    case 'ide': {
      add('types', ['pnpm', 'check'])
      if (mode === 'quick') break
      add('engines', [
        'pnpm',
        '-C',
        ENGINE_PACKAGE,
        mode === 'release' ? 'package' : 'verify',
        '--release',
        ...(offline ? ['--offline'] : [])
      ])
      // Root scripts rebuild the engines and replace the release bindings.
      const task = (script, ...packages) => [
        'pnpm',
        'exec',
        'vp',
        'run',
        ...packages.flatMap(name => ['--filter', name]),
        script
      ]
      add('packages', task('test', './packages/**'))
      add('app', task('test', 'ide', 'site'))
      add('types', task('typecheck', 'ide', 'site', './packages/**'))
      add(
        'build',
        ['pnpm', '-C', 'apps/ide', 'exec', 'vp', 'build'],
        ['pnpm', '-C', 'apps/site', 'build'],
        [node, 'apps/ide/build/checkWebBuild.mjs'],
        ['pnpm', 'package:agent'],
        ['pnpm', '-C', 'packages/pegea', 'package']
      )
      break
    }
    case 'desktop':
      if (mode !== 'quick')
        add(
          null,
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
        )
      break
    case 'vscode':
      if (mode !== 'quick')
        for (const script of ['typecheck', 'test', 'package'])
          add(null, ['pnpm', '-C', 'apps/vscode', script])
      break
    default:
      throw new Error(`Unknown verification area: ${area}`)
  }
  if (part && !plan.length) throw new Error(`Unknown part of ${area}: ${part}`)
  return withBundle(plan, flags)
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
      `Usage: node .github/scripts/verify.mjs [quick|full|release] [--area all|${AREAS.join('|')}] [--part PART] [--offline] [--dry-run]\n       node .github/scripts/verify.mjs areas [--base COMMIT]\n       node .github/scripts/verify.mjs engines-key`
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

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = error.exitCode ?? 1
  }
}
