import { Switch as SwitchPrimitive } from "@base-ui/react/switch"

import { cn } from "@renderer/lib/utils"

function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "peer inline-flex h-4 w-[26px] shrink-0 items-center rounded-full bg-fill-selected-inactive p-[2px] transition-colors duration-[150ms] ease-out outline-none focus-visible:ring-[3px] focus-visible:ring-ring/55 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-checked:bg-primary",
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="size-3 rounded-full bg-white shadow-[0_1px_2px_rgb(0_0_0/0.3)] transition-transform duration-[150ms] ease-out data-checked:translate-x-[10px]"
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
