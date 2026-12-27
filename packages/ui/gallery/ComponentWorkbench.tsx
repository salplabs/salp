import { useGalleryScrollRestoration } from './workbench/useGalleryScrollRestoration'
import { CollapsibleExample } from './workbench/CollapsibleExample'
import { AgentExample } from './workbench/AgentExample'
import { MorphExample } from './workbench/MorphExample'
import { MorphToolbarExample } from './workbench/MorphToolbarExample'
import { ImageComparisonExample } from './workbench/ImageComparisonExample'
import { ToastExample } from './workbench/ToastExample'
import { StudioExample } from './workbench/StudioExample'
import { GraphExample } from './workbench/GraphExample'
import { ColorExample } from './workbench/ColorExample'
import { LoadingExample } from './workbench/LoadingExample'
import { EditorPanelExample } from './workbench/EditorPanelExample'
import { WindowExample } from './workbench/WindowExample'
import { ShortcutExample } from './workbench/ShortcutExample'
import { Card, UiProvider } from '@salpland/ui'
import { WorkbenchModelProvider } from './workbench/model'
import { WorkbenchHeader } from './workbench/WorkbenchHeader'
import { ActionListExample } from './workbench/ActionListExample'
import { EmptyExample } from './workbench/EmptyExample'
import { ListExample } from './workbench/ListExample'
import { PanelListExample } from './workbench/PanelListExample'
import { LogExample } from './workbench/LogExample'
import { TerminalExample } from './workbench/TerminalExample'
import { ActionExamples } from './workbench/ActionExamples'
import { IconExample } from './workbench/IconExample'
import { FieldExample } from './workbench/FieldExample'
import { PickerExample } from './workbench/PickerExample'
import { OverlayExample } from './workbench/OverlayExample'
import { LayoutExample } from './workbench/LayoutExample'
import { ConversationExample } from './workbench/ConversationExample'
import { ResourceDialog } from './workbench/ResourceDialog'
import { WorkbenchTreeExample } from './workbench/TreeExample'
import { CommandExample } from './workbench/CommandExample'
import { ValueEditorsExample } from './workbench/ValueEditorsExample'
import { CollectionsExample } from './workbench/CollectionsExample'
import { StudioToolsExample } from './workbench/StudioToolsExample'
import { GalleryNav, GallerySection } from './workbench/GallerySections'
import { CardGridExample } from './workbench/CardGridExample'
import { ValueRowExample } from './workbench/ValueRowExample'
import { ResultPanelExample } from './workbench/ResultPanelExample'

export function ComponentWorkbench() {
  useGalleryScrollRestoration()
  return (
    <UiProvider>
      <WorkbenchModelProvider>
        <div class="salp-ui salp-component-workbench min-h-dvh bg-[var(--salp-surface-muted)] font-sans text-sm leading-normal text-[var(--salp-text)] antialiased">
          <WorkbenchHeader />
          <div class="mx-auto grid max-w-[88rem] grid-cols-[11.5rem_minmax(0,1fr)] gap-8 px-6 pb-16 max-lg:grid-cols-1 max-lg:gap-4">
            <GalleryNav />
            <main class="flex min-w-0 flex-col gap-12">
              <GallerySection id="actions">
                <ActionExamples />
                <CommandExample />
                <ActionListExample />
              </GallerySection>
              <GallerySection id="inputs">
                <FieldExample />
                <PickerExample />
                <ValueEditorsExample />
                <ValueRowExample />
                <ColorExample />
                <ShortcutExample />
              </GallerySection>
              <GallerySection id="feedback">
                <EmptyExample />
                <ToastExample />
                <LoadingExample />
                <ResultPanelExample />
              </GallerySection>
              <GallerySection id="data">
                <ListExample />
                <PanelListExample />
                <Card
                  class="col-span-full"
                  title="Trees & file navigation"
                  description="One keyboard focus owner, quiet hover, and warm selection."
                >
                  <WorkbenchTreeExample />
                </Card>
                <CollectionsExample />
                <CardGridExample />
                <IconExample />
                <LogExample />
                <TerminalExample />
              </GallerySection>
              <GallerySection id="overlays">
                <OverlayExample />
                <MorphExample />
                <MorphToolbarExample />
              </GallerySection>
              <GallerySection id="layout">
                <LayoutExample />
                <CollapsibleExample />
                <WindowExample />
                <EditorPanelExample />
                <ImageComparisonExample />
              </GallerySection>
              <GallerySection id="studio">
                <StudioExample />
                <StudioToolsExample />
                <GraphExample />
              </GallerySection>
              <GallerySection id="agent">
                <AgentExample />
                <ConversationExample />
              </GallerySection>
            </main>
          </div>
          <ResourceDialog />
        </div>
      </WorkbenchModelProvider>
    </UiProvider>
  )
}
