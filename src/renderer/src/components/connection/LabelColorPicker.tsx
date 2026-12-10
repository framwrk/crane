import { HexColorInput, HexColorPicker } from "react-colorful";
import { useEffect, useRef, useState } from "react";
import { Pipette } from "lucide-react";
import { Popover } from "@base-ui/react/popover";
import { normalizeHexColor } from "@shared/favorite/favorite.utils";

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
  // Raw hex text while the user types. The field echoes the normalized colour,
  // so passing that straight back would rewrite a partial code (ff8 -> ffff88).
  const [draft, setDraft] = useState<string | null>(null);
  const typedValue = useRef<string | null>(null);

  // A colour that did not come from the field (area, hue, eyedropper) replaces
  // the draft, so the field always shows what the picker is on.
  useEffect(() => {
    if (value === typedValue.current) return;
    setDraft(null);
  }, [value]);

  async function pickFromScreen(): Promise<void> {
    // aria-disabled keeps focus on the button; this guard stops a second open.
    if (sampling || !("EyeDropper" in window)) return;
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

  function handleOpenChange(next: boolean): void {
    if (!next) {
      setDraft(null);
      typedValue.current = null;
    }
    onOpenChange(next);
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={handleOpenChange}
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
            className="crane-popover text-popover-foreground ease-entrance data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-[side=top]:slide-in-from-bottom-2 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 w-[212px] origin-(--transform-origin) rounded-[14px] p-3 duration-[180ms] outline-none data-closed:duration-[145ms]"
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
                  color={draft ?? value}
                  prefixed={false}
                  className="text-foreground focus-visible:ring-ring/55 h-6 min-w-0 flex-1 rounded-[6px] bg-[var(--fill)] px-2 font-mono text-[11px] uppercase shadow-[inset_0_0_0_0.5px_var(--hairline-strong)] outline-none focus-visible:ring-2"
                  aria-label="Hex color code"
                  onChange={(hex) => {
                    setDraft(hex);
                    const normalized = normalizeHexColor(hex);
                    if (!normalized) return;
                    typedValue.current = normalized;
                    onChange(normalized);
                  }}
                  onBlur={() => setDraft(null)}
                />
                {"EyeDropper" in window && (
                  <button
                    type="button"
                    aria-label="Pick a color from the screen"
                    aria-busy={sampling}
                    aria-disabled={sampling}
                    onClick={() => void pickFromScreen()}
                    className="text-text-secondary hover:bg-fill-hover hover:text-foreground focus-visible:ring-ring/55 grid size-6 shrink-0 place-items-center rounded-[5px] outline-none focus-visible:ring-2 aria-disabled:opacity-50"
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
