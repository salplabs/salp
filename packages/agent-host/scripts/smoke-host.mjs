/** Opt-in live check: uses CLI login and synthetic tool data; never edits project files. */
import assert from 'node:assert/strict'

const origin = process.env.SALP_AGENT_URL || 'http://127.0.0.1:3091'
assert(
  ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname),
  'Use a local agent host.'
)
const provider = process.env.SALP_AGENT_PROVIDER || 'codex'
const model = process.env.SALP_AGENT_MODEL || (provider === 'claude' ? 'sonnet' : 'gpt-6-luna')
const statusResponse = await fetch(`${origin}/api/agent/status`)
assert.equal(statusResponse.status, 200, 'Start a local server with SALP_AGENT_HOST=1.')
const status = await statusResponse.json()
const headers = { 'content-type': 'application/json', 'x-salp-agent-client': status.clientToken }
const files = new Map([
  [
    'BP/entities/firefly.json',
    '{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"forest:firefly"}}}'
  ]
])
let sessionId = null

async function turn(mode, prompt, requiredTools) {
  const seen = []
  const response = await fetch(`${origin}/api/agent/turn`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({
      provider,
      model,
      effort: 'low',
      cwd: null,
      resumeSessionId: sessionId,
      clientSessionId: crypto.randomUUID(),
      webSearch: false,
      prompt
    })
  })
  assert.equal(response.status, 200)
  const decoder = new TextDecoder()
  let buffer = ''
  let done = false
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      const event = JSON.parse(line)
      if (event.type === 'session') sessionId = event.providerSessionId
      if (event.type === 'error') throw new Error(event.message)
      if (event.type === 'done') done = true
      if (event.type !== 'toolRequest') continue
      seen.push(event.name)
      let ok = true
      let output
      if (event.name === 'Glob') output = [...files.keys()].join('\n')
      else if (event.name === 'Read') output = files.get(event.input.path) || 'File not found.'
      else if (event.name === 'Write' && mode === 'agent') {
        files.set(event.input.path, event.input.contents)
        output = `Wrote ${event.input.path}`
      } else {
        ok = false
        output = `Unexpected tool ${event.name} in synthetic smoke test.`
      }
      const reply = await fetch(`${origin}/api/agent/tool`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ requestId: event.requestId, ok, output })
      })
      assert.equal((await reply.json()).ok, true)
      console.log(`${provider} ${mode}: ${event.name} ${ok ? 'OK' : 'FAILED'}`)
    }
  }
  assert(done, 'The stream must finish with done.')
  for (const name of requiredTools)
    assert(seen.includes(name), `Expected an actual ${name} MCP call.`)
  assert(sessionId, 'The provider must return a resumable session.')
}

await turn(
  'ask',
  'Synthetic integration test: call the Salp Glob tool with glob_pattern="BP/**/*.json", then the Salp Read tool with path="BP/entities/firefly.json". Both calls are mandatory. Do not edit files or use other tools. Report the entity identifier, then stop.',
  ['Glob', 'Read']
)
await turn(
  'agent',
  'Continue the synthetic integration test. Call the Salp Write tool to create BP/smoke.json containing exactly {"smoke":true}, then call Salp Read on BP/smoke.json. Both calls are mandatory. Use no other tools and do not run commands. Then stop.',
  ['Write', 'Read']
)
assert.equal(files.get('BP/smoke.json'), '{"smoke":true}')
console.log('Live read, edit, and session-resume checks passed using in-memory data.')
