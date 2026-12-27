import type { AgentDiagnostic, AgentWorkspace, ToolOutput } from './tools'
import { isBinaryFile, projectPath } from './projectPaths'

type AgentVerificationTarget = {
  path: string
  binary?: boolean
  deleted?: boolean
}
export type AgentCheck = {
  kind: 'text' | 'binary' | 'links' | 'build' | 'preview'
  state: 'passed' | 'issues' | 'failed' | 'pending' | 'unavailable' | 'not_run'
  message?: string
  checkedPaths?: string[]
  errors?: number
  warnings?: number
}
type AgentVerificationResult = ToolOutput & {
  data: {
    version: 1
    diagnostics: AgentDiagnostic[]
    checks: AgentCheck[]
    changedPaths?: string[]
    completeness: { complete: boolean; returned: number; total: number; reason?: string }
  }
  introduced: AgentDiagnostic[]
}

type Collected =
  | { available: true; diagnostics: readonly AgentDiagnostic[] }
  | { available: false; reason: string; pending?: boolean }

/** The problems the workspace's changes add; those of the whole project where it cannot tell. */
export async function collectDiagnostics(
  workspace: Pick<AgentWorkspace, 'diagnostics' | 'introduced'>,
  full = true,
  timeoutMs = 20_000
): Promise<Collected> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      (workspace.introduced ? workspace.introduced(full) : workspace.diagnostics()).then(
        diagnostics => ({ available: true as const, diagnostics })
      ),
      new Promise<Collected>(resolve => {
        timer = setTimeout(
          () =>
            resolve({
              available: false,
              pending: true,
              reason: 'Project diagnostics are still pending; no successful check is claimed.'
            }),
          timeoutMs
        )
      })
    ])
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const count = (value: number, noun: string) =>
  value ? `${value} ${noun}${value === 1 ? '' : 's'}` : ''

/** One project diagnostics pass includes untouched dependents. */
export async function verifyAgentChanges(
  workspace: AgentWorkspace,
  paths: readonly string[] | readonly AgentVerificationTarget[],
  /** Without it, the check that came with the last edit answers. */
  full = true
): Promise<AgentVerificationResult> {
  const targets = paths.map(item => (typeof item === 'string' ? { path: item } : item))
  const after = await collectDiagnostics(workspace, full)
  const introduced = after.available ? [...after.diagnostics] : []
  const errors = introduced.filter(hit => hit.severity === 'error').length
  const warnings = introduced.filter(hit => hit.severity === 'warning').length
  const checkedPaths = [
    ...new Set([...targets.map(target => target.path), ...introduced.map(hit => hit.path)])
  ]
  const found = [count(errors, 'error'), count(warnings, 'warning')].filter(Boolean).join(' and ')
  const message = workspace.introduced
    ? found
      ? `These changes add ${found}, counting files that depend on them.`
      : 'No new problems, also in files that depend on these changes.'
    : found
      ? `The project has ${found}; which of them these changes add is unknown.`
      : 'No problems in the project.'
  const checks: AgentCheck[] = [
    {
      kind: 'text',
      state: !after.available
        ? after.pending
          ? 'pending'
          : 'unavailable'
        : errors || warnings
          ? 'issues'
          : 'passed',
      message: after.available ? message : after.reason,
      checkedPaths,
      errors,
      warnings
    }
  ]
  const binary = targets.filter(target => target.binary || isBinaryFile(target.path))
  if (!binary.length)
    checks.push({ kind: 'binary', state: 'not_run', message: 'No binary files in this scope.' })
  else if (!workspace.readBytes)
    checks.push({
      kind: 'binary',
      state: 'unavailable',
      checkedPaths: binary.map(target => target.path),
      message: 'Raw binary reads are unavailable.'
    })
  else {
    try {
      const failed: string[] = []
      // Reads are deliberately bounded; scoped workspaces also bound other independent reads.
      for (let offset = 0; offset < binary.length; offset += 4) {
        await Promise.all(
          binary.slice(offset, offset + 4).map(async target => {
            const bytes = await workspace.readBytes!(target.path)
            if (target.deleted ? bytes !== null : bytes === null) failed.push(target.path)
          })
        )
      }
      checks.push({
        kind: 'binary',
        state: failed.length ? 'failed' : 'unavailable',
        checkedPaths: binary.map(target => target.path),
        message: failed.length
          ? `Unexpected binary file presence: ${failed.join(', ')}.`
          : 'Expected byte presence confirmed. Binary format/content verification is unavailable; readability alone does not validate an asset.'
      })
    } catch (error) {
      checks.push({
        kind: 'binary',
        state: 'failed',
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }
  checks.push(
    {
      kind: 'links',
      state: 'unavailable',
      message:
        'A complete semantic relationship verifier is unavailable; supported reference diagnostics are included in the project diagnostics pass.'
    },
    {
      kind: 'build',
      state: 'not_run',
      message:
        'No build requested. Use Build explicitly when the task requires project execution/output publication.'
    },
    {
      kind: 'preview',
      state: 'unavailable',
      message: 'No isolated reproducible preview verifier is available for this scope.'
    }
  )
  const output = [
    ...checks.map(check => `${check.kind}: ${check.state}. ${check.message ?? ''}`),
    ...introduced
      .slice(0, 40)
      .map(
        hit =>
          `${hit.path}${hit.line ? `:${hit.line}` : ''} ${hit.severity}: ${hit.message.length > 1000 ? `${hit.message.slice(0, 1000)}… [message shortened]` : hit.message}`
      ),
    ...(introduced.length > 40
      ? [
          `${introduced.length - 40} additional diagnostics; use ReadLints to inspect the complete project scope.`
        ]
      : [])
  ].join('\n')
  return {
    ok: after.available && !checks.some(check => check.state === 'failed'),
    output,
    data: {
      version: 1,
      diagnostics: introduced.slice(0, 200),
      checks,
      completeness: {
        complete: introduced.length <= 200,
        returned: Math.min(200, introduced.length),
        total: introduced.length,
        ...(introduced.length > 200
          ? {
              reason:
                'Diagnostic metadata is capped; use ReadLints for the project diagnostic scope.'
            }
          : {})
      }
    },
    introduced
  }
}

export async function verifyChangesTool(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolOutput> {
  if (Object.keys(input).some(key => key !== 'paths'))
    return {
      ok: false,
      output:
        'VerifyChanges accepts only an optional paths array; builds and previews are separate capabilities.'
    }
  const saved = (await workspace.changedPaths?.()) ?? []
  let targets: readonly AgentVerificationTarget[] = saved
  if (input.paths !== undefined) {
    if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > 32)
      return { ok: false, output: 'paths must contain 1-32 project-relative files.' }
    const paths = input.paths.map(path => (typeof path === 'string' ? projectPath(path) : null))
    if (paths.some(path => !path))
      return { ok: false, output: 'Every verification path must stay inside the project.' }
    targets = [...new Set(paths as string[])].map(
      path => saved.find(target => target.path === path) ?? { path }
    )
  }
  if (!targets.length)
    return {
      ok: false,
      output: 'There are no pending changes to verify. Supply paths for an explicit scope.'
    }
  return verifyAgentChanges(workspace, targets)
}
