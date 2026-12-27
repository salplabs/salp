import { createFeatureViewResolver } from '@salpland/ide-runtime/browser/shell'

const animation = {
  category: 'Animations',
  group: 'animation',
  label: 'Animation',
  folderLabel: 'Animations',
  showFileName: false
}

export const testFeatureView = createFeatureViewResolver({
  fileTypes: {
    entity: {
      category: 'Entities',
      group: 'entity',
      label: 'Behavior',
      folderLabel: 'Behaviors',
      showFileName: false
    },
    clientEntity: {
      category: 'Client Entities',
      group: 'clientEntity',
      label: 'Client',
      folderLabel: 'Client Definitions',
      showFileName: false
    },
    texture: {
      category: 'Textures',
      group: 'texture',
      label: 'Texture',
      folderLabel: 'Textures',
      showFileName: false
    },
    animation,
    clientAnimation: { ...animation, category: 'Client Animations' }
  }
})
