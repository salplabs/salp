import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { onTestFinished, test } from 'vite-plus/test'
import { checkDevPort, prepareDev } from './prepare-dev.mjs'

test('desktop preparation fails before building or launching when the frontend port is occupied', async () => {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => new Promise(resolve => server.close(resolve)))
  const port = server.address().port
  await assert.rejects(
    prepareDev({ port, runner: () => assert.fail('must not build with an occupied port') }),
    new RegExp(`port ${port} is already in use`)
  )
  assert.equal(server.listening, true, 'leave the existing server running')
})

test('desktop preparation releases its probe before building frontend artifacts', async () => {
  const calls = []
  await prepareDev({ port: 0, runner: (...args) => calls.push(args) })
  assert.deepEqual(calls, [
    [process.execPath, ['packages/molang/scripts/build-compiler.mjs']],
    [process.execPath, ['packages/image-codec/scripts/build.mjs']]
  ])
  await checkDevPort(0)
})

test('frontend preparation propagates build failures so Tauri cannot launch', async () => {
  const failure = new Error('WASM compilation failed')
  await assert.rejects(
    prepareDev({
      port: 0,
      runner: () => {
        throw failure
      }
    }),
    error => error === failure
  )
})
