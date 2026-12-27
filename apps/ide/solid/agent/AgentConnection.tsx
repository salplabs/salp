import { createMemo, createSignal, Show } from 'solid-js'
import { Alert, Button, createCopyFeedback, Icon, Input } from '@salpland/ui'
import type { AgentProviderId } from '@salpland/agent-host/protocol'
import { providerLabel } from '../../app/workbench/agent/models'
import { useAgentUi } from './AgentContext'

type Issue = {
  kind: 'host' | 'signIn' | 'signingIn' | 'unavailable'
  title: string
  detail: string
}

/** Salp runs the user's own install, so there is one sign-in for both. */
function signInDetail(provider: AgentProviderId, native: boolean): string {
  const command = provider === 'codex' ? 'codex login' : 'claude auth login'
  if (!native) return `Run ${command} on the machine running Salp, then check again.`
  return `Use your ${provider === 'codex' ? 'ChatGPT' : 'Claude'} account. This signs in your own ${providerLabel(provider)} install, which Salp runs with your settings, skills and tools.`
}

export function AgentConnection(props: {
  provider: AgentProviderId
  compact?: boolean
  onSetUp?(): void
}) {
  const ui = useAgentUi()
  const copyLink = createCopyFeedback()
  const [code, setCode] = createSignal('')
  const label = () => providerLabel(props.provider)
  const provider = () => ui.state.providers.find(entry => entry.id === props.provider)
  const issue = createMemo((): Issue | null => {
    if (ui.state.hostError)
      return { kind: 'host', title: 'The agent host is not running', detail: ui.state.hostError }
    if (ui.state.signingIn === props.provider)
      return {
        kind: 'signingIn',
        title: 'Finish signing in in your browser',
        detail: !ui.state.signInUrl
          ? 'Opening the sign-in page…'
          : ui.state.signInAcceptsCode
            ? 'Salp opened the sign-in page. If it shows a code instead of returning here, paste the code below.'
            : 'Salp opened the sign-in page. This updates once the page says you are signed in.'
      }
    const current = provider()
    if (!current || current.available) return null
    if (current.authenticated === false)
      return {
        kind: 'signIn',
        title: `Sign in to ${label()}`,
        detail: signInDetail(props.provider, ui.state.native)
      }
    return {
      kind: 'unavailable',
      title: `${label()} is not available`,
      detail: current.detail ?? 'The provider could not start.'
    }
  })
  const connected = () => !ui.state.hostError && provider()?.available === true
  const submitCode = (event: SubmitEvent) => {
    event.preventDefault()
    if (!code().trim()) return
    void ui.run({ type: 'signInCode', code: code() })
    setCode('')
  }
  return (
    <Show
      when={!props.compact}
      fallback={
        <Show when={!connected()}>
          <div
            class="flex min-h-5 items-center gap-2 text-xs text-[var(--salp-text-muted)]"
            role="status"
          >
            <Icon name="plug" size={14} />
            <span class="min-w-0 flex-1">
              {issue()?.title ?? 'Connect Claude Code or Codex to start.'}
            </span>
            <Button size="xs" variant="link" onClick={props.onSetUp}>
              {ui.state.signingIn ? 'Continue' : 'Set up'}
            </Button>
          </div>
        </Show>
      }
    >
      <Show when={issue()}>
        {current => (
          // Alert renders `description` and `actions`; anything passed as children is dropped.
          <Alert
            title={current().title}
            tone="default"
            icon="plug"
            orientation="vertical"
            description={
              <>
                {current().detail}
                <Show when={current().kind === 'signingIn' && ui.state.signInAcceptsCode}>
                  <form class="mt-3 flex gap-2" onSubmit={submitCode}>
                    <div class="min-w-0 flex-1">
                      <Input
                        size="xs"
                        ariaLabel={`${label()} sign-in code`}
                        placeholder="Paste code"
                        inputProps={{ maxlength: 512, spellcheck: false, autocomplete: 'off' }}
                        value={code()}
                        onValueChange={setCode}
                      />
                    </div>
                    <Button size="xs" type="submit" disabled={!code().trim()}>
                      Continue
                    </Button>
                  </form>
                </Show>
                <Show when={ui.state.signInError}>
                  <p class="mt-2 text-xs text-[var(--salp-danger)]" role="alert">
                    {ui.state.signInError}
                  </p>
                </Show>
              </>
            }
            actions={
              <Show
                when={current().kind === 'signingIn'}
                fallback={
                  <>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!!ui.state.signingIn}
                      onClick={() => ui.run({ type: 'refresh' })}
                    >
                      Check again
                    </Button>
                    <Show when={current().kind === 'signIn' && ui.state.native}>
                      <Button
                        size="xs"
                        icon="external-link"
                        disabled={!!ui.state.signingIn}
                        onClick={() => ui.run({ type: 'signIn', provider: props.provider })}
                      >
                        {ui.state.signInError ? 'Try again' : 'Sign in'}
                      </Button>
                    </Show>
                  </>
                }
              >
                <Button size="xs" variant="ghost" onClick={() => ui.run({ type: 'cancelSignIn' })}>
                  Cancel
                </Button>
                <Show when={ui.state.signInUrl}>
                  {url => (
                    <>
                      <Button
                        size="xs"
                        variant="outline"
                        icon={copyLink.icon()}
                        aria-label={copyLink.label({
                          idle: 'Copy sign-in link',
                          copied: 'Sign-in link copied',
                          failed: 'Sign-in link not copied'
                        })}
                        onClick={() => void copyLink.copy(url())}
                      >
                        {copyLink.label({ idle: 'Copy link' })}
                      </Button>
                      <copyLink.Status copied="Sign-in link copied" />
                      <Button
                        size="xs"
                        variant="outline"
                        icon="external-link"
                        onClick={() => ui.run({ type: 'openSignInPage' })}
                      >
                        Open page
                      </Button>
                    </>
                  )}
                </Show>
              </Show>
            }
          />
        )}
      </Show>
    </Show>
  )
}
