import { createMemo, createSignal, Errored, For, Loading, Show } from 'solid-js'
import { Alert, Button, createCopyFeedback, Dialog, ToolbarButton } from '@salplabs/ui'
import { APP_CONTACT, APP_CREATOR, APP_PUBLISHER, WEB_APP_VERSION } from '../../app/utils/appInfo'

const details = [
  // Named once when a creator publishes it too.
  ...(APP_CREATOR.includes(APP_PUBLISHER)
    ? [{ label: 'Made by', value: APP_CREATOR }]
    : [
        { label: 'Created by', value: APP_CREATOR },
        { label: 'Published by', value: APP_PUBLISHER }
      ]),
  ...(APP_CONTACT ? [{ label: 'Contact', value: APP_CONTACT }] : [])
]

export default function AboutWindow(props: {
  native: boolean
  onClose(): void
  onOpenLicenses(version?: string): Promise<void>
}) {
  const [opening, setOpening] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const feedback = createCopyFeedback({ duration: 1500 })
  let resolvedVersion: string | undefined
  const version = createMemo(async () => {
    resolvedVersion = props.native
      ? await (await import('@tauri-apps/api/app')).getVersion()
      : WEB_APP_VERSION
    return resolvedVersion
  })
  function copyVersion() {
    const version = resolvedVersion
    if (version) void feedback.copy(`Salp ${version}`)
  }
  async function openLicenses() {
    setOpening(true)
    setError(null)
    try {
      await props.onOpenLicenses(resolvedVersion)
      props.onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setOpening(false)
    }
  }
  return (
    <Dialog
      open
      size="sm"
      onOpenChange={open => {
        if (!open) props.onClose()
      }}
      title="About Salp"
      footer={
        <>
          <Button
            variant="outline"
            icon="scroll-text"
            label="Licenses & notices"
            loading={opening()}
            loadingLabel="Opening notices…"
            onClick={() => void openLicenses()}
          />
          <Button label="Close" onClick={() => props.onClose()} />
        </>
      }
    >
      <div class="flex flex-col gap-5">
        <div class="flex items-center gap-4">
          <img
            src="/pwa-192.png"
            width="56"
            height="56"
            alt=""
            class="size-14 flex-none object-contain"
          />
          <div class="min-w-0">
            <p class="text-lg leading-6 font-semibold tracking-tight text-[var(--salp-text-highlighted)]">
              Salp
            </p>
            <p class="text-ui text-[var(--salp-text-muted)]">IDE for Minecraft Bedrock creators</p>
            <div class="mt-1 flex items-center gap-1 text-ui text-[var(--salp-text-muted)]">
              <Errored fallback={() => <span role="alert">Version unavailable</span>}>
                <Loading fallback={<span role="status">Loading version…</span>}>
                  <span class="select-text font-mono tabular-nums">Version {version()}</span>
                  <ToolbarButton
                    variant="ghost"
                    size="xs"
                    icon={feedback.icon()}
                    label={feedback.label({
                      idle: 'Copy version',
                      copied: 'Version copied',
                      failed: 'Version not copied'
                    })}
                    tooltip="Copy"
                    onClick={copyVersion}
                  />
                  <feedback.Status copied="Version copied" failed="Version not copied" />
                </Loading>
              </Errored>
            </div>
          </div>
        </div>
        <dl class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 border-y border-[var(--salp-border)] py-4 text-ui">
          <For each={details}>
            {item => (
              <>
                <dt class="text-[var(--salp-text-muted)]">{item.label}</dt>
                <dd class="min-w-0 select-text break-words text-[var(--salp-text)]">
                  {item.value}
                </dd>
              </>
            )}
          </For>
        </dl>
        <p class="text-xs leading-5 text-[var(--salp-text-dimmed)]">
          Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.
        </p>
        <Show when={error()}>
          {message => (
            <Alert tone="danger" title="Could not open licenses" description={message()} />
          )}
        </Show>
      </div>
    </Dialog>
  )
}
