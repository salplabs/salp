import { For, Show } from 'solid-js'
import { AgentRequestCard, Button, ChoiceCards, Icon, Input } from '@salplabs/ui'
import { isCommandTool, toolBaseName } from '../../app/workbench/agent/outcomes'
import { useAgent } from './AgentContext'

export function AgentRequests(props: { threadId: string }) {
  const ui = useAgent()
  // The controller keeps the answers, so they survive tab switches and closing the summon panel.
  const thread = () => ui.thread(props.threadId)
  const run = () => thread()?.run ?? null
  /** Side chats and the Desk ask about every command. */
  const asks = () => !!thread()?.side || !!thread()?.desk
  const answers = () => ui.agent.runs.answers.value[run()?.question?.requestId ?? ''] ?? {}
  const setAnswer = (request: string, id: string, value: string) =>
    ui.agent.runs.setAnswers(request, { ...answers(), [id]: value })
  return (
    <>
      <Show when={run()?.question}>
        {question => (
          <AgentRequestCard>
            <form
              aria-label="Agent question"
              class="contents"
              onSubmit={event => {
                event.preventDefault()
                ui.answerQuestion(props.threadId, question().requestId)
              }}
            >
              <For each={question().questions} keyed={entry => entry.id}>
                {entry => (
                  <fieldset class="space-y-2">
                    <legend class="mb-2 text-sm font-medium">{entry().question}</legend>
                    <ChoiceCards
                      ariaLabel={entry().question}
                      value={answers()[entry().id] ?? ''}
                      options={entry().options.map(option => ({
                        value: option.label,
                        label: option.label,
                        description: option.description
                      }))}
                      onValueChange={value => setAnswer(question().requestId, entry().id, value)}
                    />
                    <Input
                      ariaLabel={entry().question}
                      type={entry().secret ? 'password' : 'text'}
                      placeholder="Your answer"
                      inputProps={{ maxlength: 20_000 }}
                      value={answers()[entry().id] ?? ''}
                      required
                      onValueChange={value => setAnswer(question().requestId, entry().id, value)}
                    />
                  </fieldset>
                )}
              </For>
              <div class="flex justify-end gap-2">
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => ui.agent.runs.stop(props.threadId)}
                >
                  Stop
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => ui.skipQuestion(props.threadId, question().requestId)}
                >
                  Skip question
                </Button>
                <Button type="submit" size="xs" tone="primary">
                  Send answer
                </Button>
              </div>
            </form>
          </AgentRequestCard>
        )}
      </Show>
      <Show when={run()?.approval}>
        {request => {
          const command = () => isCommandTool(request().tool)
          const decide = (allow: boolean, always = false) =>
            ui.decidePermission(props.threadId, request().requestId, allow, always)
          return (
            <AgentRequestCard aria-label="Approval">
              <div class="flex items-center gap-2">
                <Icon name={command() ? 'square-terminal' : 'wrench'} size={14} class="shrink-0" />
                <h3 class="min-w-0 flex-1 text-sm font-medium">
                  {command()
                    ? 'Run this command on your computer?'
                    : `Use ${toolBaseName(request().tool)}?`}
                </h3>
                <Show when={(run()?.approvals ?? 0) > 1}>
                  <span class="text-xs text-[var(--salp-text-muted)]">
                    {`${run()?.approvals} waiting`}
                  </span>
                </Show>
              </div>
              <pre class="max-h-40 overflow-auto rounded-lg bg-[var(--salp-surface-muted)] p-3 font-mono text-xs whitespace-pre-wrap">
                {request().summary}
              </pre>
              <p class="text-xs text-[var(--salp-text-muted)]">
                {command()
                  ? `${request().tool} · starts in the project folder. Files it changes there are not part of the changes to review.`
                  : `${request().tool} · from your own Claude Code or Codex setup.`}
              </p>
              <div class="flex flex-wrap justify-end gap-2">
                <Button size="xs" variant="ghost" onClick={() => decide(false)}>
                  Decline
                </Button>
                <Show when={!asks()}>
                  <Button size="xs" variant="outline" onClick={() => decide(true, true)}>
                    Full access for this thread
                  </Button>
                </Show>
                <Button size="xs" tone="primary" onClick={() => decide(true)}>
                  Approve
                </Button>
              </div>
            </AgentRequestCard>
          )
        }}
      </Show>
    </>
  )
}
