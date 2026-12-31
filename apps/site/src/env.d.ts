/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

declare module 'virtual:site-icons' {
  import type { IconCollection } from '@salplabs/ui'
  const collections: IconCollection[]
  export default collections
}
