import { parse } from 'jsonc-parser'

export function profiles(source: string) {
  const custom = parse(source)?.salp?.profiles
  const names = new Set(['dev', 'release', 'server', 'device', 'ci'])
  if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
    for (const name of Object.keys(custom)) if (name.trim()) names.add(name)
  }
  return [...names]
}

type Point = { line: number; character: number }
export interface Finding {
  path?: string
  rule: string
  message: string
  severity: string
  range?: { start: Point; end: Point }
}

export function findings(stdout: string): Finding[] {
  const report = JSON.parse(stdout)
  if (report?.success === false && report.error?.message) {
    const { message, help } = report.error
    throw new Error(help ? `${message} ${help}` : message)
  }
  if (!Array.isArray(report?.diagnostics)) throw new Error('Missing Salp check diagnostics')
  return report.diagnostics
}

/** Node's message starts with the command line; the CLI's own reason follows a `×` on stderr. */
export function cliError(error: Error & { stderr?: string }): Error {
  const stderr = error.stderr?.trim()
  const reason = stderr?.match(/×[^\n]*(?:\n\s*│[^\n]*)*/)?.[0].slice(1)
  const help = stderr
    ?.match(/^\s*help:[^\n]*(?:\n\s+\S[^\n]*)*/m)?.[0]
    .trim()
    .slice('help:'.length)
  if (!reason) return new Error(stderr || error.message)
  return new Error(
    [reason, help]
      .map(text =>
        text
          ?.replace(/\n\s*│?/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      )
      .filter(Boolean)
      .join('. ')
      .replace('.. ', '. ')
  )
}
