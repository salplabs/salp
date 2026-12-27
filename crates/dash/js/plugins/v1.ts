// Components and commands written for bridge. v1, which register a class.

/** `definition` as a function that takes what `defineComponent` does. */
export function v1Component(definition: any, kind: string) {
  return ({ name, template }: any) => {
    const component = new definition()
    name(definition.component_name)
    template((args: any, { create }: any) =>
      create(component.onApply(args, 'components')[`minecraft:${kind}`])
    )
  }
}

/** `definition` as a function that takes what `defineCommand` does. */
export function v1Command(definition: any) {
  return ({ name, template }: any) => {
    name(definition.command_name)
    template((args: any) => new definition().onApply(args))
  }
}
