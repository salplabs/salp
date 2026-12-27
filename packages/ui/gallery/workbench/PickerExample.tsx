import {
  Card,
  ChoiceCards,
  Checkbox,
  ColorPicker,
  Combobox,
  Divider,
  Select,
  Slider,
  Switch,
  TagsInput
} from '@salpland/ui'
import { useWorkbenchModel } from './model'

export function PickerExample() {
  const {
    options,
    choice,
    setChoice,
    query,
    setQuery,
    tags,
    setTags,
    tagQuery,
    setTagQuery,
    color,
    setColor,
    scale,
    setScale,
    checked,
    setChecked,
    autosave,
    setAutosave,
    notify
  } = useWorkbenchModel()
  return (
    <>
      <Card title="Pickers & preferences" description="Searchable choices and small adjustments.">
        <div class="salp-gallery-stack flex min-w-0 flex-col gap-[1.125rem]">
          <div class="salp-gallery-columns grid grid-cols-2 gap-5 max-md:grid-cols-1">
            <Select
              label="Resource kind"
              options={options}
              value={choice()}
              onValueChange={setChoice}
              clearable
            />
            <Combobox
              label="Search resources"
              options={options}
              value={choice()}
              onValueChange={setChoice}
              query={query()}
              onQueryChange={setQuery}
              clearable
              placeholder="Find a resource…"
              onCreate={value => notify(`Create ${value}`)}
            />
          </div>
          <TagsInput
            label="Tags"
            value={tags()}
            onValueChange={setTags}
            query={tagQuery()}
            onQueryChange={setTagQuery}
          />
          <div class="salp-gallery-columns grid grid-cols-2 gap-5 max-md:grid-cols-1">
            <ColorPicker label="Accent color" value={color()} onValueChange={setColor} />
            <Slider
              label="Preview scale"
              value={scale()}
              onValueChange={setScale}
              min={0}
              max={100}
              formatValue={value => `${value}%`}
            />
          </div>
          <ChoiceCards
            ariaLabel="Preview layout"
            value={choice()}
            onValueChange={setChoice}
            options={options.map(option => ({ ...option, icon: 'box' }))}
          />
          <Divider decorative spacing="none" />
          <Checkbox
            label="Show hidden resources"
            description="Include generated files in the explorer."
            checked={checked()}
            onCheckedChange={setChecked}
          />
          <Switch
            label="Auto-save"
            description="Save changes as you work."
            checked={autosave()}
            onCheckedChange={setAutosave}
          />
        </div>
      </Card>
    </>
  )
}
