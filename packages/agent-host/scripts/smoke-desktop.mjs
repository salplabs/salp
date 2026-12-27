/** Opt-in live test of the packaged host script against your installed Node, Claude Code and Codex. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
// Salp runs the host with the user's Node.js (22+); SALP_AGENT_NODE picks one.
const nodeBinary = process.env.SALP_AGENT_NODE || process.execPath
const appBundle = process.env.SALP_AGENT_APP_BUNDLE
const hostFile = appBundle
  ? resolve(appBundle, 'Contents/Resources/agent/host.mjs')
  : resolve(root, 'target/agent-host/host.mjs')
const provider = process.env.SALP_AGENT_PROVIDER || 'codex'
const model = process.env.SALP_AGENT_MODEL || (provider === 'codex' ? 'gpt-6-luna' : 'sonnet')
const files = new Map([
  [
    'BP/entities/firefly.json',
    '{"minecraft:entity":{"description":{"identifier":"forest:firefly"}}}'
  ]
])
let sessionId = null

const child = spawn(nodeBinary, [hostFile], {
  env: process.env,
  stdio: ['pipe', 'pipe', 'inherit']
})
const exited = new Promise((resolve, reject) => {
  child.once('error', reject)
  child.once('close', resolve)
})
let receive = () => {}
createInterface({ input: child.stdout }).on('line', line => receive(JSON.parse(line)))

async function turn(access, prompt, required) {
  const session = crypto.randomUUID()
  const send = message => child.stdin.write(`${JSON.stringify({ session, message })}\n`)
  const seen = []
  let done = false
  let failure
  const started = Date.now()
  let firstText = 0
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The turn took too long.')), 120_000)
    void exited.then(() => reject(new Error('The host stopped.')), reject)
    receive = frame => {
      if (frame.session !== session) return
      if (frame.closed) {
        clearTimeout(timer)
        resolve()
        return
      }
      const { event } = frame
      if (
        process.env.SALP_AGENT_TRACE === '1' &&
        (['error', 'tool', 'toolRequest', 'session', 'done', 'status'].includes(event.type) ||
          event.mode === 'replace')
      )
        console.log(JSON.stringify(event))
      if (event.type === 'text') firstText ||= Date.now() - started
      if (event.type === 'error') failure = new Error(event.message)
      if (event.type === 'done') done = true
      if (event.type === 'session') sessionId = event.providerSessionId
      if (event.type === 'toolRequest') {
        seen.push(event.name)
        let ok = true
        let output = 'Unexpected tool in synthetic smoke test.'
        if (event.name === 'Glob') output = [...files.keys()].join('\n')
        else if (event.name === 'Read') output = files.get(event.input.path) || 'Not found.'
        else if (event.name === 'Write') {
          files.set(event.input.path, event.input.contents)
          output = 'Wrote the synthetic file.'
        } else ok = false
        send({ type: 'tool', requestId: event.requestId, ok, output })
        console.log(`${provider}: ${event.name} ${ok ? 'OK' : 'FAILED'}`)
      }
      if (event.type === 'permission') {
        send({ type: 'permission', requestId: event.requestId, allow: false })
        failure = new Error('Synthetic file tests must not request native access.')
      }
    }
    send({
      version: 1,
      type: 'turn',
      request: {
        provider,
        model,
        effort: 'low',
        cwd: null,
        prompt,
        context: null,
        resumeSessionId: sessionId,
        clientSessionId: crypto.randomUUID(),
        access,
        webSearch: false
      }
    })
  })
  if (failure) throw failure
  assert(done, 'The packaged host must finish the turn.')
  assert(sessionId, 'The provider must return a resumable thread.')
  for (const name of required) assert(seen.includes(name), `Expected an actual ${name} tool call.`)
  console.log(`${provider}: first text ${firstText} ms, done ${Date.now() - started} ms`)
}

await turn(
  'ask',
  'Synthetic test: call Salp Glob with glob_pattern="BP/**/*.json", then Salp Read on BP/entities/firefly.json. Both calls are mandatory. Use no other tools. Report the identifier and stop.',
  ['Glob', 'Read']
)
await turn(
  'ask',
  'Continue the synthetic test. Call Salp Write to create BP/smoke.json containing exactly {"smoke":true}, then Salp Read on that file. Both calls are mandatory. Use no other tools or commands and stop.',
  ['Write', 'Read']
)
assert.equal(files.get('BP/smoke.json'), '{"smoke":true}')
await turn('ask', 'Reply with only: ok', [])
child.stdin.end()
await exited
console.log('Packaged runtime: read, edit, resume, and process-exit checks passed.')
