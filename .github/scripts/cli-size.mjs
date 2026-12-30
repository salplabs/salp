/** Check what survives linking. Rust archives also contain metadata and unused code. */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isMain, run } from './commands.mjs'

// Apple Silicon, pinned Rust release profile. Thin LTO attributes inlined code
// to the caller. The file and section caps cover code moved between crates.
export const limits = {
  executable: 53_000_000,
  text: 37_400_000,
  salp_cli: 2_220_000,
  salp_service: 1_100_000,
  salp_bedrock: 1_450_000,
  salp_bedrock_catalog: 1_345_000,
  salp_analysis: 2_140_000,
  salp_project: 1_010_000,
  salp_workspace: 915_000,
  salp_lsp: 780_000,
  salp_json: 375_000,
  salp_source: 60_000,
  salp_syntax: 50_000,
  salp_typescript: 495_000,
  salp_bundler: 630_000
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

export function buildCli(flags = []) {
  const args = ['-p', 'salp_cli', '--bin', 'salp', '--release', '--locked', ...flags]
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    run('cargo', ['build', ...args])
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'salp-size-'))
  try {
    const map = join(dir, 'salp.map')
    run('cargo', ['rustc', ...args, '--', '-C', `link-arg=-Wl,-map,${map}`])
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

if (isMain(import.meta.url)) buildCli(process.argv.slice(2))
