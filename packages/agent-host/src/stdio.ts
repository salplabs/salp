import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { createAgentHost, agentHostLimits, agentHostStatus } from './host'
import { handleMcpRpc } from './mcp'
import {
  parseTurnRequest,
  parseSteerRequest,
  parseSignInCode,
  errorMessage,
  type AgentHostEvent
} from './protocol'
import { object, string } from './rpc'
import { stopAllProviders } from './process'
import { signInProvider, type ProviderSignIn } from './signIn'
import { sanitizeToolResult } from './toolBroker'

/** The native side accepts frames of up to a million bytes. */
const MAX_FRAME_BYTES = 1_000_000

/** One turn, sign-in or warm-up; the native side names it with a session id. */
type Operation = {
  control: AbortController
  steering: Set<Promise<void>>
  signIn: ProviderSignIn | null
}

/**
 * One host per window: it stays between turns so that the providers can. Only the private stdio pipe
 * controls it. Each line in is `{session, message}`; each line out is `{session, event}`, and
 * `{session, closed: true}` after an operation's last event.
 */
async function runStdioHost() {
  const host = createAgentHost()
  const operations = new Map<string, Operation>()
  let closing = false
  let listening: Promise<string> | null = null
  const write = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)
  const sender = (session: string) => (event: AgentHostEvent) => {
    const frame = `${JSON.stringify({ session, event })}\n`
    // A character takes at most three bytes, so short frames need no count.
    if (frame.length > MAX_FRAME_BYTES / 3 && Buffer.byteLength(frame) > MAX_FRAME_BYTES) {
      write({
        session,
        event: { type: 'error', message: 'The agent sent more than Salp can show.' }
      })
      write({ session, event: { type: 'done' } })
      operations.get(session)?.control.abort()
      return
    }
    process.stdout.write(frame)
  }
  const server = createServer(async (req, res) => {
    try {
      const address = server.address()
      if (
        !address ||
        typeof address === 'string' ||
        req.headers.host !== `127.0.0.1:${address.port}` ||
        req.headers.origin ||
        req.url !== '/api/agent/mcp' ||
        req.method !== 'POST'
      ) {
        res.writeHead(403).end()
        return
      }
      const token = req.headers.authorization?.replace(/^Bearer /i, '') ?? ''
      const session = host.getToolSession(token)
      if (!session) {
        res.writeHead(401).end()
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 1_000_000) {
          res.writeHead(413).end()
          return
        }
        chunks.push(chunk)
      }
      const reply = await handleMcpRpc(JSON.parse(Buffer.concat(chunks).toString()), {
        tools: session.tools,
        call: (name, args) => host.callSessionTool(token, name, args),
        record: session.record,
        protocol: session.mcp,
        protocolVersion:
          typeof req.headers['mcp-protocol-version'] === 'string'
            ? req.headers['mcp-protocol-version']
            : undefined
      })
      if (reply == null) res.writeHead(202).end()
      else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply))
    } catch {
      res.writeHead(400).end()
    }
  })
  /** The address where the providers reach Salp's tools; the first turn opens it. */
  const toolBridge = () =>
    (listening ??= new Promise<string>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (address && typeof address === 'object') resolve(`http://127.0.0.1:${address.port}`)
        else reject(new Error('Could not start the IDE tool bridge.'))
      })
    }).catch(error => {
      listening = null
      throw error
    }))
  function close() {
    if (closing) return
    closing = true
    for (const { control } of operations.values()) control.abort()
    host.close()
    stopAllProviders()
    server.closeAllConnections()
    server.close()
    input.close()
    process.stdin.destroy()
  }

  async function run(session: string, operation: Operation, message: Record<string, unknown>) {
    const send = sender(session)
    const { signal } = operation.control
    try {
      if (message.version !== 1)
        throw new Error('The agent host version does not match the IDE. Reinstall Salp.')
      if (
        message.type === 'login' &&
        (message.provider === 'codex' || message.provider === 'claude')
      ) {
        operation.signIn = signInProvider(message.provider, send, signal)
        await operation.signIn.done
        // Providers that wait for a message still use the login they started with.
        host.close()
        send({ type: 'done' })
        return
      }
      const request = parseTurnRequest(message.request)
      if ((message.type !== 'turn' && message.type !== 'warm') || !request)
        throw new Error('Invalid native agent request.')
      const runner = await host.createHostRunner(await toolBridge())
      if (message.type === 'turn') return await runner(request, send, signal)
      if (!signal.aborted) await runner.prewarm(request)
      send({ type: 'done' })
    } catch (error) {
      if (signal.aborted) return
      send({ type: 'error', message: errorMessage(error) })
      send({ type: 'done' })
    } finally {
      // A provider may complete immediately after acknowledging steering. Forward
      // every admitted acknowledgement before the operation ends.
      await Promise.allSettled([...operation.steering])
      operations.delete(session)
      if (!closing) write({ session, closed: true })
    }
  }

  function receive(session: string, message: Record<string, unknown>) {
    const operation = operations.get(session)
    if (!operation) {
      if (message.type !== 'turn' && message.type !== 'login' && message.type !== 'warm') return
      const started: Operation = {
        control: new AbortController(),
        steering: new Set(),
        signIn: null
      }
      operations.set(session, started)
      void run(session, started, message)
      return
    }
    const send = sender(session)
    const { signal } = operation.control
    const requestId = string(message.requestId)
    switch (message.type) {
      case 'cancel':
        operation.control.abort()
        return
      case 'tool':
        host.completeAgentTool(requestId, sanitizeToolResult(message))
        return
      case 'permission':
        host.decideAgentPermission(requestId, message.allow === true)
        return
      case 'signInCode': {
        const code = parseSignInCode(message.code)
        if (code) operation.signIn?.submitCode(code)
        return
      }
      case 'input': {
        const accepted = host.completeAgentInput(requestId, object(message.answers))
        if (!signal.aborted)
          send({
            type: 'inputResult',
            requestId,
            submissionId: string(message.submissionId),
            accepted
          })
        return
      }
      case 'steer': {
        const request = parseSteerRequest(message.request)
        if (!request || !requestId) return
        const job = host.steerAgentTurn(request).then(
          accepted => {
            if (!signal.aborted) send({ type: 'steerResult', requestId, accepted })
          },
          error => {
            if (!signal.aborted)
              send({ type: 'steerResult', requestId, accepted: false, error: errorMessage(error) })
          }
        )
        operation.steering.add(job)
        void job.finally(() => operation.steering.delete(job))
      }
    }
  }

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  input.on('close', close)
  process.once('SIGTERM', close)
  process.once('SIGINT', close)
  input.on('line', line => {
    let frame
    try {
      frame = object(JSON.parse(line))
    } catch {
      close()
      return
    }
    const session = string(frame.session)
    if (session) receive(session, object(frame.message))
  })
}

if (process.argv.includes('--status')) {
  process.stdout.write(`${JSON.stringify(await agentHostStatus())}\n`)
} else if (process.argv.includes('--limits')) {
  process.stdout.write(`${JSON.stringify(await agentHostLimits())}\n`, () => process.exit())
} else await runStdioHost()
