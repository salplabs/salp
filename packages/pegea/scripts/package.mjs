#!/usr/bin/env node
/**
 * Build the npm package `pegea` in `dist`: plain JavaScript with types and no
 * dependencies. Inside the repository, everything imports the sources instead.
 */
import { cpSync, globSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { productChangelog } from '../../../.github/scripts/changelog.mjs'
import { ROOT, run } from '../../../.github/scripts/commands.mjs'
import { workspaceVersion } from '../../../.github/scripts/release.mjs'

const NAME = 'pegea'
const REPOSITORY = 'https://github.com/salplabs/salp'
const DIRECTORY = 'packages/pegea'
const source = join(ROOT, DIRECTORY)
const output = join(source, 'dist')
/** The benchmarks need this repository. */
const INTERNAL = ['./bench']

const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
const version = workspaceVersion()
const entries = Object.entries(manifest.exports).filter(([name]) => !INTERNAL.includes(name))
const files = entries.flatMap(([, path]) =>
  globSync(path, { cwd: source }).filter(file => !file.endsWith('.test.ts'))
)

rmSync(output, { recursive: true, force: true })
run(
  'pnpm',
  [
    ...['exec', 'vp', 'pack', ...files, '--no-config', '--dts', '--unbundle', '--root', 'src'],
    ...['--platform', 'browser', '--no-fixed-extension', '--deps.always-bundle', '@salplabs/gpu'],
    ...['--tsconfig', 'tsconfig.package.json', '--out-dir', 'dist/lib', '--logLevel', 'warn']
  ],
  { cwd: source }
)

const built = (path, extension) => path.replace('./src/', './lib/').replace(/\.ts$/, extension)
const exports = entries.map(([name, path]) => [
  name,
  { types: built(path, '.d.ts'), default: built(path, '.js') }
])
writeFileSync(
  join(output, 'package.json'),
  `${JSON.stringify(
    {
      name: NAME,
      version,
      description: 'A fast code editor for the web that draws only what you see.',
      keywords: ['editor', 'code-editor', 'text-editor', 'webgpu'],
      homepage: `${REPOSITORY}/tree/main/${DIRECTORY}#readme`,
      bugs: `${REPOSITORY}/issues`,
      license: 'AGPL-3.0-only',
      repository: { type: 'git', url: `git+${REPOSITORY}.git`, directory: DIRECTORY },
      type: 'module',
      sideEffects: ['./lib/*/**'],
      exports: { ...Object.fromEntries(exports), './package.json': './package.json' }
    },
    null,
    2
  )}\n`
)
cpSync(join(ROOT, 'LICENSE'), join(output, 'LICENSE'))
writeFileSync(join(output, 'CHANGELOG.md'), productChangelog('Pegea', version))

// npm shows the README on its own, so its links have to lead back here.
const link = path => {
  if (/^(?:[a-z]+:|#)/.test(path)) return path
  const image = /\.(?:webp|png|svg)$/.test(path)
  const base = image
    ? `https://raw.githubusercontent.com/salplabs/salp/main/`
    : `${REPOSITORY}/blob/main/`
  return new URL(path, `${base}${DIRECTORY}/`).href
}
const readme = readFileSync(join(source, 'README.md'), 'utf8')
  .replaceAll(manifest.name, NAME)
  .replace(/(\]\()([^)\s]+)(\))/g, (_, before, path, after) => before + link(path) + after)
  .replace(/((?:src|href)=")([^"]+)(")/g, (_, before, path, after) => before + link(path) + after)
writeFileSync(join(output, 'README.md'), readme)

// Every entry has to load by itself, outside this repository's tools.
run(process.execPath, [
  '--input-type=module',
  '--eval',
  `for (const file of ${JSON.stringify(files.map(file => built(`./${file}`, '.js')))})
    await import(new URL(file, ${JSON.stringify(new URL('../dist/', import.meta.url).href)}))`
])
console.log(`Packaged ${NAME} ${version} in ${DIRECTORY}/dist`)
