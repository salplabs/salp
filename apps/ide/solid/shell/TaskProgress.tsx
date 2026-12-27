import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import {
  Button,
  Count,
  Icon,
  MorphDock,
  MorphDockPill,
  Progress,
  type MorphDockTrigger
} from '@salpland/ui'
import { taskProgress, type TaskProgress as Task } from '~/shared/taskProgress'
import { shellStyles as s } from './shell.styles'

const percent = (task: Task) =>
  task.total ? Math.min(100, Math.max(0, ((task.completed ?? 0) / task.total) * 100)) : undefined
const description = (task: Task) =>
  `${task.label}${task.detail ? ` · ${task.detail}` : ''}${task.total ? ` · ${task.completed ?? 0}/${task.total}` : ''}`

export function TaskProgress() {
  const [open, setOpen] = createSignal(false)
  const [retained, setRetained] = createSignal(false)
  const tasks = taskProgress.tasks
  const [ready, setReady] = createSignal(false)
  // Keep quick operations quiet. The deadline belongs to the task, so frequent
  // progress updates cannot postpone visibility. Errors are always immediate.
  createEffect(tasks, current => {
    const delay = current.some(task => task.error)
      ? 0
      : Math.max(0, Math.min(...current.map(task => task.startedAt + 300 - Date.now())))
    setReady(current.length > 0 && delay === 0)
    if (!current.length || delay === 0) return
    const timer = setTimeout(() => setReady(true), delay)
    return () => clearTimeout(timer)
  })
  const active = createMemo(() => tasks().filter(task => !task.error))
  const failed = () => tasks().length > 0 && !active().length
  const first = () => active()[0] ?? tasks()[0]
  const aggregate = () =>
    active().length && active().every(task => task.total)
      ? active().reduce((sum, task) => sum + (percent(task) ?? 0), 0) / active().length
      : undefined
  const pill = (trigger: MorphDockTrigger) => (
    <MorphDockPill
      {...trigger}
      size="sm"
      tone={failed() ? 'danger' : 'accent'}
      icon={failed() ? 'circle-alert' : (first()?.icon ?? 'download')}
      aria-label={tasks().map(description).join('; ')}
    >
      <span class="w-14">
        <Progress
          label="Background task progress"
          size="sm"
          tone={failed() ? 'danger' : undefined}
          value={failed() ? 100 : aggregate()}
        />
      </span>
      <Count value={tasks().length} />
    </MorphDockPill>
  )
  return (
    // The pill keeps its place in the bar; the panel grows out of it like the agent pill.
    <div data-task-progress-dock class="relative flex h-5 w-28 flex-none items-center">
      <Show when={ready() || retained()}>
        <MorphDock
          class="absolute bottom-0 left-0 z-40 flex"
          open={open()}
          onOpenChange={next => {
            if (next) setRetained(true)
            setOpen(next)
          }}
          label="Background tasks"
          preset="summon"
          anchor="bottom-start"
          width={352}
          maxHeight="min(28rem, calc(100dvh - 3rem))"
          onCollapsed={() => {
            if (!untrack(open) && !untrack(tasks).length) setRetained(false)
          }}
          pill={pill}
          header={
            <div class={s.taskHeader}>
              <span class="text-sm font-medium text-(--salp-text-highlighted)">
                Background tasks
              </span>
              <Count value={active().length} class="text-xs text-(--salp-text-muted)" />
              <Button
                size="xs"
                variant="ghost"
                icon="chevron-down"
                class="ms-auto"
                aria-label="Minimize tasks"
                onClick={() => setOpen(false)}
              />
            </div>
          }
        >
          <div class={s.taskList} role="log" aria-label="Task progress">
            <Show
              when={tasks().length}
              fallback={
                <p class={s.taskEmpty}>
                  <Icon name="circle-check" class="text-(--salp-success)" />
                  All tasks finished.
                </p>
              }
            >
              <For each={tasks()} keyed={task => task.id}>
                {task => (
                  <div class={s.task}>
                    <span class={s.taskIcon} data-tone={task().error ? 'error' : undefined}>
                      <Icon name={task().error ? 'circle-alert' : task().icon} size={15} />
                    </span>
                    <span class="min-w-0 truncate text-sm text-(--salp-text-highlighted)">
                      {task().label}
                    </span>
                    <Show
                      when={task().error}
                      fallback={
                        <span class="text-xs tabular-nums text-(--salp-text-muted)">
                          {task().total ? `${Math.round(percent(task()) ?? 0)}%` : ''}
                        </span>
                      }
                    >
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="x"
                        aria-label={`Dismiss ${task().label}`}
                        onClick={() => taskProgress.dismiss(task().id)}
                      />
                    </Show>
                    <Show
                      when={!task().error}
                      fallback={
                        <p role="alert" class={s.taskDetail} data-tone="error">
                          {task().error}
                        </p>
                      }
                    >
                      <p class={s.taskDetail}>{task().detail ?? 'Working…'}</p>
                      <span class="col-span-2 col-start-2">
                        <Progress
                          label={task().label}
                          size="xs"
                          max={task().total || 1}
                          value={task().total ? (task().completed ?? 0) : undefined}
                        />
                      </span>
                    </Show>
                  </div>
                )}
              </For>
            </Show>
          </div>
        </MorphDock>
      </Show>
    </div>
  )
}
