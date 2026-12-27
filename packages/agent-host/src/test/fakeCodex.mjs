#!/usr/bin/env node
// Protocol fixture: exercises a real subprocess and bidirectional stdio.
import { createInterface } from 'node:readline'
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`)
let thread = 'fresh-thread'
let configuration
let prompt
const result = (id, value) => send({ id, result: value })
function complete(text) {
  send({
    method: 'item/completed',
    params: { threadId: thread, item: { type: 'agentMessage', id: 'reply', text } }
  })
  send({
    method: 'turn/completed',
    params: { threadId: thread, turn: { id: 'turn', status: 'completed' } }
  })
}
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line)
  switch (message.method) {
    case 'initialize':
      result(message.id, { userAgent: 'fake/1' })
      break
    case 'config/read':
      result(message.id, { config: { mcp_servers: { unrelated: {} } } })
      break
    case 'account/read':
      result(message.id, { account: { type: 'chatgpt' } })
      break
    case 'account/login/start': {
      const failing = process.env.FAKE_CODEX_LOGIN === 'fail'
      const started = {
        type: 'chatgpt',
        loginId: 'login',
        authUrl: 'https://auth.example.test/oauth/authorize?state=1'
      }
      if (process.env.FAKE_CODEX_LOGIN === 'immediate') {
        const completed = (loginId, error) => ({
          method: 'account/login/completed',
          params: { loginId, error, success: false }
        })
        // Deliver one chunk. The delayed success below keeps a dropped completion from hanging the test.
        process.stdout.write(
          [
            { id: message.id, result: started },
            completed('other', 'Wrong session'),
            completed('login', 'Immediate failure')
          ]
            .map(value => JSON.stringify(value))
            .join('\n') + '\n'
        )
      } else result(message.id, started)
      if (process.env.FAKE_CODEX_LOGIN === 'wait') break
      setTimeout(
        () =>
          send({
            method: 'account/login/completed',
            params: {
              loginId: 'login',
              success: !failing,
              error: failing ? 'Login server error: Login cancelled' : null
            }
          }),
        10
      )
      break
    }
    case 'model/list':
      result(message.id, {
        data: [
          {
            model: 'test-model',
            displayName: 'Test',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
            defaultReasoningEffort: 'low'
          }
        ]
      })
      break
    case 'hooks/list': {
      const hook = {
        key: 'flags:pre_tool_use:0:0',
        source: 'sessionFlags',
        matcher: '^apply_patch$',
        currentHash: 'sha256:patch',
        enabled: true
      }
      const trusted = configuration?.config?.hooks?.state?.[hook.key]?.trusted_hash
      const off = process.env.FAKE_CODEX_HOOKS === 'off'
      const trustStatus = trusted === hook.currentHash ? 'trusted' : 'untrusted'
      result(message.id, { data: [{ hooks: off ? [] : [{ ...hook, trustStatus }] }] })
      break
    }
    case 'thread/start':
    case 'thread/resume':
    case 'thread/fork':
      if (message.params.threadId === 'missing-thread') {
        send({ id: message.id, error: { code: -32600, message: 'thread not found' } })
        break
      }
      configuration = message.params
      thread = configuration.threadId || thread
      if (message.method === 'thread/fork') thread = `forked-${thread}`
      result(message.id, { thread: { id: thread } })
      break
    case 'turn/start':
      prompt = message.params.input[0].text
      result(message.id, { turn: { id: 'turn' } })
      if (prompt === 'exit') process.exit(2)
      if (prompt === 'wait') break
      if (prompt === 'input' || prompt === 'input-close') {
        if (prompt === 'input-close') setTimeout(() => complete('closed without an answer'), 10)
        send({
          id: 'input',
          method: 'item/tool/requestUserInput',
          params: {
            threadId: thread,
            turnId: 'turn',
            questions: [
              {
                id: 'choice',
                question: 'Which namespace?',
                options: [{ label: 'forest', description: 'Use forest' }],
                isSecret: false
              }
            ]
          }
        })
        break
      }
      if (prompt === 'approval') {
        send({
          id: 'approve',
          method: 'item/commandExecution/requestApproval',
          params: { threadId: thread, turnId: 'turn', command: 'write a file' }
        })
        break
      }
      if (prompt === 'patch' || prompt.startsWith('elicit')) {
        send({
          id: 'approve',
          method:
            prompt === 'patch'
              ? 'item/fileChange/requestApproval'
              : 'mcpServer/elicitation/request',
          params: {
            threadId: thread,
            turnId: 'turn',
            ...(prompt === 'patch'
              ? {}
              : {
                  serverName: 'notes',
                  mode: 'form',
                  message: 'Allow notes to add?',
                  requestedSchema: {
                    type: 'object',
                    properties: prompt === 'elicit-form' ? { title: { type: 'string' } } : {}
                  },
                  ...(prompt.startsWith('elicit-app:')
                    ? {
                        _meta: {
                          connector_id: 'computer-use',
                          tool_params: { app: prompt.slice('elicit-app:'.length) }
                        }
                      }
                    : {})
                })
          }
        })
        break
      }
      if (prompt === 'subagent') {
        const child = (method, item) => send({ method, params: { threadId: 'child', item } })
        const activity = kind => ({
          method: 'item/completed',
          params: {
            threadId: thread,
            item: {
              type: 'subAgentActivity',
              id: kind,
              kind,
              agentThreadId: 'child',
              agentPath: '/root/scout'
            }
          }
        })
        send(activity('started'))
        child('item/completed', {
          type: 'commandExecution',
          id: 'ls',
          command: 'ls',
          status: 'completed'
        })
        child('item/completed', { type: 'agentMessage', id: 'report', text: 'Found it' })
        send({
          method: 'turn/completed',
          params: { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } }
        })
        complete('Done')
        break
      }
      if (prompt === 'limit') {
        send({
          method: 'account/rateLimits/updated',
          params: {
            rateLimits: {
              limitId: 'codex',
              primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 2_000_000_000 }
            }
          }
        })
        send({
          method: 'turn/completed',
          params: {
            threadId: thread,
            turn: {
              id: 'turn',
              status: 'failed',
              error: { message: 'Usage limit reached', codexErrorInfo: 'usageLimitExceeded' }
            }
          }
        })
        break
      }
      complete(
        JSON.stringify({
          thread,
          configuration,
          turn: message.params,
          args: process.argv.slice(2),
          pid: process.pid,
          home: process.env.CODEX_HOME ?? null,
          parent: process.env.CODEX_THREAD_ID ?? null
        })
      )
      break
    case 'turn/steer':
      if (message.params.expectedTurnId !== 'turn') {
        send({ id: message.id, error: { code: -32600, message: 'turn does not match' } })
        break
      }
      result(message.id, { turnId: 'turn' })
      complete(JSON.stringify({ steering: message.params }))
      break
    case 'turn/interrupt':
      result(message.id, {})
      break
    default:
      if (message.id === 'approve' && message.result)
        complete(message.result.decision ?? message.result.action)
      if (message.id === 'input' && message.result) complete(JSON.stringify(message.result.answers))
  }
}
