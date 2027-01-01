// Self-contained reports, tests and other hosts have no asset server.
import { compileEmbedded } from '@salplabs/asset-source/wasm'
import { codecBytes } from './generated/codec'

export const codecModule = () => compileEmbedded(codecBytes)
