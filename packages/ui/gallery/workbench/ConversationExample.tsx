import { Badge, Button, Card, ChatMessages, ChatReasoning } from '@salpland/ui'
import { useWorkbenchModel } from './model'

export function ConversationExample() {
  const { messages, setMessages } = useWorkbenchModel()
  return (
    <>
      <Card
        class="salp-gallery-wide col-span-full"
        title="Conversation"
        description="A readable transcript that follows along without losing your place."
        actions={
          <Badge tone="success" variant="outline">
            Agent ready
          </Badge>
        }
        footer={
          <div class="salp-gallery-row flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              icon="plus"
              onClick={() =>
                setMessages(items => [
                  ...items,
                  {
                    id: String(items.length + 1),
                    role: 'assistant',
                    content: 'The preview is ready. You can tune the colors and density from here.'
                  }
                ])
              }
            >
              Append reply
            </Button>
            <span class="salp-gallery-note text-xs leading-5 text-[var(--salp-text-muted)]">
              Scroll up to pause following new messages.
            </span>
          </div>
        }
      >
        <ChatMessages class="salp-gallery-chat h-48" messages={messages()} />
        <ChatReasoning title="Implementation notes">
          Presentation stays separate from resource ownership and the editor's undo history.
        </ChatReasoning>
      </Card>
    </>
  )
}
