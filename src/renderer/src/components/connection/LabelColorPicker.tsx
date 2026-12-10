import { HexColorInput, HexColorPicker } from "react-colorful";
import { Pipette } from "lucide-react";
import { Popover } from "@base-ui/react/popover";
import { normalizeHexColor } from "@shared/favorite/favorite.utils";
import { useState } from "react";

interface LabelColorPickerProps {
  /** The remembered custom colour, if the favorite has one. */
  color: string | null;
  /** Colour the picker starts on when there is no custom colour yet. */
  startColor: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  onChange(hex: string): void;
  trigger: React.ReactElement;
}

/**
 * Floating custom-label colour picker. Changes apply live through `onChange`
 * and are saved with the connect dialog's Save, like every other field.
 */
export function LabelColorPicker({
  color,
  startColor,
  open,
  onOpenChange,
  onChange,
  trigger,
}: LabelColorPickerProps): React.JSX.Element {
  const value = color ?? startColor;
  const [sampling, setSampling] = useState(false);

  async function pickFromScreen(): Promise<void> {
    if (!("EyeDropper" in window)) return;
    setSampling(true);
    try {
      const { sRGBHex } = await new EyeDropper().open();
      const hex = normalizeHexColor(sRGBHex);
      if (hex) onChange(hex);
    } catch (err) {
      // Esc cancels the sampler; that is not a failure and changes nothing.
      if ((err as DOMException).name !== "AbortError") console.error("Eyedropper failed", err);
    } finally {
      setSampling(false);
    }
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={onOpenChange}
    >
      <Popover.Trigger render={trigger} />
      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="center"
          sideOffset={8}
          className="z-50"
        >
          <Popover.Popup
            aria-label="Custom label color"
            className="crane-popover text-popover-foreground border-border/70 w-[212px] rounded-[10px] border p-3 shadow-2xl outline-none"
          >
            <div className="label-color-picker flex flex-col gap-2.5">
              <HexColorPicker
                color={value}
                onChange={(hex) => {
                  const normalized = normalizeHexColor(hex);
                  if (normalized) onChange(normalized);
                }}
              />
              <div className="flex items-center gap-1.5">
                <span className="text-text-tertiary font-mono text-[11px]">#</span>
                <HexColorInput
                  color={value}
                  prefixed={false}
                  className="bg-fill text-foreground focus-visible:ring-ring/55 min-w-0 flex-1 rounded-[5px] px-2 py-1 font-mono text-[11px] uppercase outline-none focus-visible:ring-2"
                  aria-label="Hex color code"
                  onChange={(hex) => {
                    const normalized = normalizeHexColor(hex);
                    if (normalized) onChange(normalized);
                  }}
                />
                {"EyeDropper" in window && (
                  <button
                    type="button"
                    aria-label="Pick a color from the screen"
                    aria-busy={sampling}
                    onClick={() => void pickFromScreen()}
                    className="text-text-secondary hover:bg-fill-hover hover:text-foreground focus-visible:ring-ring/55 grid size-6 shrink-0 place-items-center rounded-[5px] outline-none focus-visible:ring-2"
                  >
                    <Pipette className="size-3.5" />
                  </button>
                )}
              </div>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
