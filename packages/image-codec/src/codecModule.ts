// Self-contained reports, tests and other hosts have no asset server.
import { compileEmbedded } from '@salpland/asset-source/wasm'
import { codecBytes } from './generated/codec'

export const codecModule = () => compileEmbedded(codecBytes)
