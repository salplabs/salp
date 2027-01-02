/** Check what survives linking. Rust archives also contain metadata and unused code. */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { orderArguments, orderReport } from './cli-order.mjs'
import { run } from './commands.mjs'

// Apple Silicon, pinned Rust release profile. Thin LTO attributes inlined code
// to the caller. The file and section caps cover code moved between crates.
export const limits = {
  executable: 40_900_000,
  text: 34_300_000,
  salp_cli: 2_200_000,
  salp_service: 1_050_000,
  salp_extension_store: 132_000,
  salp_bedrock: 1_330_000,
  salp_bedrock_catalog: 1_260_000,
  salp_bedrock_bundle: 685_000,
  salp_analysis: 1_890_000,
  salp_project: 940_000,
  salp_workspace: 458_000,
  salp_lsp: 735_000,
  salp_json: 332_000,
  salp_source: 49_000,
  salp_syntax: 27_000,
  salp_typescript: 419_000,
  salp_bundler: 594_000
}

export function codeSizes(map, executable) {
  const sizes = { executable }
  const owners = new Map()
  let start, end
  for (const line of map.split('\n')) {
    if (line.startsWith('# Dead Stripped Symbols:')) break
    if (line.startsWith('[')) {
      // Thin LTO wraps library objects as salp.<crate>-<hash>.<codegen unit>.
      const object = /^\[\s*(\d+)\] .*\/salp\.(salp_\w+)-[a-f0-9]+\./.exec(line)
      if (object) owners.set(object[1], object[2])
      else {
        const cli = /^\[\s*(\d+)\] .*\/salp\.salp\.[a-f0-9]+-cgu\./.exec(line)
        if (cli) owners.set(cli[1], 'salp_cli')
      }
    } else if (line.endsWith('__text')) {
      const section = /^(0x\w+)\s+(0x\w+)\s+__TEXT\s+__text$/.exec(line)
      if (!section) continue
      start = Number(section[1])
      sizes.text = Number(section[2])
      end = start + sizes.text
    } else if (start !== undefined && line.startsWith('0x')) {
      const symbol = /^(0x\w+)\s+(0x\w+)\s+\[\s*(\d+)\]/.exec(line)
      if (!symbol || Number(symbol[1]) < start || Number(symbol[1]) >= end) continue
      const owner = owners.get(symbol[3])
      if (owner) sizes[owner] = (sizes[owner] ?? 0) + Number(symbol[2])
    }
  }
  return sizes
}

export function checkSizes(sizes, budgets = limits) {
  const failures = []
  for (const [name, cap] of Object.entries(budgets)) {
    const bytes = sizes[name]
    if (!Number.isSafeInteger(bytes) || bytes <= 0) failures.push(`${name}: missing size`)
    else if (bytes > cap) failures.push(`${name}: ${bytes} exceeds ${cap} bytes by ${bytes - cap}`)
  }
  if (failures.length) throw new Error(failures.join('\n'))
}

/** Settings only the shipped Apple Silicon executable is built with. They leave
 * its instructions alone and remove 6 MB around them. */
export function releaseEnvironment(sysroot, env = process.env) {
  const linker = join(sysroot, 'lib/rustlib/aarch64-apple-darwin/bin/gcc-ld/ld64.lld')
  const flags = [
    // Apple's compact unwind format describes a function's body, not the inside
    // of its epilogue. rustc's asynchronous tables cover both, which forces a
    // DWARF record per function. A panic only ever starts at a call.
    '-Zuse-sync-unwind=yes',
    // LLVM also keeps DWARF for personality routines it does not know.
    '-Cllvm-args=-emit-compact-unwind-non-canonical=true',
    // Fold functions with the same code: copies of one generic for types that
    // are laid out alike. Rust promises no distinct function addresses.
    `-Clink-arg=--ld-path=${linker}`,
    '-Clink-arg=-Wl,--icf=all'
  ]
  return {
    ...env,
    // `-Z` needs it on the pinned stable compiler. Recheck the first flag, and
    // the size below, with every toolchain update.
    RUSTC_BOOTSTRAP: '1',
    RUSTFLAGS: [env.RUSTFLAGS, ...flags].filter(Boolean).join(' ')
  }
}

export function buildCli(flags = []) {
  const args = ['-p', 'salp_cli', '--bin', 'salp', '--release', '--locked', ...flags]
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    run('cargo', ['build', ...args])
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'salp-size-'))
  try {
    const map = join(dir, 'salp.map')
    const sysroot = run('rustc', ['--print', 'sysroot'], { stdio: 'pipe', encoding: 'utf8' })
    const env = releaseEnvironment(sysroot.stdout.trim())
    run('cargo', ['rustc', ...args, '--', ...orderArguments(), '-C', `link-arg=-Wl,-map,${map}`], {
      env
    })
    console.log(orderReport(map))
    const { target_directory: target } = JSON.parse(
      run('cargo', ['metadata', '--locked', '--format-version', '1', '--no-deps', ...flags], {
        stdio: 'pipe',
        encoding: 'utf8'
      }).stdout
    )
    const sizes = codeSizes(
      readFileSync(map, 'utf8'),
      statSync(join(target, 'release', 'salp')).size
    )
    console.table(
      Object.keys(limits).map(name => ({ name, bytes: sizes[name], limit: limits[name] }))
    )
    checkSizes(sizes)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) buildCli(process.argv.slice(2))
