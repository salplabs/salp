import type { AgentEvent } from '@salplabs/agent-host/protocol'
import type { AgentMessageContext } from './threads'

type Approval = Extract<AgentEvent, { type: 'permission' }>
type Question = Extract<AgentEvent, { type: 'input' }>
type Request = Approval | Question

/** What a turn is doing. Only an asking one has requests, and nothing follows after stopping. */
export type RunState =
  | { is: 'working' }
  /** Commands and questions wait for the user, oldest first. */
  | { is: 'asking'; requests: readonly [Request, ...Request[]] }
  /** Its last word was an error. */
  | { is: 'failed' }
  /** It was stopped; what it did so far is still being read. */
  | { is: 'stopping' }

/** One thread's turn. Replaced, never mutated. */
export type AgentRun = {
  readonly threadId: string
  readonly turnId: string
  readonly startedAt: number
  readonly prompt: string
  readonly context: AgentMessageContext
  readonly abort: AbortController
  readonly state: RunState
  /** The provider takes messages during a turn. */
  readonly steerable: boolean
  /** The queued message on its way into the turn. */
  readonly sending: { id: string; task: Promise<boolean> } | null
}

const WORKING: RunState = { is: 'working' }

const requestsOf = (state: RunState): readonly Request[] =>
  state.is === 'asking' ? state.requests : []

export const approvalsOf = ({ state }: AgentRun) =>
  requestsOf(state).filter(request => request.type === 'permission')
export const questionOf = ({ state }: AgentRun) =>
  requestsOf(state).find(request => request.type === 'input')

export const isWaitingFor = ({ state }: AgentRun, requestId: string) =>
  requestsOf(state).some(request => request.requestId === requestId)

/** A request was answered, by the user or elsewhere. */
export function answered(state: RunState, requestId: string): RunState {
  if (state.is !== 'asking') return state
  const [first, ...others] = state.requests.filter(request => request.requestId !== requestId)
  return first ? { is: 'asking', requests: [first, ...others] } : WORKING
}

export function afterEvent(state: RunState, event: AgentEvent): RunState {
  if (state.is === 'stopping') return state
  switch (event.type) {
    case 'permission':
    case 'input': {
      const [first = event, ...others] = [...requestsOf(state), event]
      return { is: 'asking', requests: [first, ...others] }
    }
    case 'inputResolved':
      return answered(state, event.requestId)
    case 'error':
      return { is: 'failed' }
    case 'text':
    case 'thinking':
    case 'tool':
    case 'status':
      // It went on after the error.
      return state.is === 'failed' ? WORKING : state
    default:
      return state
  }
}

export const takesMessages = ({ steerable, state }: AgentRun) =>
  steerable && (state.is === 'working' || state.is === 'asking')

/** What a running thread shows. */
export type AgentRunView = {
  startedAt: number
  canSteer: boolean
  steeringId: string | null
  approval: Approval | null
  approvals: number
  question: Question | null
}

export function runView(run: AgentRun): AgentRunView {
  const approvals = approvalsOf(run)
  return {
    startedAt: run.startedAt,
    canSteer: takesMessages(run),
    steeringId: run.sending?.id ?? null,
    approval: approvals[0] ?? null,
    approvals: approvals.length,
    question: questionOf(run) ?? null
  }
}
