const controlErrors = [
  'STRICT_READ_UNTRACKED',
  'NO_OWNER_EFFECT',
  'REACTIVE_WRITE_IN_OWNED_SCOPE',
  'PRIMITIVE_IN_EFFECT_CALLBACK'
]

export const isControlError = (event: { code: string }) => controlErrors.includes(event.code)

export const isOwnershipError = (event: { code: string }) =>
  /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
