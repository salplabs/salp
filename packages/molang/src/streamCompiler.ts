// The IDE serves an asset.
import { compileAsset } from '@salplabs/asset-source/wasm'

const module = await compileAsset(new URL('./generated/compiler.wasm', import.meta.url))
export const previewCompilerModule = () => module
