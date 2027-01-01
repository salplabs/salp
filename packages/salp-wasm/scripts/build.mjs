#!/usr/bin/env node
/** Build local WASM artifacts, verify them, or prepare a release tarball. */
import { spawnSync } from 'cross-spawn'
import { fetchCrates } from '../../../.github/scripts/fetch-crates.mjs'
import { build as buildImageCodec } from '../../image-codec/scripts/build.mjs'
import {
  build as buildMolangCompiler,
  PREBUILT_VARIABLE
} from '../../molang/scripts/build-compiler.mjs'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BINARYEN, ensureWasmOpt, FEATURES, OPTIMIZE } from './binaryen.mjs'
import { nameBySimilarity, ORDER } from './order.mjs'
import { gzipSync } from 'node:zlib'

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ROOT = resolve(PACKAGE, '../..')
/** Cargo features of each shipped engine. */
const ARTIFACTS = { workspace: 'build,language', world: 'world' }

function run(command, args, options = {}) {
  console.log('+', command, ...args)
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`)
  return result.stdout?.toString().trim()
}

function version(command) {
  return run(command, ['--version'], { stdio: ['ignore', 'pipe', 'inherit'] })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function fileHashes(directory) {
  return Object.fromEntries(
    readdirSync(directory)
      .filter(name => statSync(join(directory, name)).isFile())
      .sort()
      .map(name => [name, sha256(readFileSync(join(directory, name)))])
  )
}

export function isFresh(directory, stateFile, input) {
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    return (
      state.input === input &&
      JSON.stringify(state.outputs) === JSON.stringify(fileHashes(directory))
    )
  } catch {
    return false
  }
}

export function syncDirectory(source, destination) {
  mkdirSync(destination, { recursive: true })
  for (const name of readdirSync(source)) {
    const target = join(destination, name)
    const contents = readFileSync(join(source, name))
    if (!existsSync(target) || !readFileSync(target).equals(contents))
      copyFileSync(join(source, name), target)
  }
  for (const name of readdirSync(destination)) {
    const target = join(destination, name)
    if (statSync(target).isFile() && !existsSync(join(source, name))) rmSync(target)
  }
}

export function parseArgs(argv) {
  const [mode = 'build', ...flags] = argv
  if (!['build', 'verify', 'package'].includes(mode))
    throw new Error(
      'Usage: node scripts/build.mjs build|verify|package [--offline] [--release] [--skip-build]'
    )
  for (const flag of flags) {
    if (!['--offline', '--release', '--skip-build'].includes(flag))
      throw new Error(`Unknown argument: ${flag}`)
  }
  if (flags.includes('--skip-build') && mode !== 'verify')
    throw new Error('--skip-build is only valid with verify')
  return {
    mode,
    offline: flags.includes('--offline'),
    release: mode === 'package' || flags.includes('--release'),
    skipBuild: flags.includes('--skip-build')
  }
}

/**
 * Shipped and verified artifacts use the release profile; development builds
 * rebuild incrementally in seconds.
 */
export function cargoProfile({ mode, release }) {
  return release || mode !== 'build' ? 'wasm-release' : 'fast-release'
}

export function bindgenFlags(release) {
  return [
    '--target',
    'web',
    ...(release ? ['--remove-name-section', '--remove-producers-section'] : [])
  ]
}

function ensureBindgen(offline) {
  // The lockfile selects the CLI ABI too; do not silently use another installed version.
  const lock = readFileSync(join(ROOT, 'Cargo.lock'), 'utf8')
  const expected = lock.match(/\[\[package\]\]\s+name = "wasm-bindgen"\s+version = "([^"]+)"/)?.[1]
  if (!expected) throw new Error('Cargo.lock does not contain wasm-bindgen')
  const installed = spawnSync('wasm-bindgen', ['--version'], { encoding: 'utf8' })
  if (installed.status !== 0 || installed.stdout.trim() !== `wasm-bindgen ${expected}`) {
    run('cargo', [
      'install',
      'wasm-bindgen-cli',
      '--version',
      expected,
      '--locked',
      ...(offline ? ['--offline'] : [])
    ])
    return version('wasm-bindgen')
  }
  return installed.stdout.trim()
}

// Static browser hosts need the same codec as the IDE without a TypeScript loader.
function buildFrameCodec() {
  const source = readFileSync(join(ROOT, 'packages/protocol/src/frame.ts'), 'utf8')
  writeFileSync(join(PACKAGE, 'generated/frame.js'), stripTypeScriptTypes(source))
}

async function build(options, staging) {
  fetchCrates({ offline: options.offline })
  const standalone = {
    offline: options.offline,
    release: cargoProfile(options) === 'wasm-release'
  }
  buildMolangCompiler(standalone)
  buildImageCodec(standalone)
  const bindgen = ensureBindgen(options.offline)
  const bindings = bindgenFlags(options.release)
  const generated = join(PACKAGE, 'generated')
  const fingerprints = join(generated, '.fingerprints')
  mkdirSync(fingerprints, { recursive: true })
  buildFrameCodec()
  run('cargo', [
    'run',
    '--locked',
    ...(options.offline ? ['--offline'] : []),
    '-q',
    '-p',
    'salp_bedrock_bundle',
    '--bin',
    'package_bedrock_data',
    '--',
    '--out-dir',
    join(generated, 'data'),
    '--web',
    '--no-stamp'
  ])
  const metadata = JSON.parse(
    run(
      'cargo',
      [
        'metadata',
        '--no-deps',
        '--format-version',
        '1',
        '--locked',
        ...(options.offline ? ['--offline'] : [])
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    )
  )
  const target = metadata.target_directory
  const profile = cargoProfile(options)
  for (const [artifact, features] of Object.entries(ARTIFACTS)) {
    // Cargo owns Rust source, feature, toolchain, dependency and environment freshness.
    run('cargo', [
      'build',
      '-p',
      'salp_wasm',
      '--target',
      'wasm32-unknown-unknown',
      '--profile',
      profile,
      '--locked',
      '--no-default-features',
      '--features',
      features,
      ...(options.offline ? ['--offline'] : [])
    ])
    const binary = join(target, 'wasm32-unknown-unknown', profile, 'salp_wasm.wasm')
    const licenses =
      artifact === 'workspace' ? fileHashes(join(ROOT, 'crates/typescript/licenses')) : {}
    const optimize = profile === 'wasm-release'
    const input = sha256(
      JSON.stringify({
        binary: sha256(readFileSync(binary)),
        bindgen,
        bindings,
        licenses,
        optimize: optimize ? [BINARYEN, OPTIMIZE, ORDER] : null,
        format: 3
      })
    )
    const destination = join(generated, artifact)
    const stateFile = join(fingerprints, `${artifact}.json`)
    if (isFresh(destination, stateFile, input)) {
      if (options.release) checkReleaseSize(destination, artifact)
      console.log(`Fresh ${artifact} bindings`)
      continue
    }
    const output = join(staging, artifact)
    mkdirSync(output)
    const name = `salp_wasm_${artifact}`
    run('wasm-bindgen', [binary, ...bindings, '--out-dir', output, '--out-name', name])
    if (optimize) {
      const file = join(output, `${name}_bg.wasm`)
      const wasmOpt = await ensureWasmOpt(options.offline)
      run(wasmOpt, [...OPTIMIZE, ...(options.release ? [] : ['-g']), file, '-o', file])
      // Development builds keep the names this would overwrite.
      if (options.release) {
        writeFileSync(file, nameBySimilarity(readFileSync(file)))
        run(wasmOpt, [...FEATURES, '--reorder-functions-by-name', file, '-o', file])
      }
    }
    if (options.release) checkReleaseSize(output, artifact)
    for (const license of Object.keys(licenses))
      copyFileSync(join(ROOT, 'crates/typescript/licenses', license), join(output, license))
    syncDirectory(output, destination)
    writeFileSync(stateFile, JSON.stringify({ input, outputs: fileHashes(destination) }))
  }
}

// Limit the complete engine, including any extra WASM requests a future
// build might introduce. Compress files separately as a web server does.
export function checkReleaseSize(directory, artifact) {
  const [maxRaw, maxGzip] =
    artifact === 'workspace' ? [26_400_000, 8_360_000] : [6_060_000, 1_950_000]
  let raw = 0
  let gzip = 0
  for (const name of readdirSync(directory)) {
    if (!name.endsWith('.wasm')) continue
    const bytes = readFileSync(join(directory, name))
    raw += bytes.length
    gzip += gzipSync(bytes).length
  }
  console.log(`${artifact}: ${raw} bytes, ${gzip} gzip`)
  if (!raw || raw > maxRaw || gzip > maxGzip)
    throw new Error(`Expected ${artifact} WASM within ${maxRaw} bytes and ${maxGzip} gzip`)
}

// Smoke tests exercise the compiled artifacts; the npm declaration test is opt-in.
function verify() {
  run('pnpm', ['exec', 'vp', 'test', '--project', 'smoke'], { cwd: PACKAGE })
  for (const copies of [0, 60])
    run(process.execPath, [join(PACKAGE, 'smoke/session.mjs'), String(copies)])
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  const staging = mkdtempSync(join(tmpdir(), 'salp-wasm-'))
  try {
    const isPrebuilt = options.mode === 'build' && process.env[PREBUILT_VARIABLE] === '1'
    if (!options.skipBuild && !isPrebuilt) await build(options, staging)
    else if (options.release) {
      for (const artifact of Object.keys(ARTIFACTS))
        checkReleaseSize(join(PACKAGE, 'generated', artifact), artifact)
    }
    if (options.mode !== 'build') verify()
    if (options.mode === 'package') {
      // npm owns the package file list; include URL helpers and the normal package/ prefix.
      const result = run(
        'npm',
        ['--cache', join(staging, 'npm-cache'), 'pack', '--json', '--pack-destination', staging],
        { cwd: PACKAGE, stdio: ['ignore', 'pipe', 'inherit'] }
      )
      const [{ filename }] = JSON.parse(result)
      copyFileSync(join(staging, filename), join(ROOT, 'salp-wasm-npm.tar.gz'))
      console.log('Wrote verified salp-wasm-npm.tar.gz (not published)')
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
