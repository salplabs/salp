import { Button, Checkbox, Combobox, Dialog, Input } from '@salplabs/ui'
import { useWorkbenchModel } from './model'

export function ResourceDialog() {
  const {
    dialog,
    setDialog,
    notify,
    name,
    setName,
    options,
    choice,
    setChoice,
    query,
    setQuery,
    checked,
    setChecked
  } = useWorkbenchModel()
  return (
    <Dialog
      open={dialog()}
      onOpenChange={setDialog}
      title="Create a resource"
      description="A small starting point for your next idea."
      footer={
        <>
          <Button variant="outline" onClick={() => setDialog(false)}>
            Cancel
          </Button>
          <Button
            tone="primary"
            icon="plus"
            onClick={() => {
              setDialog(false)
              notify('Resource created')
            }}
          >
            Create resource
          </Button>
        </>
      }
    >
      <div class="salp-gallery-stack flex min-w-0 flex-col gap-[1.125rem]">
        <Input label="Name" value={name()} onValueChange={setName} placeholder="My new resource" />
        <Combobox
          label="Resource type"
          options={options}
          value={choice()}
          onValueChange={setChoice}
          query={query()}
          onQueryChange={setQuery}
          clearable
        />
        <Checkbox label="Open in editor" checked={checked()} onCheckedChange={setChecked} />
      </div>
    </Dialog>
  )
}
