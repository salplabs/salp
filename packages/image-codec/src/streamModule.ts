// The IDE serves an asset.
import { compileAsset } from '@salpland/asset-source/wasm'

const module = await compileAsset(new URL('./generated/codec.wasm', import.meta.url))
export const codecModule = () => module
