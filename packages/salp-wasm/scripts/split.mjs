/**
 * Split an engine into the functions an ordinary session runs and the rest.
 *
 * Binaryen's `wasm-split` instruments the engine, `record.mjs` runs a session on
 * it, and the functions that never ran move to a module that `deferred.js` loads
 * on first use. The recording fits only the binary it was made from.
 */
import { spawnSync } from 'cross-spawn'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const TOOLS = resolve(SCRIPTS, '../generated/.tools')

const BINARYEN = 'version_133'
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
const FEATURES = [
  'bulk-memory',
  'bulk-memory-opt',
  'nontrapping-float-to-int',
  'reference-types',
  'sign-ext',
  'mutable-globals',
  'multivalue'
].map(name => `--enable-${name}`)

/**
 * Copies of the project files in each recording. Small and large projects run
 * different code, and scheduling varies between sessions of the same size.
 */
const RECORDINGS = [0, 0, 60]

function run(command, args) {
  console.log('+', command, ...args)
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`)
}

/** Path of the pinned `wasm-split`, downloaded on first use. */
export async function ensureWasmSplit(offline) {
  const root = join(TOOLS, `binaryen-${BINARYEN}`)
  const tool = join(root, 'bin', process.platform === 'win32' ? 'wasm-split.exe' : 'wasm-split')
  if (existsSync(tool)) return tool
  const archive = ARCHIVES[`${process.platform}-${process.arch}`]
  if (!archive) throw new Error(`No wasm-split for ${process.platform}-${process.arch}`)
  if (offline) throw new Error('wasm-split is not downloaded yet; build once without --offline')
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
    run('tar', ['-xzf', join(staging, 'binaryen.tar.gz'), '-C', staging])
    // Another build may have finished first.
    if (!existsSync(root)) renameSync(join(staging, `binaryen-${BINARYEN}`), root)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return tool
}

/** What the split depends on besides the engine itself. */
export function splitInputs(bedrockData) {
  const support = ['memoryProject.mjs', 'frames.mjs'].map(name => `../smoke/support/${name}`)
  const versions = '../../../crates/bedrock/bedrock_data/minecraftVersions.json'
  const recorded = ['split.mjs', 'record.mjs', versions, ...support]
  return [BINARYEN, bedrockData, ...recorded.map(name => readFileSync(join(SCRIPTS, name), 'utf8'))]
}

/** Split `<name>_bg.wasm` in `directory` and connect the halves in `<name>.js`. */
export async function splitEngine(directory, name, { offline, keepNames }) {
  const wasmSplit = await ensureWasmSplit(offline)
  const engine = join(directory, `${name}_bg.wasm`)
  const whole = join(directory, 'whole.wasm')
  const profile = join(directory, 'merged.profile')
  renameSync(engine, whole)
  // `record.mjs` loads the instrumented engine through the unmodified bindings.
  run(wasmSplit, ['--instrument', ...FEATURES, whole, '-o', engine])
  const recordings = RECORDINGS.map((_, index) => join(directory, `${index}.profile`))
  for (const [index, copies] of RECORDINGS.entries())
    run(process.execPath, [
      join(SCRIPTS, 'record.mjs'),
      directory,
      name,
      recordings[index],
      String(copies)
    ])
  run(wasmSplit, ['--merge-profiles', ...recordings, '-o', profile])
  const secondary = join(directory, 'deferred.wasm')
  run(wasmSplit, [
    '--split',
    ...FEATURES,
    whole,
    `--profile=${profile}`,
    '-o1',
    engine,
    '-o2',
    secondary,
    '--import-namespace=primary',
    '--placeholder-namespace=placeholder',
    ...(keepNames ? ['-g'] : [])
  ])
  for (const file of [whole, profile, ...recordings]) rmSync(file)
  // The halves fit only each other. A name of its own keeps a page that is open
  // during a deployment from loading the next release's half.
  const hash = createHash('sha256').update(readFileSync(secondary)).digest('hex').slice(0, 8)
  const deferred = `${name}_deferred-${hash}.wasm`
  renameSync(secondary, join(directory, deferred))
  declareDeferredUrl(directory, `new URL('./${deferred}', import.meta.url).href`)
  const bindings = join(directory, `${name}.js`)
  writeFileSync(
    bindings,
    connectDeferred(readFileSync(bindings, 'utf8'), new WebAssembly.Module(readFileSync(engine)))
  )
  declareProvide(directory, name)
}

/** Give wasm-bindgen's bindings the placeholders of a split engine. */
export function connectDeferred(bindings, primary) {
  const declaration = 'function __wbg_get_imports()'
  if (bindings.split(declaration).length !== 2)
    throw new Error('wasm-bindgen output changed: expected one __wbg_get_imports')
  const namespaces = new Set(
    WebAssembly.Module.imports(primary)
      .map(entry => entry.module)
      .filter(module => module.startsWith('placeholder'))
  )
  // wasm-split adds the placeholder table after the engine's own tables.
  const table = WebAssembly.Module.exports(primary)
    .filter(entry => entry.kind === 'table')
    .at(-1)?.name
  if (namespaces.size !== 1 || !table) throw new Error('wasm-split output changed')
  const [namespace] = namespaces
  return `import { createDeferredEngine } from '../../deferred.js'
import { deferredWasmUrl } from './deferred-url.js'
${bindings.replace(declaration, 'function __engine_imports()')}
const __deferred = createDeferredEngine({
  url: deferredWasmUrl,
  table: ${JSON.stringify(table)},
  primary: () => wasm,
  imports: __engine_imports
})
export const provideDeferredModule = __deferred.provide
function __wbg_get_imports() {
  return { ...__engine_imports(), ${JSON.stringify(namespace)}: __deferred.placeholders }
}
`
}

/** Development engines stay whole; they export the same names. */
export function declareWhole(directory, name) {
  declareDeferredUrl(directory, 'null')
  appendFileSync(join(directory, `${name}.js`), '\nexport function provideDeferredModule() {}\n')
  declareProvide(directory, name)
}

/** The page imports only this URL, without the engine's bindings. */
function declareDeferredUrl(directory, expression) {
  writeFileSync(
    join(directory, 'deferred-url.js'),
    `export const deferredWasmUrl = ${expression}\n`
  )
  writeFileSync(
    join(directory, 'deferred-url.d.ts'),
    `/** The functions left out of the main engine; \`null\` when it is whole. */
export const deferredWasmUrl: string | null
`
  )
}

function declareProvide(directory, name) {
  appendFileSync(
    join(directory, `${name}.d.ts`),
    `
/** Hand over the compiled deferred module, so that its first use needs no request. */
export function provideDeferredModule(module: WebAssembly.Module): void
`
  )
}
