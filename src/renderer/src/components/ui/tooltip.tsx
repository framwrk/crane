"use client"

import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip"

import { cn } from "@renderer/lib/utils"

function TooltipProvider({
  delay = 0,
  ...props
}: TooltipPrimitive.Provider.Props) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delay={delay}
      {...props}
    />
  )
}

function Tooltip({ ...props }: TooltipPrimitive.Root.Props) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

function TooltipTrigger({ ...props }: TooltipPrimitive.Trigger.Props) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

function TooltipContent({
  className,
  side = "top",
  sideOffset = 4,
  align = "center",
  alignOffset = 0,
  children,
  ...props
}: TooltipPrimitive.Popup.Props &
  Pick<
    TooltipPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset"
  >) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className="isolate z-50"
      >
        <TooltipPrimitive.Popup
          data-slot="tooltip-content"
          className={cn(
            "crane-popover z-50 inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-2 rounded-[6px] px-2 py-1 text-[12px] leading-4 text-popover-foreground duration-[120ms] ease-entrance has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-1 data-[side=bottom]:data-closed:slide-out-to-top-1 data-[side=inline-end]:slide-in-from-left-1 data-[side=inline-end]:data-closed:slide-out-to-left-1 data-[side=inline-start]:slide-in-from-right-1 data-[side=inline-start]:data-closed:slide-out-to-right-1 data-[side=left]:slide-in-from-right-1 data-[side=left]:data-closed:slide-out-to-right-1 data-[side=right]:slide-in-from-left-1 data-[side=right]:data-closed:slide-out-to-left-1 data-[side=top]:slide-in-from-bottom-1 data-[side=top]:data-closed:slide-out-to-bottom-1 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-[5px] **:data-[slot=kbd]:font-file **:data-[slot=kbd]:text-[11px] **:data-[slot=kbd]:text-text-secondary data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:duration-[100ms] data-closed:fade-out-0 data-closed:zoom-out-95",
            className
          )}
          {...props}
        >
          {children}
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  )
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
