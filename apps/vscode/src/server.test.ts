import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'vite-plus/test'
import { ServerProcess } from './server'

const hung = () => new ServerProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])

test('stopping ends a server that never answers and keeps it from starting again', async () => {
  const server = hung()
  const child = await server.spawn()
  const exit = once(child, 'exit')
  await server.stop()
  await exit
  await assert.rejects(server.spawn(), /stopped/)
})

test('a server stopped while it launches does not survive', async () => {
  const server = hung()
  const launch = server.spawn()
  await server.stop()
  await assert.rejects(launch, /stopped/)
})

test('a failed shutdown still ends the process', async () => {
  const server = hung()
  const exit = once(await server.spawn(), 'exit')
  await assert.rejects(
    server.stop(() => Promise.reject(new Error('timed out'))),
    /timed out/
  )
  await exit
})

test('a server gets its own variables beside the inherited ones', async () => {
  const print = 'process.stdout.write(process.env.SALP_BEDROCK_DATA + !!process.env.PATH)'
  const server = new ServerProcess(process.execPath, ['-e', print], undefined, {
    SALP_BEDROCK_DATA: 'data.bin'
  })
  const child = await server.spawn()
  const [output] = await once(child.stdout!, 'data')
  assert.equal(String(output), 'data.bintrue')
})

test('a missing executable keeps its error code', async () => {
  await assert.rejects(new ServerProcess('./absent-salp', []).spawn(), { code: 'ENOENT' })
})
