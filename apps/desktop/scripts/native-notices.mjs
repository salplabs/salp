/** Generate target-specific notices from dependency sources and cached upstream texts. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { ROOT } from '../../../.github/scripts/commands.mjs'
import { cachedText, githubNotices, declaredNotices, legalCacheDir } from './discover-notices.mjs'
import { noticeFiles, sha256 } from './license-notices.mjs'

export function reachablePackages(metadata, names) {
  const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node])),
    ids = new Set()
  function visit(id) {
    if (ids.has(id)) return
    ids.add(id)
    for (const dependency of nodes.get(id)?.deps ?? [])
      if (dependency.dep_kinds.some(kind => kind.kind !== 'dev')) visit(dependency.pkg)
  }
  for (const name of names) {
    const pkg = metadata.packages.find(item => item.name === name && !item.source)
    if (!pkg) throw new Error(`Missing notice inventory root: ${name}`)
    visit(pkg.id)
  }
  return metadata.packages
    .filter(pkg => ids.has(pkg.id))
    .sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`))
}

export function collectCargoNotices(metadata, { root = ROOT, roots = ['salp_desktop'] } = {}) {
  const notices = [],
    packages = []
  for (const pkg of reachablePackages(metadata, roots)) {
    const id = `${pkg.name}@${pkg.version}`,
      directory = dirname(pkg.manifest_path)
    let files = noticeFiles(directory)
    if (!pkg.source) {
      const own = join(directory, 'LICENSE')
      const notice = existsSync(own) ? relative(root, own).split('\\').join('/') : 'LICENSE'
      packages.push({ id, license: pkg.license, source: 'Salp workspace', notices: [notice] })
      continue
    }
    if (
      pkg.license_file &&
      existsSync(pkg.license_file) &&
      !files.some(file => file.path === pkg.license_file)
    ) {
      const text = readFileSync(pkg.license_file, 'utf8')
      files.push({
        path: pkg.license_file,
        name: basename(pkg.license_file),
        text,
        sha256: sha256(text),
        full: text.length > 80
      })
    }
    // Git workspace members inherit the exact checked-out upstream root notices.
    if (!files.some(file => file.full) && pkg.source.startsWith('git+')) {
      let current = dirname(directory)
      for (let level = 0; level < 5; level++, current = dirname(current)) {
        const inherited = noticeFiles(current, { depth: 0 })
        if (inherited.some(file => file.full)) {
          files = [...files, ...inherited]
          break
        }
      }
    }
    if (!files.some(file => file.full)) {
      const vcsPath = join(directory, '.cargo_vcs_info.json')
      const revision = existsSync(vcsPath)
        ? JSON.parse(readFileSync(vcsPath, 'utf8')).git?.sha1
        : pkg.source.split('#')[1]
      if (revision && pkg.repository?.includes('github.com'))
        files.push(...githubNotices(root, pkg.repository, revision))
      if (!files.some(file => file.full)) files.push(...declaredNotices(root, pkg))
    }
    if (!files.some(file => file.full)) throw new Error(`Full license text unavailable for ${id}`)
    const ids = []
    for (const file of files) {
      const noticeId = `cargo/${id}/${file.name}`
      ids.push(noticeId)
      notices.push({
        id: noticeId,
        text: file.text,
        source: file.source ?? pkg.source,
        sha256: file.sha256
      })
    }
    packages.push({ id, license: pkg.license, source: pkg.source, notices: ids })
  }
  return { notices, packages }
}

export function rustLibraryNotice(sysroot, { root = ROOT, version } = {}) {
  const source = join(sysroot, 'share/doc/rust/COPYRIGHT-library.html')
  let html
  if (existsSync(source)) html = readFileSync(source, 'utf8')
  else if (version) {
    const host = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)?.[1]
    if (!host) throw new Error('Rust host is unavailable')
    const url = `https://static.rust-lang.org/dist/rustc-${version}-${host}.tar.xz`
    const digest = cachedText(root, url + '.sha256').split(/\s/)[0]
    const archive = join(legalCacheDir(root), `rustc-${version}-${host}.tar.xz`)
    if (!existsSync(archive)) {
      if (process.env.SALP_LICENSES_OFFLINE === '1')
        throw new Error('Rust standard-library notice archive is missing while offline')
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import { writeFileSync } from "node:fs"; const r = await fetch(process.argv[1], { signal: AbortSignal.timeout(60000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); writeFileSync(process.argv[2], Buffer.from(await r.arrayBuffer()));',
          url,
          `${archive}.${process.pid}.tmp`
        ],
        { timeout: 65000 }
      )
      // The cache is shared across worktrees; publish only complete downloads.
      renameSync(`${archive}.${process.pid}.tmp`, archive)
    }
    if (!/^[a-f0-9]{64}$/.test(digest) || sha256(readFileSync(archive)) !== digest)
      throw new Error('Rust notice archive checksum mismatch')
    const entry = execFileSync('tar', ['-tJf', archive], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024
    })
      .split('\n')
      .find(path => path.endsWith('/share/doc/rust/COPYRIGHT-library.html'))
    if (!entry)
      throw new Error('Rust standard-library notices are missing from the official archive')
    html = execFileSync('tar', ['-xJOf', archive, entry], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024
    })
  } else throw new Error('Rust standard-library notices are missing')
  // This upstream document embeds its complete notices in plain preformatted sections.
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  const text = html
    .replace(/<\/(?:p|h[1-6]|li|pre|summary|details)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (_match, entity) => {
      if (entity.startsWith('#'))
        return String.fromCodePoint(
          entity[1].toLowerCase() === 'x'
            ? parseInt(entity.slice(2), 16)
            : parseInt(entity.slice(1), 10)
        )
      if (!(entity in named)) throw new Error(`Unrecognized Rust notice entity: ${entity}`)
      return named[entity]
    })
    .trim()
  return {
    id: 'rust-standard-library/COPYRIGHT-library',
    text,
    source: 'Pinned rustc toolchain COPYRIGHT-library.html',
    sha256: sha256(text)
  }
}

function sourceReference(pkg) {
  const id = pkg.id
  if (pkg.source.startsWith('registry+')) {
    const at = id.lastIndexOf('@'),
      name = id.slice(0, at),
      version = id.slice(at + 1)
    return `https://static.crates.io/crates/${name}/${name}-${version}.crate`
  }
  if (pkg.source.startsWith('git+https://github.com/')) {
    const [repository, revision] = pkg.source.slice(4).split('#')
    return `${repository.split('?')[0].replace(/\.git$/, '')}/tree/${revision}`
  }
  return pkg.source
}

function cargoMetadata(root, platform) {
  return JSON.parse(
    execFileSync(
      'cargo',
      ['metadata', '--locked', '--format-version', '1', '--filter-platform', platform],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    )
  )
}

function standardLibrary(root, rustc) {
  const rustVersion = rustc.match(/^rustc ([0-9.]+)/)?.[1]
  if (!rustVersion) throw new Error('Pinned Rust compiler version is unavailable')
  const std = rustLibraryNotice(
    execFileSync('rustc', ['--print', 'sysroot'], { cwd: root, encoding: 'utf8' }).trim(),
    { root, version: rustVersion }
  )
  const stdPackage = {
    id: `rust-standard-library@${rustVersion}`,
    license: 'MIT OR Apache-2.0 and embedded third-party terms',
    source: `https://github.com/rust-lang/rust/tree/${rustVersion}/library`,
    notices: [std.id]
  }
  return { std, stdPackage }
}

// Both installers and salp upgrade already carry LICENSE beside the executable.
export function cliLicense(metadata, std) {
  const { packages, notices } = collectCargoNotices(metadata, { roots: ['salp_cli'] })
  if (!notices.length) throw new Error('Missing CLI dependency notices')
  const files = new Set([
    'LICENSE',
    ...packages.filter(pkg => pkg.source === 'Salp workspace').flatMap(pkg => pkg.notices),
    'crates/typescript/licenses/LICENSE.tsrs',
    'crates/typescript/licenses/NOTICE.tsrs'
  ])
  return [
    ...Array.from(files, id => ({ id, text: readFileSync(join(ROOT, id), 'utf8') })),
    ...notices,
    std
  ]
    .map(({ id, text }) => {
      if (!text.trim() && files.has(id)) throw new Error('Empty CLI notice: ' + id)
      return id === 'LICENSE' ? text : id + '\n\n' + text
    })
    .join('\n\n')
}

export function prepareCliNotices() {
  const rustc = execFileSync('rustc', ['-vV'], { cwd: ROOT, encoding: 'utf8' })
  const target = rustc.match(/^host: (.+)$/m)?.[1]
  if (!target) throw new Error('Rust host is unavailable')
  const metadata = cargoMetadata(ROOT, target)
  return { metadata, license: cliLicense(metadata, standardLibrary(ROOT, rustc).std) }
}

export function prepareWasmNotices({ root = ROOT } = {}) {
  const metadata = cargoMetadata(root, 'wasm32-unknown-unknown')
  const wasm = collectCargoNotices(metadata, { root, roots: ['salp_wasm'] })
  const rustc = execFileSync('rustc', ['-vV'], { cwd: root, encoding: 'utf8' }).split('\n')[0]
  const { std, stdPackage } = standardLibrary(root, rustc)
  const packages = wasm.packages.concat(stdPackage)
  const source = sourceNotice(
    packages,
    'Source references for the bundled open-source WebAssembly dependencies:'
  )
  return {
    version: 1,
    target: 'wasm32-unknown-unknown',
    rustc,
    cargoLockSha256: sha256(readFileSync(join(root, 'Cargo.lock'))),
    coverage:
      'Full publisher-provided license/copyright/NOTICE texts for the locked WebAssembly dependency graph and pinned Rust standard library, including conservative build-tool dependencies. This browser build does not include native executables.',
    packages,
    binaries: [],
    missing: [],
    notices: wasm.notices.concat(std, source)
  }
}

function sourceNotice(packages, header) {
  const text =
    header +
    '\n\n' +
    packages
      .filter(pkg => pkg.source !== 'Salp workspace')
      .map(pkg => `${pkg.id}: ${sourceReference(pkg)}`)
      .sort()
      .join('\n')
  return { id: 'SOURCE-AVAILABILITY.txt', text, sha256: sha256(text) }
}

export function prepareNativeNotices(requested = process.env.TAURI_ENV_TARGET_TRIPLE) {
  const rustc = execFileSync('rustc', ['-vV'], { cwd: ROOT, encoding: 'utf8' })
  const target = requested || rustc.match(/^host: (.+)$/m)?.[1]
  if (!/^[a-z0-9_-]+$/.test(target ?? ''))
    throw new Error('A valid native notice target is required')
  const native = collectCargoNotices(cargoMetadata(ROOT, target))
  const wasm = collectCargoNotices(cargoMetadata(ROOT, 'wasm32-unknown-unknown'), {
    roots: ['salp_wasm']
  })
  const sidecarPath = join(ROOT, 'target/agent-host/notices.json')
  if (!existsSync(sidecarPath))
    throw new Error('Agent host notice inventory is missing; stage agent resources first.')
  const sidecars = JSON.parse(readFileSync(sidecarPath, 'utf8'))
  if (
    sidecars.version !== 1 ||
    sidecars.missing?.length ||
    !Array.isArray(sidecars.notices) ||
    !Array.isArray(sidecars.binaries)
  )
    throw new Error('Agent host notices are incomplete')
  const { std, stdPackage } = standardLibrary(ROOT, rustc)
  const packages = [
    ...new Map(
      [...native.packages, ...wasm.packages, stdPackage, ...(sidecars.packages ?? [])].map(item => [
        item.id,
        item
      ])
    ).values()
  ]
  const source = sourceNotice(
    packages,
    'Source references for bundled open-source dependency components. Versions and source revisions below are preserved from the locked build and pinned provider inventories. Provider service/account terms are separate from these notices.'
  )
  const notices = [
    ...new Map(
      [...native.notices, ...wasm.notices, std, ...sidecars.notices, source].map(item => [
        item.id,
        item
      ])
    ).values()
  ].sort((a, b) => a.id.localeCompare(b.id))
  const result = {
    version: 1,
    target,
    rustc: rustc.split('\n')[0],
    cargoLockSha256: sha256(readFileSync(join(ROOT, 'Cargo.lock'))),
    coverage:
      'Full publisher-provided license/copyright/NOTICE texts for the locked target-specific native and WebAssembly dependency graphs (including conservative build-tool dependencies), Rust standard library, bundled agent host modules. Node, Claude Code and Codex are user-installed and are not distributed with Salp. OS-provided system frameworks are not redistributed.',
    packages,
    binaries: sidecars.binaries,
    missing: [],
    notices
  }
  const bytes = JSON.stringify(result)
  if (Buffer.byteLength(bytes) > 12 * 1024 * 1024 || notices.length > 3000)
    throw new Error('Native notice inventory exceeds bounds')
  const file = join(ROOT, 'target/legal/native-notices.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  return { file, count: notices.length, target }
}

if (import.meta.main) {
  try {
    const { count, target } = prepareNativeNotices()
    console.log(`Staged ${count} native/WASM/agent host notices for ${target}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
