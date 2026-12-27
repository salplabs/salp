/**
 * Puts a floating element of the app's own into ui-sdk's dismissal stack, so Escape reaches the
 * topmost layer first, like a menu opened inside it.
 */
export { bindLayer, type LayerDismissReason } from '@ui-sdk/core'
