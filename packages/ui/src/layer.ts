/**
 * Puts a floating element of the app's own into ui-sdk's dismissal stack, so Escape reaches the
 * topmost layer first, like a menu opened inside it.
 */
export { bindLayer, type LayerDismissReason } from '@ui-sdk/core'
/**
 * Keeps an element usable over every layer, like the toasts: it moves above each one that opens, and
 * a press on it isn't outside of any.
 */
export { bindPersistentLayer } from '@ui-sdk/core'
