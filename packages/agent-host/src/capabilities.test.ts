import { expect, it, vi } from 'vite-plus/test'
import {
  availableTools,
  capabilityReport,
  parseProjectCapabilities,
  toolAvailability
} from './capabilities'
import { IDE_TOOLS, MUTATING_TOOLS } from './tools'
import { handleMcpRpc } from './mcp'
import { parseTurnRequest } from './protocol'
import { capabilityScenarios, measureCapabilityScenarios } from './test/capabilityScenarios'

it('copies bounded cold IDs/readiness and never accepts malformed/newer snapshots as legacy', () => {
  const { full } = capabilityScenarios()
  const parsed = parseProjectCapabilities({ ...full, root: '/private/project', runtime: () => {} })!
  expect(parsed).toEqual(full)
  expect(parsed).not.toBe(full)
  expect(parsed.toolkits).not.toBe(full.toolkits)
  expect(
    parseProjectCapabilities({
      ...full,
      features: { state: 'ready', ids: ['customKind'], vanilla: { state: 'ready' } }
    })?.features
  ).toEqual({ state: 'ready', ids: ['customKind'], vanilla: { state: 'ready' } })
  for (const input of [
    { ...full, version: 2 },
    { ...full, analysis: { state: 'yes' } },
    { ...full, toolkits: [{ id: '/private/root', state: 'ready' }] },
    { ...full, features: { ...full.features, ids: Array(257).fill('entity') } },
    // Vanilla availability is part of the features capability.
    { ...full, features: { state: 'ready', ids: ['entity'] } }
  ])
    expect(parseProjectCapabilities(input)).toBeUndefined()
  const request = {
    provider: 'codex',
    model: 'model',
    effort: 'low',
    prompt: 'Inspect',
    context: null,
    cwd: null
  }
  expect(parseTurnRequest(request)).not.toBeNull()
  expect(parseTurnRequest({ ...request, capabilities: full })?.capabilities).toEqual(full)
  expect(parseTurnRequest({ ...request, capabilities: { version: 2 } })).toBeNull()
})

it('filters pending/unavailable families, supports generic toolkit identities and reports explicit legacy unknowns', () => {
  const { disconnected, browser, full } = capabilityScenarios()
  const names = (capabilities: typeof full) => availableTools(capabilities).map(tool => tool.name)
  expect(names(disconnected)).toEqual(expect.arrayContaining(['GetCapabilities', 'GenerateUUID']))
  expect(names(disconnected)).not.toContain('Write')
  expect(names(browser)).toContain('EditTexture')
  expect(names(browser)).not.toContain('ReadLints')
  expect(names(browser)).not.toContain('GitStatus')
  expect(names(full)).toContain('ReadLints')
  const create = IDE_TOOLS.find(tool => tool.name === 'CreateFeature')!
  expect(toolAvailability(create, full, { kind: 'registered-after-admission' }).state).toBe(
    'unavailable'
  )
  // Without a vanilla release, only project bases can be copied.
  expect(toolAvailability(create, full, { kind: 'entity', source: 'vanilla' })).toMatchObject({
    state: 'unavailable',
    reason: 'No vanilla release is downloaded.'
  })
  expect(toolAvailability(create, full, { kind: 'entity', source: 'project' }).state).toBe('ready')
  const editModel = { name: 'EditModel', description: '', mutating: true, inputSchema: {} }
  const modelCommands = full
  expect(toolAvailability(editModel, modelCommands, undefined, []).state).toBe('unavailable')
  expect(
    toolAvailability(editModel, modelCommands, undefined, [{ ...editModel, name: 'ApplyEdits' }])
      .state
  ).toBe('ready')
  expect(
    toolAvailability(
      {
        name: 'Custom',
        description: '',
        mutating: false,
        inputSchema: {},
        requires: ['toolkit:custom']
      },
      full
    ).state
  ).toBe('unavailable')
  expect(availableTools()).toBe(IDE_TOOLS)
  expect(capabilityReport().captured).toBe(false)
  expect(capabilityReport().tools.every(tool => tool.state === 'unknown')).toBe(true)
})

it('uses one catalog for MCP listing and rejects tools outside it before dispatch', async () => {
  const tools = availableTools(capabilityScenarios().browser)
  const call = vi.fn(async () => ({ ok: true, output: 'Read' }))
  const session = { tools, call }
  const listed = (await handleMcpRpc({ id: 1, method: 'tools/list' }, session)) as {
    result: { tools: { name: string }[] }
  }
  expect(listed.result.tools.map(tool => tool.name)).toEqual(tools.map(tool => tool.name))
  await handleMcpRpc(
    { id: 2, method: 'tools/call', params: { name: 'GitStatus', arguments: {} } },
    session
  )
  expect(call).not.toHaveBeenCalled()
})

it('measures deterministic definition/report bytes under bounded context budgets without timing or token claims', async () => {
  const measurements = await measureCapabilityScenarios()
  for (const measured of measurements) {
    expect(measured.definitionBytes).toBeLessThanOrEqual(512_000)
    expect(measured.capabilityBytes).toBeLessThanOrEqual(64_000)
  }
  expect(measurements[0]!.toolCount).toBeLessThan(measurements[1]!.toolCount)
  expect(measurements[1]!.definitionBytes).toBeLessThan(measurements[2]!.definitionBytes)
})

it('withholds registered semantic and verification families until analysis is ready', () => {
  const { browser, full } = capabilityScenarios()
  for (const name of [
    'InspectFeature',
    'FindSymbolReferences',
    'PlanRename',
    'ListCodeActions',
    'ApplySemanticPlan'
  ]) {
    const tool = { name, description: '', mutating: name === 'ApplySemanticPlan', inputSchema: {} }
    expect(
      toolAvailability(tool, browser, undefined, [{ ...tool, name: 'ApplyEdits' }]).state
    ).toBe('pending')
    expect(toolAvailability(tool, full, undefined, [{ ...tool, name: 'ApplyEdits' }]).state).toBe(
      'ready'
    )
  }
})

it('keeps scoped verification available during analysis outages while semantic mutations require their executor', () => {
  const { browser, full } = capabilityScenarios()
  const verification = { name: 'VerifyChanges', description: '', mutating: false, inputSchema: {} }
  expect(toolAvailability(verification, browser).state).toBe('ready')
  const semantic = { ...verification, name: 'ApplySemanticPlan', mutating: true }
  expect(toolAvailability(semantic, full, undefined, []).state).toBe('unavailable')
})

it('withholds animation mutations until the canonical executor supports reserved sidecar read guards', () => {
  const { full } = capabilityScenarios()
  const animation = { name: 'EditAnimation', description: '', mutating: true, inputSchema: {} }
  const executor = { ...animation, name: 'ApplyEdits' }
  expect(toolAvailability(animation, full, undefined, [executor]).state).toBe('unavailable')
  expect(
    toolAvailability(animation, full, undefined, [
      { ...executor, inputSchema: { properties: { guards: { type: 'array' } } } }
    ]).state
  ).toBe('ready')
  expect(
    toolAvailability({ ...animation, name: 'EditModel' }, full, undefined, [executor]).state
  ).toBe('ready')
})

it('offers the Desk only tools that change nothing, with starts over jobs and takes', () => {
  const tools = availableTools(undefined, true)
  expect(tools.filter(tool => MUTATING_TOOLS.has(tool.name))).toEqual([])
  const start = (list: typeof tools) => list.find(tool => tool.name === 'StartAgent')!
  expect(Object.keys(start(tools).inputSchema.properties ?? {})).toEqual(
    expect.arrayContaining(['job', 'takes', 'after', 'start'])
  )
  expect(start(IDE_TOOLS).inputSchema.properties).not.toHaveProperty('takes')
})
