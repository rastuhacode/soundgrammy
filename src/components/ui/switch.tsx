import { Switch as SwitchPrimitive } from '@base-ui/react/switch'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export interface SwitchProps extends SwitchPrimitive.Root.Props {
  /** Shown on the round handle, one per state. */
  icons?: { on: ReactNode, off: ReactNode }
  classes?: { thumb?: string }
}

export function Switch({ className, classes, icons, ...props }: SwitchProps) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        'relative inline-flex shrink-0 items-center rounded-full bg-input transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 data-checked:bg-primary',
        icons ? 'h-7 w-12' : 'h-5 w-9',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          'group/thumb pointer-events-none grid translate-x-0.5 place-items-center rounded-full bg-background shadow-sm transition-transform',
          icons ? 'size-6 data-checked:translate-x-5.5' : 'size-4 data-checked:translate-x-4.5',
          classes?.thumb,
        )}
      >
        {icons && (
          <>
            <span aria-hidden className="col-start-1 row-start-1 transition duration-200 group-data-checked/thumb:scale-50 group-data-checked/thumb:opacity-0 [&>svg]:size-3.5">{icons.off}</span>
            <span aria-hidden className="col-start-1 row-start-1 scale-50 opacity-0 transition duration-200 group-data-checked/thumb:scale-100 group-data-checked/thumb:opacity-100 [&>svg]:size-3.5">{icons.on}</span>
          </>
        )}
      </SwitchPrimitive.Thumb>
    </SwitchPrimitive.Root>
  )
}
