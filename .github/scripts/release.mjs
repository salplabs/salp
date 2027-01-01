#!/usr/bin/env node
/** Local release metadata checks; this command does not publish anything. */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { parseArgs } from 'node:util'
import { parse } from 'smol-toml'
import { ROOT, isMain, run } from './commands.mjs'

const DESKTOP_CONFIG = 'apps/desktop/src-tauri/tauri.conf.json'
const VSCODE_MANIFEST = 'apps/vscode/package.json'

export const workspaceVersion = (root = ROOT) =>
  parse(readFileSync(join(root, 'Cargo.toml'), 'utf8')).workspace.package.version

export function checkTag(tag, root = ROOT) {
  const version = workspaceVersion(root)
  if (tag !== `v${version}`)
    throw new Error(`Release tag ${tag} differs from workspace version v${version}`)
  // The desktop updater compares against the bundled app version.
  const desktop = JSON.parse(readFileSync(join(root, DESKTOP_CONFIG), 'utf8')).version
  if (desktop !== version)
    throw new Error(`Desktop version ${desktop} differs from workspace version ${version}`)
  const extension = JSON.parse(readFileSync(join(root, VSCODE_MANIFEST), 'utf8')).version
  if (extension !== extensionVersion(version))
    throw new Error(`VS Code version ${extension} differs from workspace version ${version}`)
  return version
}

/**
 * Update channel of a release tag. Alphas and release candidates are on the
 * beta channel, so nobody has to switch before the stable release. Nightly tags come only from the nightly workflow.
 */
export function releaseChannel(tag) {
  const match = /^v\d+\.\d+\.\d+(?:-(alpha|beta|rc|nightly)\.\d+)?$/.exec(tag ?? '')
  if (!match)
    throw new Error(`Release tag ${tag} is not vX.Y.Z, -alpha.N, -beta.N, -rc.N or -nightly.N`)
  return match[1] === 'nightly' ? 'nightly' : match[1] ? 'beta' : 'stable'
}

/**
 * The VS Code stores only take versions like 1.2.3, so a prerelease says what it
 * is in the last number. It keeps the order of SemVer and stays clear of stable
 * versions: 1.2.3-alpha.4 is 1.2.310004, a beta 1.2.320004 and a release candidate
 * 1.2.330004. A nightly has its date, which is newer than all of them: 1.2.20270101.
 */
export function extensionVersion(version) {
  const [base, prerelease] = version.split('-')
  if (!prerelease) return base
  const [stage, number] = prerelease.split('.')
  if (stage === 'nightly') return base.replace(/\d+$/, number.slice(0, 8))
  if (Number(number) > 9999) throw new Error(`${version} has a number above 9999`)
  const rank = ['alpha', 'beta', 'rc'].indexOf(stage) + 1
  return base.replace(/\d+$/, patch => patch * 100_000 + rank * 10_000 + Number(number))
}

/** Order two tags or versions as SemVer does. */
export function compareVersions(a, b) {
  const [left, right] = [a, b].map(version => version.replace(/^v/, '').split('-'))
  const compare = (x = '', y = '') => x.localeCompare(y, 'en', { numeric: true })
  if (left[0] !== right[0]) return compare(left[0], right[0])
  // A prerelease comes before its release.
  return !left[1] - !right[1] || compare(left[1], right[1])
}

/** Whether `tag` is stable and no other stable tag is newer, unlike a patch for an older line. */
export function isLatest(tag, tags) {
  const newer = other => /^v\d+\.\d+\.\d+$/.test(other) && compareVersions(other, tag) > 0
  return releaseChannel(tag) === 'stable' && !tags.some(newer)
}

/**
 * Whether the websites show `tag`: they have the latest stable release, or until
 * there is one, the newest prerelease.
 */
export function isOnWeb(tag, tags) {
  if (releaseChannel(tag) !== 'beta') return isLatest(tag, tags)
  return !tags.some(
    other =>
      /^v\d+\.\d+\.\d+(-(alpha|beta|rc)\.\d+)?$/.test(other) &&
      (!other.includes('-') || compareVersions(other, tag) > 0)
  )
}

export function remoteTags(directory = ROOT) {
  const refs = run('git', ['ls-remote', '--tags', '--refs', 'origin'], {
    cwd: directory,
    stdio: 'pipe',
    encoding: 'utf8'
  }).stdout
  return Array.from(refs.matchAll(/refs\/tags\/(.+)/g), match => match[1])
}

/** Set the version of every product for a prerelease build; the lockfile follows separately. */
export function setVersion(version, root = ROOT) {
  releaseChannel(`v${version}`)
  const cargo = join(root, 'Cargo.toml')
  const manifest = readFileSync(cargo, 'utf8')
  const updated = manifest.replace(
    /(\[workspace\.package\][^[]*?\nversion = )"[^"]*"/,
    `$1"${version}"`
  )
  if (updated === manifest && parse(manifest).workspace.package.version !== version)
    throw new Error('Cargo.toml has no [workspace.package] version')
  writeFileSync(cargo, updated)
  for (const [file, own] of [
    [DESKTOP_CONFIG, version],
    [VSCODE_MANIFEST, extensionVersion(version)]
  ]) {
    const path = join(root, file)
    writeFileSync(path, readFileSync(path, 'utf8').replace(/("version":\s*)"[^"]*"/, `$1"${own}"`))
  }
}

/**
 * Nightly builds sort after every release of their base version, so they
 * target the next patch once the workspace version has a stable tag.
 */
export function nightlyVersion(version, released, date = new Date()) {
  const [major, minor, patch] = version.split(/[.-]/).map(Number)
  const stamp = date.toISOString().replace(/\D/g, '').slice(0, 12)
  return `${major}.${minor}.${released ? patch + 1 : patch}-nightly.${stamp}`
}

/** Updater targets (`{os}-{arch}` and `{os}-{arch}-{bundle}`) served by each signed asset. */
const UPDATER_ASSETS = [
  [/^salp-ide-(darwin-\w+)\.app\.tar\.gz$/, platform => [platform, `${platform}-app`]],
  [/^salp-ide-(linux-\w+)\.AppImage$/, platform => [platform, `${platform}-appimage`]],
  [/^salp-ide-(linux-\w+)\.deb$/, platform => [`${platform}-deb`]],
  [/^salp-ide-(windows-\w+)-setup\.exe$/, platform => [platform, `${platform}-nsis`]]
]

/** Write the Tauri updater `latest.json` for the signed desktop assets of one release. */
export function updaterManifest(directory, { version, repository, pubDate = new Date() }) {
  const platforms = {}
  for (const name of readdirSync(directory).sort()) {
    for (const [pattern, targets] of UPDATER_ASSETS) {
      const match = pattern.exec(name)
      if (!match) continue
      const entry = {
        signature: readFileSync(join(directory, `${name}.sig`), 'utf8').trim(),
        url: `https://github.com/${repository}/releases/download/v${version}/${name}`
      }
      for (const target of targets(match[1])) platforms[target] = entry
    }
  }
  if (!Object.keys(platforms).length) throw new Error(`No signed desktop bundles in ${directory}`)
  const manifest = { version, pub_date: pubDate.toISOString(), platforms }
  writeFileSync(join(directory, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

export function checksums(directory) {
  const files = readdirSync(directory)
    .filter(name => /^salp-/.test(name) && !name.endsWith('.sig'))
    .sort()
  if (!files.some(name => /^salp-(?!ide-).*\.tar\.gz$/.test(name)))
    throw new Error(`No CLI archives in ${directory}`)
  const result = files
    .map(
      name =>
        `${createHash('sha256')
          .update(readFileSync(join(directory, name)))
          .digest('hex')}  ${name}\n`
    )
    .join('')
  writeFileSync(join(directory, 'SHA256SUMS'), result)
  return result
}

if (isMain(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        tag: { type: 'string' },
        directory: { type: 'string', default: 'dist' },
        'skip-lock': { type: 'boolean', default: false },
        repository: { type: 'string', default: process.env.GITHUB_REPOSITORY ?? 'salplabs/salp' }
      }
    })
    if (positionals.length !== 1)
      throw new Error(
        'Usage: node .github/scripts/release.mjs check-tag --tag vVERSION | channel --tag vVERSION | is-latest --tag vVERSION | is-on-web --tag vVERSION | set-version --tag vVERSION [--skip-lock] | nightly-version | checksums [--directory dist] | updater-manifest --tag vVERSION [--directory dist]'
      )
    const tag = values.tag ?? process.env.GITHUB_REF_NAME
    if (positionals[0] === 'check-tag') console.log(`Release tag matches ${checkTag(tag)}`)
    else if (positionals[0] === 'channel') console.log(releaseChannel(tag))
    else if (positionals[0] === 'is-latest') console.log(isLatest(tag, remoteTags()))
    else if (positionals[0] === 'is-on-web') console.log(isOnWeb(tag, remoteTags()))
    else if (positionals[0] === 'set-version') {
      setVersion(tag.replace(/^v/, ''))
      // Workspace members carry the version in Cargo.lock; builds run with --locked.
      if (!values['skip-lock']) run('cargo', ['update', '--workspace'])
    } else if (positionals[0] === 'nightly-version') {
      const version = workspaceVersion()
      const base = version.split('-')[0]
      const released = run('git', ['tag', '--list', `v${base}`], {
        stdio: 'pipe',
        encoding: 'utf8'
      }).stdout.trim()
      console.log(nightlyVersion(version, Boolean(released)))
    } else if (positionals[0] === 'checksums')
      console.log(checksums(resolve(values.directory)).trimEnd())
    else if (positionals[0] === 'updater-manifest') {
      const version = checkTag(tag)
      const manifest = updaterManifest(resolve(values.directory), {
        version,
        repository: values.repository
      })
      console.log(Object.keys(manifest.platforms).join('\n'))
    } else throw new Error(`Unknown release metadata command: ${positionals[0]}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
