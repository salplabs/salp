import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path'
import { runTests, downloadAndUnzipVSCode } from '@vscode/test-electron'
import { host, inspect } from './artifact.mjs'
import minecraft from '../../../crates/bedrock/bedrock_data/minecraftVersions.json' with { type: 'json' }

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  return port
}

const debugPort = await freePort()
const large = process.argv.includes('--large')
const zip = await inspect(process.cwd(), host)
const base = await realpath(await mkdtemp(join(tmpdir(), 'salp host ')))
const extension = join(base, 'extension')
try {
  // Exercise the shipped JS, production dependencies, CLI and data together.
  for (const entry of zip.file(/^extension\//)) {
    const file = resolve(base, entry.name)
    const path = relative(extension, file)
    if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) throw Error(entry.name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, await entry.async('nodebuffer'), {
      mode: entry.unixPermissions & 0o111 ? 0o755 : 0o644
    })
  }
  const cli = join(extension, 'bin', process.platform === 'win32' ? 'salp.exe' : 'salp')
  const folders = (large ? ['reef'] : ['reef', 'bay']).map(path => ({ path }))
  for (const { path } of folders) {
    execFileSync(cli, ['create', path, '--type', 'addon', '--non-interactive'], { cwd: base })
    const root = join(base, path)
    await writeFile(
      join(root, 'config.json'),
      JSON.stringify({
        name: path,
        namespace: path,
        targetVersion: minecraft.stable,
        packs: { behaviorPack: 'BP', resourcePack: 'RP' },
        salp: { profiles: { dev: { target: 'target/playtest' } } }
      })
    )
    await writeFile(join(root, 'RP/texts/en_US.lang'), 'demo.name=Demo\nbroken line\n')
    await writeFile(join(root, 'RP/texts/de_DE.lang'), `demo.name=${path}-translation\n`)
    if (large) {
      const dir = join(root, 'BP/functions')
      await mkdir(dir, { recursive: true })
      for (let i = 0; i < 1500; i++)
        await writeFile(join(dir, `test_${i}.mcfunction`), `say test ${i}\n`)
    }
  }
  const workspace = join(base, 'test.code-workspace')
  await writeFile(
    workspace,
    JSON.stringify({
      folders,
      settings: { 'telemetry.telemetryLevel': 'off', 'workbench.startupEditor': 'none' }
    })
  )
  const vscodeExecutablePath =
    process.env.VSCODE_EXECUTABLE_PATH || (await downloadAndUnzipVSCode())
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: extension,
    extensionTestsPath: join(import.meta.dirname, 'host-tests.cjs'),
    launchArgs: [
      workspace,
      `--remote-debugging-port=${debugPort}`,
      '--user-data-dir=' + join(base, 'profile'),
      '--extensions-dir=' + join(base, 'extensions')
    ],
    extensionTestsEnv: {
      ELECTRON_RUN_AS_NODE: undefined,
      SALP_TEST_START: String(Date.now()),
      SALP_TEST_DEBUG_PORT: String(debugPort),
      SALP_TEST_LARGE: large ? '1' : '0',
      SALP_BEDROCK_DATA: undefined
    }
  })
} finally {
  await rm(base, { recursive: true, force: true, maxRetries: 5 })
}
