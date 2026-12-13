import { useForm } from '@tanstack/react-form'
import { z } from 'zod'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Field,
  FieldDescription,
  FieldLabel,
  FieldSet,
} from '@/components/ui/fieldset'
import { useFullscreenStore } from '@/stores/fullscreen-store'

const fullscreenPlayerSchema = z.object({
  keepDisplayAwake: z.boolean(),
})

export function FullscreenPlayerForm() {
  const keepDisplayAwake = useFullscreenStore(state => state.keepDisplayAwake)
  const setKeepDisplayAwake = useFullscreenStore(state => state.setKeepDisplayAwake)

  const form = useForm({
    defaultValues: {
      keepDisplayAwake,
    },
    validators: {
      onSubmit: fullscreenPlayerSchema,
    },
    onSubmit: ({ value }) => {
      setKeepDisplayAwake(value.keepDisplayAwake)
    },
  })

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        void form.handleSubmit()
      }}
    >
      <FieldSet>
        <FieldDescription className="text-xs">
          Prevent normal inactivity from dimming or turning off the display while a track plays in the fullscreen player. This may increase battery usage.
        </FieldDescription>

        <form.Field name="keepDisplayAwake">
          {field => (
            <Field orientation="horizontal">
              <Checkbox
                id={field.name}
                name={field.name}
                checked={field.state.value}
                onBlur={field.handleBlur}
                onCheckedChange={(checked) => {
                  field.handleChange(checked === true)
                  void form.handleSubmit()
                }}
              />
              <FieldLabel htmlFor={field.name}>Keep display awake</FieldLabel>
            </Field>
          )}
        </form.Field>
      </FieldSet>
    </form>
  )
}
