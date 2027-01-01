import type { ToolResultData } from '@salplabs/agent-host/toolResults'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import { projectPath } from '../projectPaths'

export function done(output: string, ok = true, data?: ToolResultData): ToolResult {
  return { ok, output, ...(data ? { data } : {}) }
}

export function textOf(input: Record<string, unknown>, key: string): string | null {
  const value = input[key]
  return typeof value === 'string' ? value : null
}

export function numberOf(input: Record<string, unknown>, key: string): number | null {
  const value = input[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.max(0, Math.floor(value))
}

export function outsideProject(key: string): ToolResult {
  return done(`${key} must stay inside the project.`, false, {
    version: 1,
    error: { code: 'PATH_OUTSIDE_PROJECT', details: key }
  })
}

export function requirePath(input: Record<string, unknown>, key = 'path'): string | ToolResult {
  const raw = textOf(input, key)
  if (raw == null)
    return done(`${key} must be a string.`, false, {
      version: 1,
      error: { code: 'INVALID_ARGUMENT', details: key }
    })
  const path = projectPath(raw)
  return path ?? outsideProject(key)
}
