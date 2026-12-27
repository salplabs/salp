import { Show } from 'solid-js'
import { Button, Empty } from '@salpland/ui'
import { PanelLoading } from './PanelLoading'
import type { SourceControlPanelSnapshot, SourceControlPanelCommands } from './contracts'

export function ScmUnavailable(props: {
  state: SourceControlPanelSnapshot
  commands: SourceControlPanelCommands
}) {
  return (
    <Show
      when={props.state.hasGit}
      fallback={
        <Empty
          variant="sidebar"
          icon="monitor-smartphone"
          title="Source control lives in the desktop app"
          description="Git integration needs filesystem access. Open this project in Salp Desktop to stage, commit and sync changes."
        />
      }
    >
      <Show
        when={props.state.status}
        fallback={
          <Show
            when={!props.state.loading && props.state.error}
            fallback={<PanelLoading label="Loading source control" />}
          >
            {error => (
              <Empty
                variant="sidebar"
                tone="warning"
                icon="triangle-alert"
                title="Could not read Git status"
                description={error()}
              />
            )}
          </Show>
        }
      >
        <Show
          when={props.state.status?.available && !props.state.status.isRepository}
          fallback={
            <Empty
              variant="sidebar"
              tone="warning"
              icon="triangle-alert"
              title={
                props.state.status?.isRepository
                  ? 'Git repository unavailable'
                  : 'Git is unavailable'
              }
              description={
                props.state.status?.message ?? 'Source Control cannot operate on this project.'
              }
            />
          }
        >
          <Empty
            variant="sidebar"
            icon="git-branch"
            title="No Git repository"
            description="This project isn't tracked by Git yet. Initialize a repository to track changes, commit snapshots and sync with a remote."
            actions={
              <Button
                block
                tone="primary"
                icon="git-branch-plus"
                loading={props.state.busy}
                onClick={() => props.commands.act('init')}
              >
                Initialize Repository
              </Button>
            }
          />
        </Show>
      </Show>
    </Show>
  )
}
