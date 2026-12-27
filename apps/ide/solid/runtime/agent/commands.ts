import type { AgentController } from '../../../app/workbench/agent/useAgentSidebar'
import { NEW_THREAD_KEY } from '../../../app/workbench/agent/useAgentSidebar'
import { defaultModel } from '../../../app/workbench/agent/models'
import { openSignInPage } from '../../../app/workbench/agent/client'
import { runThreadMenu } from '../../../app/workbench/agent/threadMenu'
import { updatePreference } from '../../../app/utils/idePreferences'
import type { AgentAction } from '../../agent/contracts'

/** Semantic admission remains canonical; detached controls cannot act on replaced requests. */
export async function dispatchAgent(agent: AgentController, action: AgentAction) {
  const state = agent.snapshot()
  if (
    'thread' in action &&
    action.thread &&
    !state.threads.some(thread => thread.id === action.thread)
  )
    return
  switch (action.type) {
    case 'draft':
      agent.setDraft(action.thread ?? NEW_THREAD_KEY, action.value)
      break
    case 'attachFiles':
      agent.attachFiles(action.thread ?? NEW_THREAD_KEY, action.files)
      break
    case 'mentions':
      agent.setMentions(action.thread ?? NEW_THREAD_KEY, [...new Set(action.paths)])
      break
    case 'send':
      if (action.now) await agent.submitNow(action.thread, action.text)
      else await agent.submit(action.thread, action.text, { fromDraft: true })
      break
    case 'sendQueuedNow':
      await agent.steer(action.thread, action.id)
      break
    case 'retry':
      agent.retry(action.thread)
      break
    case 'suggestion':
      agent.useSuggestion(action.thread)
      break
    case 'openThread':
      agent.openThread(action.thread)
      break
    case 'openDesk':
      await agent.openDesk()
      break
    case 'clearDesk':
      agent.clearDesk()
      break
    case 'panel':
      agent.showInPanel(action.thread)
      break
    case 'useTake':
      await agent.useTake(action.thread, action.paths)
      break
    case 'takesDone':
      agent.closeTakes(action.thread)
      break
    case 'summon':
      await agent.summon(action.text)
      break
    case 'newThread':
      agent.newThread()
      break
    case 'stop':
      agent.stop(action.thread)
      break
    case 'mode':
      agent.setMode(action.thread, action.value)
      break
    case 'rewind':
      await agent.rewind(action.thread, action.message, action.files)
      break
    case 'fork':
      agent.forkThread(action.thread, action.message)
      break
    case 'side':
      agent.sideChat(action.thread, action)
      break
    case 'snooze':
      agent.snooze(action.thread, action.until)
      break
    case 'wake':
      agent.wake(action.thread)
      break
    case 'resume':
      agent.resumeAtReset(action.thread)
      break
    case 'threadMenu':
      runThreadMenu(agent, action.thread, action.item)
      break
    case 'activity':
      updatePreference('agentToolActivity', action.value)
      break
    case 'refreshLimits':
      await agent.refreshLimits()
      break
    case 'test':
      await agent.testDraft(action.thread)
      break
    case 'cancelSignIn':
      agent.cancelSignIn()
      break
    case 'openSourceControl':
      agent.openSourceControl()
      break
    case 'refresh':
      await agent.refreshStatus()
      break
    case 'retryStorage':
      await agent.retryStorage()
      break
    case 'captureSelection':
      agent.captureSelection()
      break
    case 'clearSelection':
      agent.clearSelection()
      break
    case 'toggleActiveFile':
      agent.toggleActiveFile()
      break
    case 'toggleWebSearch':
      agent.toggleWebSearch()
      break
    case 'openFile':
      await agent.openProjectFile(action.path)
      break
    case 'openReview':
      agent.openReview(action.thread, action.path)
      break
    case 'provider':
      if (action.thread) agent.setProvider(action.thread, action.value)
      else
        agent.setDefaultModel(
          action.value,
          agent.modelChoices(action.value)[0]?.id ?? defaultModel(action.value)
        )
      break
    case 'model':
      if (action.thread) agent.setModel(action.thread, action.value)
      else agent.setDefaultModel(state.provider, action.value === 'custom' ? '' : action.value)
      break
    case 'effort':
      if (action.thread) agent.setEffort(action.thread, action.value)
      else agent.setDefaultEffort(action.value)
      break
    case 'signIn':
      if (!state.signingIn) await agent.signIn(action.provider)
      break
    case 'signInCode':
      await agent.submitSignInCode(action.code)
      break
    case 'openSignInPage':
      if (state.signInUrl) await openSignInPage(state.signInUrl)
      break
    case 'permission':
      if (state.runs[action.thread]?.approval?.requestId !== action.request) return
      // Switching the mode answers what waits already.
      if (action.allow && action.always) agent.setMode(action.thread, 'full')
      else await agent.decidePermission(action.allow, action.thread)
      break
    case 'questionDraft':
      agent.setQuestionAnswers(action.request, action.answers)
      break
    case 'skipQuestion':
      if (state.runs[action.thread]?.question?.requestId === action.request)
        await agent.answerQuestion({ status: 'skipped' }, action.thread)
      break
    case 'answer': {
      const question = state.runs[action.thread]?.question
      if (question?.requestId !== action.request) return
      if (question.questions.some(entry => !action.answers[entry.id]?.trim())) return
      await agent.answerQuestion(
        Object.fromEntries(
          question.questions.map(entry => [entry.id, { answers: [action.answers[entry.id] ?? ''] }])
        ),
        action.thread
      )
      break
    }
    case 'unqueue':
      if (agent.queuedEntriesOf(action.thread)[action.index]?.text !== action.text) return
      if (action.edit) agent.editQueued(action.thread, action.index)
      else agent.unqueue(action.thread, action.index)
      break
    case 'review': {
      if (state.reviewLoading) return
      const change = state.changesets.find(entry => entry.id === action.changeset)
      if (
        !change ||
        (action.paths &&
          !action.paths.every(path => change.entries.some(entry => entry.path === path)))
      )
        return
      if (action.decision === 'keep')
        await agent.acceptChanges(change.id, action.paths, action.prefer)
      else if (action.decision === 'reject') await agent.rejectChanges(change.id, action.paths)
      else await agent.recheckChanges(change.id)
      break
    }
  }
}
