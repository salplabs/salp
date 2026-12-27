import { For, Show } from 'solid-js'
import {
  Alert,
  Button,
  Checkbox,
  Icon,
  InspectorSection,
  PropertyRow,
  NumberScrubField,
  Select,
  Slider,
  Switch
} from '@salpland/ui'
import { sameDocumentPath } from '../../../app/workbench/editor/documentIdentity'
import type { ModelController } from './useModelRuntime'

const fileName = (path: string) => path.split('/').pop() ?? path
/** The selected clip's playback settings; Parts lists the clips and the dock keys them. */
export function ModelAnimation(props: { api: ModelController }) {
  const clips = () => props.api.animationClips,
    playback = () => props.api.animationPlayback
  const otherFiles = () =>
    clips().connectedAnimationPaths.filter(
      path => !sameDocumentPath(path, clips().activeAnimationPath)
    )
  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
      <Show when={clips().animateStatus}>
        <Alert tone="warning" title={clips().animateStatus ?? ''} />
      </Show>
      <Show when={clips().diagnostics.length}>
        <Alert
          tone="warning"
          title="Animation schema diagnostics — unsupported values are preserved where possible."
        >
          <ul class="list-disc ps-4 text-2xs">
            <For each={clips().diagnostics.slice(0, 4)}>{message => <li>{message}</li>}</For>
            <Show when={clips().diagnostics.length > 4}>
              <li>…and {clips().diagnostics.length - 4} more</li>
            </Show>
          </ul>
        </Alert>
      </Show>
      <InspectorSection label="Playback" icon="film" density="dense" collapsible>
        <Show
          when={clips().connectedAnimationPaths.length > 1}
          fallback={
            <Show when={clips().activeAnimationPath}>
              {path => (
                <PropertyRow label="File">
                  <span class="flex min-w-0 items-center gap-1 font-mono text-2xs text-[var(--salp-text)]">
                    <Icon
                      name="file-json"
                      size="xs"
                      class="shrink-0 text-[var(--salp-text-muted)]"
                    />
                    <span class="truncate">{fileName(path())}</span>
                  </span>
                </PropertyRow>
              )}
            </Show>
          }
        >
          <PropertyRow label="File">
            <Select
              ariaLabel="Animation file"
              class="w-full"
              size="xs"
              value={clips().activeAnimationPath}
              placeholder="Select animation"
              options={clips().connectedAnimationPaths.map(path => ({
                value: path,
                label: fileName(path)
              }))}
              onValueChange={path => {
                if (path) void clips().selectAnimationFile(path)
              }}
            />
          </PropertyRow>
        </Show>
        <Show when={clips().animationDocument && otherFiles().length}>
          <PropertyRow label="Import">
            <Select
              ariaLabel="Import clips from"
              class="min-w-0 flex-1"
              size="xs"
              placeholder="Linked animation file"
              value={clips().animationImportPath}
              options={otherFiles().map(path => ({ value: path, label: fileName(path) }))}
              onValueChange={path => clips().setAnimationImportPath(path)}
            />
            <Button
              label="Import"
              size="xs"
              variant="soft"
              disabled={!clips().animationImportPath}
              onClick={() => void clips().importAnimationFile()}
            />
          </PropertyRow>
        </Show>
        <Show when={clips().activeAnimateClip}>
          <PropertyRow label="Speed">
            <NumberScrubField
              ariaLabel="Preview speed"
              value={playback().animatePlaybackSpeed}
              min={0.05}
              step={0.05}
              size="xs"
              class="w-24"
              onValueChange={value => playback().setAnimatePlaybackSpeed(String(value))}
            />
            <span class="truncate text-3xs text-[var(--salp-text-dimmed)]">Preview only</span>
          </PropertyRow>
        </Show>
      </InspectorSection>
      <InspectorSection
        label="Onion skin"
        icon="layers"
        density="dense"
        collapsible
        description={playback().onionEnabled ? undefined : 'Ghost the poses around the playhead.'}
        actions={
          <Switch
            ariaLabel="Onion skin"
            size="sm"
            checked={playback().onionEnabled}
            onCheckedChange={value => playback().setOnionEnabled(value)}
          />
        }
      >
        <Show when={playback().onionEnabled}>
          <PropertyRow label="Mode">
            <Select
              ariaLabel="Onion mode"
              class="w-full"
              size="xs"
              value={playback().onionMode}
              options={[
                { value: 'previous', label: 'Previous' },
                { value: 'neighbors', label: 'Neighbors' },
                { value: 'neighbors_rest', label: 'Neighbors and rest' }
              ]}
              onValueChange={value => {
                if (value === 'previous' || value === 'neighbors' || value === 'neighbors_rest')
                  playback().setOnionMode(value)
              }}
            />
          </PropertyRow>
          <PropertyRow label="Opacity">
            <Slider
              ariaLabel="Onion opacity"
              class="w-full"
              value={playback().onionOpacity}
              min={0.15}
              max={0.8}
              step={0.05}
              onValueChange={value => playback().setOnionOpacity(value)}
            />
          </PropertyRow>
          <Checkbox
            label="Keyed bones only"
            size="xs"
            checked={playback().onionKeyedBonesOnly}
            onCheckedChange={value => playback().setOnionKeyedBonesOnly(value)}
          />
        </Show>
      </InspectorSection>
      <Show when={clips().animationDirty}>
        <p role="status" class="flex items-center gap-1 text-3xs text-[var(--salp-warning)]">
          <Icon name="circle-dot" size="xs" />
          Unsaved animation edits
        </p>
      </Show>
    </div>
  )
}
