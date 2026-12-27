import type { AgentEvent, AgentInputAnswers, AgentInputResult, AgentQuestion } from './protocol'

export const QUESTION_TIMEOUT_MS = 15 * 60_000
export const QUESTION_TRANSPORT_TIMEOUT_MS = QUESTION_TIMEOUT_MS + 60_000

/** Human input has its own lifecycle and never uses the project-tool timeout. */
export function createQuestionBroker(timeoutMs = QUESTION_TIMEOUT_MS) {
  const pending = new Map<
    string,
    { questions: readonly AgentQuestion[]; finish(result: AgentInputResult): void }
  >()
  return {
    request(
      questions: AgentQuestion[],
      emit: (event: AgentEvent) => void,
      signal: AbortSignal
    ): Promise<AgentInputResult> {
      if (
        !questions.length ||
        questions.length > 12 ||
        new Set(questions.map(question => question.id)).size !== questions.length ||
        questions.some(question => !question.id || !question.question.trim())
      )
        throw new Error('A question needs a unique ID and non-empty text.')
      const requestId = crypto.randomUUID()
      return new Promise(resolve => {
        let settled = false
        const finish = (result: AgentInputResult) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal.removeEventListener('abort', cancel)
          pending.delete(requestId)
          emit({ type: 'inputResolved', requestId, status: result.status })
          resolve(result)
        }
        const cancel = () => finish({ requestId, status: 'cancelled' })
        const timer = setTimeout(() => finish({ requestId, status: 'expired' }), timeoutMs)
        pending.set(requestId, { questions, finish })
        if (signal.aborted) cancel()
        else {
          signal.addEventListener('abort', cancel, { once: true })
          emit({ type: 'input', requestId, questions })
        }
      })
    },
    complete(requestId: string, value: unknown): boolean {
      const request = pending.get(requestId)
      if (!request || !value || typeof value !== 'object' || Array.isArray(value)) return false
      const input = value as Record<string, unknown>
      if (input.status === 'skipped' || input.status === 'cancelled') {
        request.finish({ requestId, status: input.status })
        return true
      }
      if (Object.keys(input).length !== request.questions.length) return false
      const answers: AgentInputAnswers = {}
      for (const question of request.questions) {
        if (!Object.hasOwn(input, question.id)) return false
        const entry = input[question.id]
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
        const strings = (entry as Record<string, unknown>).answers
        if (
          !Array.isArray(strings) ||
          !strings.length ||
          strings.length > 12 ||
          strings.some(
            answer => typeof answer !== 'string' || !answer.trim() || answer.length > 20_000
          )
        )
          return false
        Object.defineProperty(answers, question.id, {
          value: { answers: [...strings] },
          enumerable: true
        })
      }
      request.finish({ requestId, status: 'answered', answers })
      return true
    }
  }
}

/** One shared AskUser tool uses the same sidebar protocol as native Codex questions. */
export function parseAskUser(input: Record<string, unknown>): AgentQuestion | null {
  if (typeof input.question !== 'string' || !input.question.trim() || input.question.length > 2000)
    return null
  const options = input.options ?? []
  if (!Array.isArray(options) || options.length > 12) return null
  const choices: AgentQuestion['options'] = []
  for (const option of options) {
    if (!option || typeof option !== 'object' || Array.isArray(option)) return null
    const { label, description = '' } = option as Record<string, unknown>
    if (
      typeof label !== 'string' ||
      !label.trim() ||
      label.length > 200 ||
      typeof description !== 'string' ||
      description.length > 1000
    )
      return null
    choices.push({ label, description })
  }
  if (new Set(choices.map(option => option.label)).size !== choices.length) return null
  return { id: 'question', question: input.question.trim(), options: choices, secret: false }
}
