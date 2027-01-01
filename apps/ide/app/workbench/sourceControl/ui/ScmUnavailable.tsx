import { Show } from 'solid-js'
import { Button, Empty } from '@salplabs/ui'
import { PanelLoading } from '~/shell/sidebar/ui/PanelLoading'
import type { SourceControl } from '../sourceControl'

export function ScmUnavailable(props: { scm: SourceControl }) {
  return (
    <Show
      when={props.scm.hasGit()}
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
        when={props.scm.status()}
        fallback={
          <Show
            when={!props.scm.refreshing() && props.scm.error()}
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
          when={props.scm.status()?.available && !props.scm.status()?.isRepository}
          fallback={
            <Empty
              variant="sidebar"
              tone="warning"
              icon="triangle-alert"
              title={
                props.scm.status()?.isRepository
                  ? 'Git repository unavailable'
                  : 'Git is unavailable'
              }
              description={
                props.scm.status()?.message ?? 'Source Control cannot operate on this project.'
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
                loading={props.scm.busy()}
                onClick={() => props.scm.init()}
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
