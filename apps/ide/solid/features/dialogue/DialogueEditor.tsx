import {
  Alert,
  Badge,
  Button,
  Dialog,
  EditorPanelHost,
  Empty,
  Input,
  InspectorSection,
  IssueList,
  LoadingState,
  PanelHeading,
  Select,
  ToolbarButton
} from '@salplabs/ui'
import { Errored, Loading, Show, createMemo, untrack } from 'solid-js'
import {
  createDialogueStudio,
  type DialogueStudioProps
} from '../../../app/features/dialogue/runtime/createDialogueStudio'
import type { CanonicalFeatureModel } from '../studio/canonicalFeature'
import { useCanonicalFeature } from '../studio/useCanonicalFeature'
import { DialogueChoices, type DialogueController } from './DialogueChoices'
import { DialoguePreview } from './DialoguePreview'
import { DialogueMap, DialogueScenes } from './DialogueScenes'
import { RichTextField } from './RichTextField'
import { RawSceneText } from './RawSceneText'

export function DialogueEditor(props: { model: CanonicalFeatureModel<DialogueStudioProps> }) {
  return (
    <Errored
      fallback={error => (
        <Alert tone="danger" title="Dialogue Studio failed" description={String(error())} />
      )}
    >
      <Loading fallback={<LoadingState label="Loading dialogue" />}>
        <DialogueContent model={props.model} />
      </Loading>
    </Errored>
  )
}
function DialogueContent(props: { model: CanonicalFeatureModel<DialogueStudioProps> }) {
  const model = createMemo(() => props.model),
    feature = untrack(() => useCanonicalFeature(model()))
  const api = untrack(() => createDialogueStudio(feature.props, feature.runtime)),
    layout = api.layout
  feature.connect(
    {
      ...api.exposed,
      undo: () => feature.runtime.document()?.undo(),
      redo: () => feature.runtime.document()?.redo(),
      canUndo: () => !!feature.runtime.document()?.history.canUndo,
      canRedo: () => !!feature.runtime.document()?.history.canRedo
    },
    layout
  )
  const readOnly = () => !!feature.props.readonly
  const sceneLinks = createMemo(
    () =>
      (api.selectedScene()?.buttons ?? []).filter((_button, index) => !!api.buttonTransition(index))
        .length
  )
  return (
    <div
      class="flex h-full min-h-0 flex-col outline-none"
      onKeyDown={api.preserveNativeClipboardShortcut}
    >
      <Show when={api.sourceError[0]()}>
        <Alert
          tone="danger"
          title="Dialogue source error"
          description={api.sourceError[0]() ?? ''}
        />
      </Show>
      <EditorPanelHost
        layout={{ descriptors: layout.descriptors(), state: layout.state }}
        commands={layout}
        ariaLabel="Dialogue Studio panels"
        renderHeaderContent={panel =>
          panel.id === 'preview' || panel.id === 'inspector' ? (
            <Show when={api.selectedScene()}>
              {scene => (
                <span class="min-w-0 truncate font-mono text-2xs text-[var(--salp-text-muted)]">
                  {scene().scene_tag || 'Untitled scene'}
                </span>
              )}
            </Show>
          ) : undefined
        }
        renderHeaderBadge={panel =>
          panel.id === 'scenes' ? (
            <Badge size="xs" label={api.scenes().length} />
          ) : panel.id === 'inspector' ? (
            <Badge
              size="xs"
              shape="pill"
              variant="soft"
              label={
                api.issueCount()
                  ? `${api.issueCount()} issue${api.issueCount() === 1 ? '' : 's'}`
                  : 'Valid'
              }
              tone={api.issueCount() ? 'warning' : 'success'}
            />
          ) : undefined
        }
        renderHeaderActions={panel =>
          panel.id === 'scenes' ? (
            <>
              <ToolbarButton
                label="Add scene"
                icon="plus"
                size="xs"
                disabled={readOnly()}
                onClick={() => void api.exposed.capabilities.dialogue.addScene()}
              />
              <ToolbarButton
                label="Duplicate scene"
                icon="copy"
                size="xs"
                disabled={readOnly() || !api.selectedScene()}
                onClick={() => void api.exposed.capabilities.dialogue.duplicateScene()}
              />
              <ToolbarButton
                label="Delete scene"
                icon="trash-2"
                size="xs"
                disabled={readOnly() || !api.selectedScene()}
                onClick={() => void api.exposed.capabilities.dialogue.deleteScene()}
              />
            </>
          ) : undefined
        }
        renderPanel={panel => {
          if (panel.id === 'scenes') return <DialogueScenes api={api} readOnly={readOnly()} />
          if (panel.id === 'preview') return <DialoguePreview api={api} />
          if (panel.id === 'map') return <DialogueMap api={api} />
          return (
            <DialogueInspector
              api={api}
              readOnly={readOnly()}
              documentKey={feature.props.documentKey ?? ''}
              links={sceneLinks()}
            />
          )
        }}
      />
      <Dialog
        open={api.plainTextRequest[0]() !== null}
        onOpenChange={open => {
          if (!open) api.plainTextRequest[1](null)
        }}
        closesWithView
        title="Convert rich text to plain text?"
        description="Translations, selectors, scores and nested components will be replaced by their current preview text."
        footer={
          <>
            <Button
              label="Cancel"
              variant="ghost"
              onClick={() => {
                api.plainTextRequest[1](null)
              }}
            />
            <Button
              label="Use plain text"
              tone="warning"
              icon="type"
              onClick={() => api.confirmPlainText()}
            />
          </>
        }
      >
        <p class="text-sm text-[var(--salp-text-muted)]">
          Undo can restore the original rich text.
        </p>
      </Dialog>
    </div>
  )
}

function DialogueInspector(props: {
  api: DialogueController
  readOnly: boolean
  documentKey: string
  links: number
}) {
  const api = props.api
  const issues = () =>
    api.diagnostics().map((diagnostic, index) => ({
      id: `${index}:${diagnostic.message}`,
      severity: diagnostic.severity,
      message: diagnostic.message,
      location: api.diagnosticLocation(diagnostic),
      selected:
        diagnostic.sceneIndex === api.selectedSceneIndex[0]() &&
        diagnostic.buttonIndex === api.selectedDiagnosticButton[0](),
      onSelect: () => api.selectDiagnostic(diagnostic)
    }))
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <Show
        when={api.selectedScene()}
        fallback={<Empty title="No scene selected" description="Add a scene to start writing." />}
      >
        {scene => (
          <>
            <PanelHeading
              icon="message-square"
              eyebrow={`Scene ${api.selectedSceneIndex[0]() + 1} of ${api.scenes().length}`}
              title={scene().scene_tag || 'Untitled scene'}
              description={`${scene().buttons?.length ?? 0} choice${scene().buttons?.length === 1 ? '' : 's'}${props.links ? ` · ${props.links} linked to other scenes` : ''}`}
            />
            <div class="min-h-0 flex-1 overflow-auto">
              <Show when={api.diagnostics().length}>
                <InspectorSection
                  label="Problems"
                  icon="triangle-alert"
                  meta={String(api.diagnostics().length)}
                  collapsible
                >
                  <IssueList ariaLabel="Dialogue problems" items={issues()} />
                </InspectorSection>
              </Show>
              <Show when={api.referenceStatus[0]()}>
                <div class="px-3 pt-3">
                  <Alert title={api.referenceStatus[0]() ?? ''} />
                </div>
              </Show>
              <InspectorSection label="Scene" icon="pencil-line">
                <Input
                  label="Scene tag"
                  description="Referenced by /dialogue commands. Renaming updates links in this file."
                  size="sm"
                  value={api.tag()}
                  readOnly={props.readOnly}
                  onValueChange={api.setPendingTag}
                  inputProps={{
                    onBlur: () => void api.commitTag(),
                    onKeyDown: event => {
                      if (event.isComposing) return
                      if (
                        event.key === 'Enter' ||
                        ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's')
                      )
                        event.currentTarget.blur()
                      if (event.key === 'Escape') api.setPendingTag(null)
                    }
                  }}
                />
                <RichTextField
                  label="NPC name"
                  placeholder="Shown above the dialogue"
                  value={scene().npc_name}
                  readOnly={props.readOnly}
                  langKeys={api.langKeySuggestions()}
                  onChange={(value, change) => api.setSceneField('npc_name', value, change)}
                  onRich={() => api.setSceneField('npc_name', api.asRichText(scene().npc_name))}
                  onPlain={() => api.requestPlainText({ scope: 'scene', field: 'npc_name' })}
                />
                <RichTextField
                  label="Dialogue text"
                  placeholder="What the NPC says…"
                  value={scene().text}
                  multiline
                  readOnly={props.readOnly}
                  langKeys={api.langKeySuggestions()}
                  onChange={(value, change) => api.setSceneField('text', value, change)}
                  onRich={() => api.setSceneField('text', api.asRichText(scene().text))}
                  onPlain={() => api.requestPlainText({ scope: 'scene', field: 'text' })}
                />
                <Show when={scene().text && typeof scene().text !== 'string'}>
                  <RawSceneText
                    value={scene().text!}
                    sceneKey={`${props.documentKey}:${api.selectedSceneIndex[0]()}`}
                    readOnly={props.readOnly}
                    onChange={api.updateRawSceneText}
                  />
                </Show>
              </InspectorSection>
              <DialogueChoices api={api} readOnly={props.readOnly} />
              <InspectorSection
                label="Document"
                icon="file-json"
                collapsible
                defaultOpen={false}
                meta={api.formatVersion() || api.DEFAULT_DIALOGUE_FORMAT_VERSION}
              >
                <Select
                  label="Format version"
                  description="Required by Bedrock NPC dialogue packs."
                  size="sm"
                  value={api.formatVersion() || api.DEFAULT_DIALOGUE_FORMAT_VERSION}
                  options={api.formatVersionItems()}
                  disabled={props.readOnly}
                  onValueChange={value => value && void api.updateFormatVersion(value)}
                />
              </InspectorSection>
            </div>
          </>
        )}
      </Show>
    </div>
  )
}
