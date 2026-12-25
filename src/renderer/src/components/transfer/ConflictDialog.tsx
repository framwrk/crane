import type { ConflictAction, ConflictPrompt } from "@shared/transfer/transfer.types";
import { DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { answerConflict, conflictDialog, useTransfers } from "@/store/transfer.store";
import { formatBytes, formatModified } from "@/lib/format.utils";
import { Button } from "@/components/ui/button";
import { FileWarning } from "lucide-react";
import { ModalDialog } from "@/components/feedback/ModalDialog";
import { conflictPromptKey } from "@/lib/transfer-summary.utils";
import { useState } from "react";

function Facts({ title, size, mtimeMs }: { title: string; size: number; mtimeMs: number }): React.JSX.Element {
  return (
    <div className="bg-muted rounded-md p-2">
      <div className="text-muted-foreground text-[11px] font-medium">{title}</div>
      <div className="text-xs">
        {formatBytes(size)} · {formatModified(mtimeMs)}
      </div>
    </div>
  );
}

export function ConflictDialogBody({
  prompt,
  onAnswer,
}: {
  prompt: ConflictPrompt;
  onAnswer: (action: ConflictAction, applyToAll: boolean) => void;
}): React.JSX.Element {
  const [applyToAll, setApplyToAll] = useState(false);

  const answer = (action: ConflictAction): void => {
    onAnswer(action, applyToAll);
    setApplyToAll(false);
  };

  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-muted-foreground text-xs">{prompt.relPath}</p>
      <div className="grid grid-cols-2 gap-2">
        <Facts
          title="Copying"
          size={prompt.source.size}
          mtimeMs={prompt.source.mtimeMs}
        />
        <Facts
          title="Existing"
          size={prompt.dest.size}
          mtimeMs={prompt.dest.mtimeMs}
        />
      </div>
      {prompt.remaining > 1 && (
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={applyToAll}
            onChange={(e) => setApplyToAll(e.target.checked)}
          />
          Apply to all {prompt.remaining} remaining conflicts
        </label>
      )}
      <div className="flex justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => answer("skip")}
        >
          Skip
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => answer("keepBoth")}
        >
          Keep Both
        </Button>
        <Button
          size="sm"
          onClick={() => answer("replace")}
        >
          Replace
        </Button>
      </div>
    </div>
  );
}

/** Replace / Skip / Keep Both with apply-to-all (§2.1 Conflicts). */
export function ConflictDialog(): React.JSX.Element | null {
  const { prompts } = useTransfers();
  const prompt = prompts[0];
  if (!prompt) return null;

  return (
    <ModalDialog
      dialog={conflictDialog}
      onOpenChange={(open) => !open && answerConflict("skip", false)}
    >
      <DialogContent
        className="sm:max-w-md"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileWarning className="text-caution size-5" />
            An item named “{prompt.relPath.split("/").pop()}” already exists
          </DialogTitle>
        </DialogHeader>
        <ConflictDialogBody
          key={conflictPromptKey(prompt)}
          prompt={prompt}
          onAnswer={answerConflict}
        />
      </DialogContent>
    </ModalDialog>
  );
}
