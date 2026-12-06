import * as React from "react"
import { Input as InputPrimitive } from "@base-ui/react/input"

import { cn } from "@renderer/lib/utils"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        "h-7 w-full min-w-0 rounded-[8px] border-[0.5px] border-input bg-fill px-[9px] py-1 text-[13px] transition-[color,box-shadow,border-color] duration-[120ms] outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-[13px] file:font-medium file:text-foreground placeholder:text-text-tertiary focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/55 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-[3px] aria-invalid:ring-destructive/25 dark:aria-invalid:border-destructive/60 dark:aria-invalid:ring-destructive/40 dark:aria-invalid:focus-visible:ring-ring/55",
        className
      )}
      {...props}
    />
  )
}

export { Input }
