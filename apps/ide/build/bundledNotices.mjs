import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { createRequire } from 'node:module'
import { fullLicenseText, sha256 } from '../../desktop/scripts/license-notices.mjs'
import {
  githubNotices,
  npmNotices,
  declaredNotices
} from '../../desktop/scripts/discover-notices.mjs'
import { prepareWasmNotices } from '../../desktop/scripts/native-notices.mjs'

const noticeName = /^(?:licen[sc]e|notice|copying|copyright|unlicense)(?:[._-].*)?$/i
/** Repository notice files every bundle carries. */
export const KNOWN_NOTICES = [
  'LICENSE',
  'crates/extension/LICENSE',
  'packages/model-viewer/LICENSE',
  'packages/ui/LICENSE-icons.txt',
  'packages/ui/LICENSE-mdi.txt',
  'packages/data/source/LICENSE',
  'packages/data/source/LICENSE.bridge-core',
  'packages/data/source/LICENSE-DOCS',
  'crates/typescript/licenses/LICENSE.tsrs',
  'crates/typescript/licenses/NOTICE.tsrs',
  'apps/ide/public/licenses/vgmstream.txt',
  'apps/desktop/src-tauri/src/dev_extensions/bridge.core.themes/LICENSE.txt'
]

/** Full available texts for modules actually emitted, plus repository asset notices. */
export function collectBundledNotices(
  root,
  moduleIds = [],
  native = null,
  { discover = true } = {}
) {
  const notices = new Map(),
    missing = new Set(),
    packages = new Map()
  function include(id, path) {
    if (!existsSync(path)) {
      missing.add(id)
      return
    }
    const info = lstatSync(path)
    if (!info.isFile() || info.size > 2 * 1024 * 1024)
      throw new Error(`Invalid or oversized notice: ${id}`)
    const text = readFileSync(path, 'utf8')
    notices.set(id, { id, text })
    return text
  }
  for (const path of KNOWN_NOTICES) include(path, join(root, path))
  if (existsSync(join(root, 'apps/ide/package.json'))) {
    const require = createRequire(join(root, 'apps/ide/package.json'))
    for (const name of ['lucide', 'mdi', 'simple-icons']) {
      const directory = dirname(require.resolve(`@iconify-json/${name}/icons.json`))
      const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
      const info = JSON.parse(readFileSync(join(directory, 'info.json'), 'utf8'))
      const match = info.license?.url?.match(
        /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/blob\/([^/]+)\//
      )
      if (!match) throw new Error(`Cannot discover icon license source for ${metadata.name}`)
      const files = githubNotices(root, match[1], match[2], `${metadata.name}@${metadata.version}`)
      if (!files.some(file => file.full))
        throw new Error(`Missing full icon licenses for ${metadata.name}`)
      for (const file of files)
        notices.set(`icons/${metadata.name}@${metadata.version}/${file.name}`, {
          id: `icons/${metadata.name}@${metadata.version}/${file.name}`,
          text: file.text,
          source: file.source
        })
    }
  }
  for (const id of moduleIds) {
    const clean = id.split('?')[0]
    if (!clean || !isAbsolute(clean) || !existsSync(clean)) continue
    let current = dirname(clean)
    while (current !== dirname(current)) {
      const manifest = join(current, 'package.json')
      if (existsSync(manifest)) {
        const metadata = JSON.parse(readFileSync(manifest, 'utf8'))
        if (metadata.name && metadata.version) packages.set(current, metadata)
        break
      }
      current = dirname(current)
    }
  }
  for (const [directory, metadata] of packages) {
    const id = `${metadata.name}@${metadata.version}`
    let full = false
    const walk = (path, depth, inLicenseDirectory = false) => {
      for (const name of readdirSync(path).sort()) {
        const entry = join(path, name),
          info = lstatSync(entry)
        if (
          info.isFile() &&
          !/\.(?:json|lock|png|jpe?g|wasm|zip|gz|xz)$/i.test(name) &&
          (noticeName.test(name) || inLicenseDirectory)
        ) {
          const text = include(`${id}/${relative(directory, entry).split('\\').join('/')}`, entry)
          // License directories often use the license identifier as the filename.
          if (text && fullLicenseText(name, text, inLicenseDirectory)) full = true
        }
        if (depth < 2 && info.isDirectory() && /^licen[sc]es?$|^notices?$/i.test(name))
          walk(entry, depth + 1, true)
      }
    }
    walk(directory, 0)
    // Workspace-owned code is covered by the root license unless it supplies its own.
    const location = relative(root, directory).split(sep)
    const workspace =
      !location.includes('node_modules') &&
      (id.startsWith('@salplabs/') || location[0] === 'packages')
    if (!full && !workspace) {
      if (!discover) {
        missing.add(`${id} (full license text)`)
        continue
      }
      const discovered = npmNotices(root, metadata)
      if (!discovered.some(file => file.full))
        discovered.push(
          ...declaredNotices(root, { ...metadata, manifest_path: join(directory, 'package.json') })
        )
      for (const file of discovered)
        notices.set(`${id}/${file.name}`, {
          id: `${id}/${file.name}`,
          text: file.text,
          source: file.source
        })
      if (!discovered.some(file => file.full)) missing.add(`${id} (full license text)`)
    }
  }
  if (native) {
    if (
      native.version !== 1 ||
      native.missing?.length ||
      native.cargoLockSha256 !== sha256(readFileSync(join(root, 'Cargo.lock'))) ||
      !Array.isArray(native.notices)
    )
      throw new Error('Native notice inventory is stale or incomplete')
    for (const item of native.notices) {
      if (
        typeof item.id !== 'string' ||
        typeof item.text !== 'string' ||
        (item.sha256 && item.sha256 !== sha256(item.text))
      )
        throw new Error('Invalid native notice text')
      notices.set(item.id, item)
    }
  }
  if (notices.size > 3000) throw new Error('Bundled notice inventory exceeds 3000 entries')
  const unique = new Map()
  for (const item of [...notices.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const digest = sha256(item.text),
      previous = unique.get(digest)
    const components = item.components ?? [item.id]
    const origins = item.origins ?? [
      { id: item.id, ...(item.source ? { source: item.source } : {}) }
    ]
    if (previous) {
      previous.components.push(...components)
      previous.origins.push(...origins)
    } else
      unique.set(digest, {
        ...item,
        sha256: digest,
        components: [...components],
        origins: [...origins]
      })
  }
  const result = {
    version: 1,
    coverage: native
      ? native.coverage + ' Full emitted frontend module and listed asset notices follow.'
      : 'Full emitted frontend module and listed asset texts. This browser build does not include native executables.',
    missing: [...missing].sort(),
    notices: [...unique.values()],
    ...(native
      ? {
          inventory: {
            target: native.target,
            rustc: native.rustc,
            cargoLockSha256: native.cargoLockSha256,
            packages: native.packages,
            binaries: native.binaries
          }
        }
      : {})
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 12 * 1024 * 1024)
    throw new Error('Bundled notice payload exceeds 12 MiB')
  return result
}

export function bundledNotices({ root, nativeFile = process.env.SALP_NATIVE_NOTICES }) {
  const native = () =>
    nativeFile ? JSON.parse(readFileSync(nativeFile, 'utf8')) : prepareWasmNotices({ root })
  return {
    name: 'salp-bundled-notices',
    generateBundle(_options, bundle) {
      const modules = Object.values(bundle).flatMap(entry =>
        entry.type === 'chunk' ? Object.keys(entry.modules) : []
      )
      const payload = collectBundledNotices(root, modules, native())
      if (nativeFile && payload.missing.length)
        throw new Error(`Missing desktop notice texts: ${payload.missing.join(', ')}`)
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/notices.json',
        source: JSON.stringify(payload)
      })
    },
    configureServer(server) {
      // Discovery is synchronous and may hit the network on a cold cache: run it once per server.
      let payload
      server.middlewares.use('/licenses/notices.json', (_request, response) => {
        payload ??= JSON.stringify(collectBundledNotices(root, [], native()))
        response.setHeader('Content-Type', 'application/json; charset=utf-8')
        response.end(payload)
      })
    }
  }
}
