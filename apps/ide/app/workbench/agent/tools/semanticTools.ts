import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import { projectPath } from '../projectPaths'

export type AgentSemanticPlan = {
  id: string
  title: string
  revision: number
  paths: string[]
  resources: string[]
  coverage: string
  applyAvailable: boolean
}
type AgentSemanticAction = {
  id: string
  title: string
  preferred: boolean
  plan?: AgentSemanticPlan
  unavailable?: string
}
export type SemanticTextEdit = { path: string; expectedSource: string | null; source: string }
export type AgentSemanticHost = {
  rename(path: string, line: number, column: number, name: string): Promise<AgentSemanticPlan>
  actions(
    path: string,
    start: { line: number; character: number },
    end: { line: number; character: number }
  ): Promise<AgentSemanticAction[]>
  apply(id: string, isCurrent?: () => boolean): Promise<string[]>
}
const failure = (output: string): ToolResult => ({ ok: false, output })
const position = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff
    ? value
    : null
const describe = (plan: AgentSemanticPlan) =>
  [
    `${plan.title}; plan_id ${plan.id}; revision ${plan.revision}; apply ${plan.applyAvailable ? 'available' : 'unavailable'}.`,
    plan.coverage,
    ...plan.paths.map(path => `text: ${path}`),
    ...plan.resources.map(operation => `RESOURCE OPERATION (application unsupported): ${operation}`)
  ].join('\n')
export async function executeSemanticTool(
  host: AgentSemanticHost | undefined,
  name: string,
  input: Record<string, unknown>,
  afterApply?: (paths: string[]) => Promise<ToolResult>
): Promise<ToolResult> {
  if (!host) return failure('Semantic planning is unavailable in this workspace.')
  if (name === 'ApplySemanticPlan') {
    if (typeof input.plan_id !== 'string' || !input.plan_id)
      return failure('plan_id must be returned by PlanRename or ListCodeActions.')
    const paths = await host.apply(input.plan_id)
    return afterApply
      ? afterApply(paths)
      : {
          ok: true,
          output: `Applied semantic plan to ${paths.join(', ')}. Run ReadLints to verify affected dependents.`
        }
  }
  const path = typeof input.path === 'string' ? projectPath(input.path) : null
  const line = position(input.line),
    column = position(input.column)
  if (!path || path.length > 2048 || line === null || column === null)
    return failure(
      'path must stay inside the project; line and column must be 1-based UTF-16 positions.'
    )
  if (name === 'PlanRename') {
    if (typeof input.new_name !== 'string' || !input.new_name || input.new_name.length > 256)
      return failure('new_name must be a nonempty string of at most 256 characters.')
    return { ok: true, output: describe(await host.rename(path, line, column, input.new_name)) }
  }
  const endLine = input.end_line === undefined ? line : position(input.end_line),
    endColumn = input.end_column === undefined ? column : position(input.end_column)
  if (
    endLine === null ||
    endColumn === null ||
    endLine < line ||
    (endLine === line && endColumn < column)
  )
    return failure('The end of the action range must follow its start.')
  const actions = await host.actions(
    path,
    { line: line - 1, character: column - 1 },
    { line: endLine - 1, character: endColumn - 1 }
  )
  const output = actions.length
    ? actions
        .map(
          action =>
            `${action.title}${action.preferred ? ' [preferred]' : ''}; action_id ${action.id}\n${action.plan ? describe(action.plan) : `Unavailable: ${action.unavailable ?? 'No supported text edits.'}`}`
        )
        .join('\n\n')
    : 'No supported code actions at this range. Coverage is limited to current JSON and translation diagnostics/actions.'
  return output.length <= 65_000
    ? { ok: true, output }
    : failure(
        'Code action summaries exceed the result budget. Narrow the selection; no actions were applied.'
      )
}
