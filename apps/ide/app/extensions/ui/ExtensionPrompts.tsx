import { For, Show } from 'solid-js'
import { Button, Dialog } from '@salplabs/ui'
import type { ExtensionPrompts as Prompts } from '../extensionPrompts'

/** The questions before extensions run code: once per computer, and once per project. */
export function ExtensionPrompts(props: { prompts: Prompts }) {
  const question = () => props.prompts.question()
  return (
    <>
      <Dialog
        alert
        size="sm"
        open={!!props.prompts.notice()}
        title="Install extensions"
        onOpenChange={open => {
          if (!open) props.prompts.notice()?.answer(false)
        }}
        footer={
          <div class="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => props.prompts.notice()?.answer(false)}>
              Cancel
            </Button>
            <Button
              variant="solid"
              tone="primary"
              onClick={() => props.prompts.notice()?.answer(true)}
            >
              Continue
            </Button>
          </div>
        }
      >
        <p class="text-sm">
          Extensions can run code. We review every release, but only install what you need.
        </p>
      </Dialog>
      <Dialog
        alert
        size="sm"
        open={!!question()}
        title="Allow the code of this project?"
        onOpenChange={open => {
          if (!open) void props.prompts.answer(null)
        }}
        footer={
          <div class="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => void props.prompts.answer(false)}>
              Don’t allow
            </Button>
            <Button variant="solid" tone="primary" onClick={() => void props.prompts.answer(true)}>
              Allow
            </Button>
          </div>
        }
      >
        <div class="space-y-3 text-sm">
          <p>
            This project brings code that can read and change your projects. Only allow it if you
            trust whoever made the project.
          </p>
          <ul class="space-y-2">
            <For each={question()?.extensions ?? []}>
              {extension => (
                <li>
                  <span class="font-medium">{extension.name}</span>
                  <span class="block text-xs text-[var(--salp-text-muted)]">
                    {[
                      extension.source === 'project'
                        ? 'From the project folder'
                        : 'From the registry',
                      ...(extension.contributes.includes('ui') ? ['has full access to Salp'] : [])
                    ].join(', ')}
                  </span>
                </li>
              )}
            </For>
            <Show when={question()?.scripts}>
              <li>
                <span class="font-medium">Generator scripts and plugins</span>
                <span class="block text-xs text-[var(--salp-text-muted)]">
                  They run when you build the project
                </span>
              </li>
            </Show>
          </ul>
        </div>
      </Dialog>
    </>
  )
}
