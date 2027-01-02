#!/usr/bin/env node
/** Exercise a downloadable CLI and the real bootstrap installer outside the source checkout. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  cpSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { extract, list } from 'tar'
import AdmZip from 'adm-zip'
import { ROOT } from './commands.mjs'
import { createArchive } from './package-cli.mjs'
import { digest, main, required, run, stopChild } from './performance.mjs'

export async function extractArchive(archive, cwd) {
  const safe = (path, type) =>
    !isAbsolute(path) && !path.split(/[\\/]/).includes('..') && ['File', 'Directory'].includes(type)
  let invalid
  // Validate every member before writing any of them.
  await list({
    file: archive,
    strict: true,
    onEntry(entry) {
      if (!safe(entry.path, entry.type)) invalid = entry.path
    }
  })
  if (invalid) throw new Error(`Unsafe CLI archive member: ${invalid}`)
  await extract({
    file: archive,
    cwd,
    strict: true,
    filter: (path, entry) => safe(path, entry.type)
  })
}
async function checked(args, cwd, env, success = true) {
  const result = await run(args[0], args.slice(1), { cwd, env, check: false, timeout: 90000 })
  assert.equal(
    result.status === 0,
    success,
    `${args.join(' ')}: exit ${result.status}\n${result.stdout}\n${result.stderr}`
  )
  return result
}
async function waitFor(predicate, child, log) {
  const deadline = performance.now() + 30000
  while (performance.now() < deadline && child.exitCode === null && child.signalCode === null) {
    if (predicate()) return
    await delay(100)
  }
  throw new Error(`watch did not reach expected state:\n${readFileSync(log, 'utf8')}`)
}
async function smoke(archive) {
  archive = resolve(archive)
  assert.equal(statSync(archive).isFile(), true)
  const env = { ...process.env, NO_COLOR: '1' }
  for (const key of ['SALP_BEDROCK_DATA', 'SALP_INSTALL_DIR', 'SALP_RELEASE_BASE_URL'])
    delete env[key]
  const binary = process.platform === 'win32' ? 'salp.exe' : 'salp',
    root = mkdtempSync(join(tmpdir(), 'salp-release-smoke-'))
  try {
    const extracted = join(root, 'extracted')
    mkdirSync(extracted)
    await extractArchive(archive, extracted)
    const bundles = readdirSync(extracted).filter(name => /^salp-bedrock-.*\.bin$/.test(name))
    assert.equal(bundles.length, 1, JSON.stringify(bundles))
    for (const name of [
      binary,
      'LICENSE',
      'bedrock-LICENSE',
      'bedrock-LICENSE.bridge-core',
      'bedrock-LICENSE-DOCS',
      'bedrock-README.md'
    ])
      assert.equal(statSync(join(extracted, name)).isFile(), true, name)
    const license = readFileSync(join(extracted, 'LICENSE'), 'utf8')
    for (const notice of [
      'cargo/oxc_formatter@',
      'cargo/self_cell@',
      'LICENSE.tsrs',
      'NOTICE.tsrs'
    ])
      assert.ok(license.includes(notice), 'Missing CLI notice: ' + notice)
    const served = join(root, 'releases')
    mkdirSync(served)
    const servedArchive = join(served, basename(archive)),
      sums = join(served, 'SHA256SUMS'),
      checksum = digest(archive)
    cpSync(archive, servedArchive)
    const setChecksum = hash => writeFileSync(sums, `${hash}  ${basename(archive)}\n`)
    setChecksum(checksum)
    const server = createServer((request, response) => {
      const name = request.url?.slice(1)
      if (![basename(archive), 'SHA256SUMS'].includes(name)) return response.writeHead(404).end()
      createReadStream(join(served, name))
        .on('error', () => response.destroy())
        .pipe(response)
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const installEnv = {
      ...env,
      SALP_INSTALL_DIR: join(root, 'installation'),
      SALP_NO_MODIFY_PATH: '1',
      SALP_RELEASE_BASE_URL: `http://127.0.0.1:${server.address().port}`
    }
    const installer =
      process.platform === 'win32'
        ? ['pwsh', '-NoProfile', '-File', join(ROOT, 'scripts/install.ps1'), '-NoModifyPath']
        : ['sh', join(ROOT, 'scripts/install.sh')]
    const installed = join(root, 'installation/bin'),
      salp = join(installed, binary),
      invoke = (args, cwd = root, success = true) => checked([salp, ...args], cwd, env, success)
    let version
    try {
      await checked(installer, root, installEnv)
      assert.equal(existsSync(join(root, 'installation/INSTALLER_MANAGED')), true)
      version = (await invoke(['--version'])).stdout.trim()
      assert.match(version, /^salp /)
      assert.equal(bundles[0], `salp-bedrock-${version.slice(5)}.bin`)
      for (const args of [['--help'], ['check-data'], ['completions', 'bash']]) await invoke(args)
      const installedBytes = () =>
        Object.fromEntries(
          readdirSync(installed)
            .filter(name => statSync(join(installed, name)).isFile())
            .map(name => [name, digest(join(installed, name))])
        )
      const before = installedBytes()
      setChecksum('0'.repeat(64))
      const failed = await checked(installer, root, installEnv, false)
      assert.match(failed.stdout + failed.stderr, /checksum/i)
      setChecksum(checksum)
      assert.deepEqual(installedBytes(), before)
      await checked(installer, root, installEnv)
      for (const defect of ['missing-data', 'corrupt-data', 'missing-license']) {
        const stage = join(root, defect)
        cpSync(extracted, stage, { recursive: true })
        if (defect === 'missing-data') rmSync(join(stage, bundles[0]))
        if (defect === 'missing-license') rmSync(join(stage, 'LICENSE'))
        if (defect === 'corrupt-data') writeFileSync(join(stage, bundles[0]), 'corrupt resource')
        await createArchive(servedArchive, stage)
        setChecksum(digest(servedArchive))
        await checked(installer, root, installEnv, false)
        assert.deepEqual(installedBytes(), before, defect)
      }
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    const data = join(installed, bundles[0]),
      saved = readFileSync(data)
    for (const content of [null, Buffer.from('corrupt resource')]) {
      if (content === null) rmSync(data)
      else writeFileSync(data, content)
      await invoke(['--version'])
      await invoke(['--help'])
      assert.match((await invoke(['check-data'], root, false)).stderr, /Bedrock/)
    }
    writeFileSync(data, saved)
    await invoke(['create', 'smoke-addon', '--non-interactive'])
    const project = join(root, 'smoke-addon')
    await invoke(['check', '--fix'], project)
    const report = JSON.parse((await invoke(['check', '--json'], project)).stdout)
    assert.equal(report !== null && typeof report === 'object' && !Array.isArray(report), true)
    const source = join(project, 'BP/functions/salp_smoke.mcfunction'),
      script = join(project, 'BP/scripts/smoke.ts'),
      generator = join(project, 'BP/smoke.gen.js')
    mkdirSync(join(project, 'BP/functions'), { recursive: true })
    mkdirSync(join(project, 'BP/scripts'), { recursive: true })
    writeFileSync(source, 'say salp-smoke-one\r\n')
    writeFileSync(script, 'const message: string = "salp-smoke"; console.log(message);\n')
    const manifestPath = join(project, 'BP/manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.modules.push({
      type: 'script',
      uuid: '11111111-1111-4111-8111-111111111111',
      version: [1, 0, 0],
      entry: 'scripts/smoke.js'
    })
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(generator, 'export default { generated: "salp-smoke" };\n')
    await invoke(['build', '--mode', 'production', '--strict'], project)
    assert.deepEqual(
      readFileSync(join(project, 'target/release/BP/functions/salp_smoke.mcfunction')),
      readFileSync(source)
    )
    assert.equal(existsSync(join(project, 'target/release/BP/scripts/smoke.js')), true)
    assert.deepEqual(
      JSON.parse(readFileSync(join(project, 'target/release/BP/smoke.gen.js.json'), 'utf8')),
      { generated: 'salp-smoke' }
    )
    await invoke(['dev', '--once'], project)
    const log = join(root, 'watch.log')
    writeFileSync(log, '')
    const child = spawn(salp, ['dev'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const append = chunk => writeFileSync(log, chunk, { flag: 'a' })
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    let spawnError
    child.once('error', error => {
      spawnError = error
    })
    const interrupt = () => {
      void stopChild(child)
    }
    process.once('SIGINT', interrupt)
    process.once('SIGTERM', interrupt)
    try {
      await waitFor(
        () => {
          if (spawnError) throw spawnError
          return readFileSync(log, 'utf8').includes('Watching')
        },
        child,
        log
      )
      const changed = 'say salp-smoke-two\n'
      writeFileSync(source, changed.replaceAll('\n', '\r\n'))
      const watched = join(project, 'target/packs/BP/functions/salp_smoke.mcfunction')
      await waitFor(
        () =>
          existsSync(watched) && readFileSync(watched, 'utf8').replaceAll('\r\n', '\n') === changed,
        child,
        log
      )
      writeFileSync(script, 'const = ;')
      await waitFor(
        () => readFileSync(log, 'utf8').includes('waiting for the next change'),
        child,
        log
      )
      writeFileSync(script, 'console.log("salp-smoke-recovered");\n')
      const js = join(project, 'target/packs/BP/scripts/smoke.js')
      await waitFor(
        () => existsSync(js) && readFileSync(js, 'utf8').includes('salp-smoke-recovered'),
        child,
        log
      )
    } finally {
      process.removeListener('SIGINT', interrupt)
      process.removeListener('SIGTERM', interrupt)
      await stopChild(child, 10000)
    }
    await invoke(['export', '--output', 'target/smoke.mcaddon'], project)
    const addon = new AdmZip(join(project, 'target/smoke.mcaddon'))
    assert.equal(addon.test(), true, 'ZIP size/CRC validation')
    for (const name of ['BP/manifest.json', 'RP/manifest.json']) {
      const manifest = JSON.parse(addon.readAsText(name))
      assert.ok(manifest.header.uuid)
      assert.ok(manifest.modules?.length)
    }
    assert.deepEqual(addon.readFile('BP/functions/salp_smoke.mcfunction'), readFileSync(source))
    await invoke(['clean', '--cache'], project)
    assert.equal(existsSync(join(project, 'target')), false)
    // `build` records which packs Salp owns, so cleaning keeps it.
    assert.deepEqual(readdirSync(join(project, 'salp/.local/cache')), ['build'])
    console.log(
      `${version}: installer, data, create, check, build, QuickJS, TypeScript, watch recovery, export, clean passed`
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
await main(import.meta.main, () => {
  const { values } = parseArgs({
    options: { archive: { type: 'string' }, help: { type: 'boolean' } }
  })
  if (values.help) return console.log('Usage: node .github/scripts/smoke-cli.mjs --archive PATH')
  required(values, 'archive')
  return smoke(values.archive)
})
