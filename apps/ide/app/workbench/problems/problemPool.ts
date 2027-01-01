import type { Diagnostic } from 'vscode-languageserver-protocol'

/** What a list of problems shows of one, except its place, and how many problems say the same. */
type Finding = {
  readonly about: Pick<Diagnostic, 'severity' | 'code' | 'source' | 'message'>
  uses: number
}

/** The problems of one file: what each one says, and four numbers for where it starts and ends. */
export type PooledProblems = {
  readonly findings: readonly Finding[]
  readonly places: readonly number[]
}

/**
 * Holds the problems of a whole project in little memory. There can be tens of thousands, and
 * most say what another one says too, so only their places are kept for each. What an editor
 * needs beyond that, such as the data for a fix, it has from the language server itself.
 */
export class ProblemPool {
  /** Findings by message. Those with the same message nearly always are the same one. */
  private readonly known = new Map<Diagnostic['message'], Finding[]>()

  add(problems: readonly Diagnostic[]): PooledProblems {
    const findings: Finding[] = []
    const places: number[] = []
    for (const problem of problems) {
      const { start, end } = problem.range
      findings.push(this.finding(problem))
      places.push(start.line, start.character, end.line, end.character)
    }
    return { findings, places }
  }

  remove({ findings }: PooledProblems): void {
    for (const finding of findings) {
      if (--finding.uses) continue
      const { message } = finding.about
      const others = this.known.get(message)!.filter(other => other !== finding)
      if (others.length) this.known.set(message, others)
      else this.known.delete(message)
    }
  }

  private finding({ severity, code, source, message }: Diagnostic): Finding {
    const same = this.known.get(message)
    let finding = same?.find(
      ({ about }) => about.code === code && about.severity === severity && about.source === source
    )
    if (!finding) {
      finding = { about: { severity, code, source, message }, uses: 0 }
      if (same) same.push(finding)
      else this.known.set(message, [finding])
    }
    finding.uses++
    return finding
  }
}

export function pooledProblems({ findings, places }: PooledProblems): Diagnostic[] {
  return findings.map(({ about }, index) => {
    const at = index * 4
    return {
      ...about,
      range: {
        start: { line: places[at]!, character: places[at + 1]! },
        end: { line: places[at + 2]!, character: places[at + 3]! }
      }
    }
  })
}
