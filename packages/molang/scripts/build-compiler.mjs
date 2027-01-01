#!/usr/bin/env node
/** Build small import-free Rust modules used by synchronous JS callers. */
import { gzipSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const cargo = (args, stdio = 'inherit') =>
  execFileSync('cargo', args, {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio,
    encoding: 'utf8'
  })

/** Set by `pnpm verify` so every regeneration there embeds the module that ships. */
export const PROFILE_VARIABLE = 'SALP_STANDALONE_WASM_PROFILE'

/** Set in CI and releases, where another job has built the modules and the engines of the IDE. */
export const PREBUILT_VARIABLE = 'SALP_PREBUILT_WASM'

/**
 * Release builds ship. Development shares the WASM engines' incremental
 * `fast-release` cache and rebuilds in about 1 s.
 */
export function compilerProfile({ release = false, env = process.env } = {}) {
  const requested = env[PROFILE_VARIABLE]
  if (requested !== undefined && !['release', 'fast-release'].includes(requested))
    throw new Error(`${PROFILE_VARIABLE} must be release or fast-release, not ${requested}`)
  return release ? 'release' : (requested ?? 'fast-release')
}

/**
 * Drop custom sections (names, producers, DWARF). The modules need none of
 * them, and `fast-release` line tables would otherwise grow it past 10 MB.
 */
export function stripCustomSections(bytes) {
  const kept = [bytes.subarray(0, 8)]
  let offset = 8
  while (offset < bytes.length) {
    const start = offset
    const id = bytes[offset++]
    let size = 0
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[offset++]
      size += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) break
    }
    offset += size
    if (offset > bytes.length) throw new Error('Truncated WASM section')
    if (id !== 0) kept.push(bytes.subarray(start, offset))
  }
  return Buffer.concat(kept)
}

/**
 * Build `crate` into `<directory>/<name>.wasm`, and into `<name>.ts` for hosts
 * that embed it. `limit` is the most bytes a release may have after gzip.
 */
export function buildModule(
  { crate, directory, name, exports, limit, optLevel },
  { offline = false, release = false } = {}
) {
  if (process.env[PREBUILT_VARIABLE] === '1') {
    if (existsSync(join(directory, `${name}.ts`))) return
    throw new Error(`${PREBUILT_VARIABLE} is set, but ${crate} was not built`)
  }
  const flags = ['--locked', ...(offline ? ['--offline'] : [])]
  const profile = compilerProfile({ release })
  cargo([
    'build',
    ...(profile === 'release'
      ? [
          '--config',
          `profile.release.opt-level=${JSON.stringify(optLevel)}`,
          '--config',
          'profile.release.lto="fat"'
        ]
      : []),
    '-p',
    crate,
    '--target',
    'wasm32-unknown-unknown',
    '--profile',
    profile,
    ...flags
  ])
  const metadata = JSON.parse(
    cargo(
      ['metadata', '--no-deps', '--format-version', '1', ...flags],
      ['ignore', 'pipe', 'inherit']
    )
  )
  const bytes = stripCustomSections(
    readFileSync(
      join(metadata.target_directory, 'wasm32-unknown-unknown', profile, `${crate}.wasm`)
    )
  )
  const module = new WebAssembly.Module(bytes)
  if (WebAssembly.Module.imports(module).length) throw new Error(`${crate} has host imports`)
  const compressed = gzipSync(bytes, { level: 9 }).length
  if (profile === 'release' && compressed > limit)
    throw new Error(`Release ${crate} exceeds ${limit} bytes gzip: ${compressed}`)
  if (bytes.length > 512 * 1024) throw new Error(`${crate} exceeds 512 KiB: ${bytes.length}`)
  const names = new Set(WebAssembly.Module.exports(module).map(item => item.name))
  for (const name of ['memory', ...exports]) {
    if (!names.has(name)) throw new Error(`${crate} does not export ${name}`)
  }
  mkdirSync(directory, { recursive: true })
  const write = (file, contents) => {
    const path = join(directory, file)
    // An unchanged file keeps its time, so that watchers stay quiet.
    if (!existsSync(path) || !readFileSync(path).equals(contents)) writeFileSync(path, contents)
  }
  write(`${name}.wasm`, bytes)
  write(
    `${name}.ts`,
    Buffer.from(
      `// Generated from ${crate} (${profile} profile).\nexport const ${name}Bytes = '${bytes.toString('base64')}';\n`
    )
  )
  console.log(`${crate} (${profile}): ${bytes.length} bytes, ${compressed} gzip, no host imports`)
}

export const build = options =>
  buildModule(
    {
      crate: 'salp_molang_compiler',
      directory: fileURLToPath(new URL('../src/generated', import.meta.url)),
      name: 'compiler',
      exports: ['allocate', 'release', 'compile'],
      limit: 28 * 1024,
      optLevel: 's'
    },
    options
  )

/** Run `build` with the arguments of the script at `url`, if that was started. */
export function main(url, build) {
  if (!process.argv[1] || url !== pathToFileURL(resolve(process.argv[1])).href) return
  const args = process.argv.slice(2)
  if (args.some(arg => !['--offline', '--release'].includes(arg)))
    throw new Error(`Usage: node ${process.argv[1]} [--offline] [--release]`)
  build({ offline: args.includes('--offline'), release: args.includes('--release') })
}

main(import.meta.url, build)
