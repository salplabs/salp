import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const TOOLS = resolve(SCRIPTS, '../generated/.tools')

export const BINARYEN = 'version_133'
/** SHA-256 of each release archive. */
const ARCHIVES = {
  'darwin-arm64': [
    'arm64-macos',
    'ad66da82ac13f163e424b1643f16c6dfcccc98b5966296b43e52d3cab04f84a8'
  ],
  'darwin-x64': [
    'x86_64-macos',
    '13a9b90be775c6389ce3d1f879cb8627bea56708ba8c122983941d53a8199b95'
  ],
  'linux-x64': ['x86_64-linux', '2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489'],
  'linux-arm64': [
    'aarch64-linux',
    '89c07ea56faf38d0fbecf36ca8ec0721756716185f265b568e133d427f299bf8'
  ],
  'win32-x64': [
    'x86_64-windows',
    '17a2cbeac6b5693c5fbafab3838d3c65fd9c1eb38b05f5baec6c657e8c84995b'
  ],
  'win32-arm64': [
    'arm64-windows',
    '492a8e1847a0be1554bb9a7f384227981d60bc013aedc02d8ba1372c3943178c'
  ]
}

/** What rustc and wasm-bindgen emit; `--all-features` output does not load in V8. */
export const FEATURES = [
  'bulk-memory',
  'bulk-memory-opt',
  'nontrapping-float-to-int',
  'reference-types',
  'sign-ext',
  'mutable-globals',
  'multivalue'
].map(name => `--enable-${name}`)

// A merged callee makes more callers identical. Stop when a pass no longer
// shrinks the module. Keep hot Rust code and its inlining decisions intact.
export const OPTIMIZE = [
  ...FEATURES,
  // Remove redundant jumps and the empty blocks they leave before comparing functions.
  '--remove-unused-brs',
  '--vacuum',
  '--duplicate-function-elimination',
  '--remove-unused-module-elements',
  '--converge'
]

/** Path of the pinned `wasm-opt`, downloaded on first use. */
export async function ensureWasmOpt(offline) {
  const root = join(TOOLS, `binaryen-${BINARYEN}`)
  const tool = join(root, 'bin', process.platform === 'win32' ? 'wasm-opt.exe' : 'wasm-opt')
  if (existsSync(tool)) return tool
  const archive = ARCHIVES[`${process.platform}-${process.arch}`]
  if (!archive) throw new Error(`No wasm-opt for ${process.platform}-${process.arch}`)
  if (offline) throw new Error('wasm-opt is not downloaded yet; build once without --offline')
  const [platform, expected] = archive
  const url = `https://github.com/WebAssembly/binaryen/releases/download/${BINARYEN}/binaryen-${BINARYEN}-${platform}.tar.gz`
  console.log('+ download', url)
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Downloading ${url} failed (${response.status})`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) throw new Error(`${url} has SHA-256 ${actual}, expected ${expected}`)
  mkdirSync(TOOLS, { recursive: true })
  // Move a complete copy into place, so an interrupted extraction is never used.
  const staging = mkdtempSync(join(TOOLS, 'download-'))
  try {
    writeFileSync(join(staging, 'binaryen.tar.gz'), bytes)
    execFileSync('tar', ['-xzf', join(staging, 'binaryen.tar.gz'), '-C', staging])
    // Another build may have finished first.
    if (!existsSync(root)) renameSync(join(staging, `binaryen-${BINARYEN}`), root)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return tool
}
