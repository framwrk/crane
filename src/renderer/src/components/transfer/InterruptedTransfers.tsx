import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type {
  InterruptedTransfer,
  RecoveryDecision,
  RecoveryReviewFile,
  RecoveryReviewSummary,
} from "@shared/transfer/transfer-recovery.types";
import {
  type RecoveryDialogState,
  closeRecoveryDialog,
  discardInterrupted,
  forgetInterrupted,
  recoveryDecisionsComplete,
  recoveryDialog,
  recoveryProblemText,
  resumeReviewed,
  retryInterruptedCleanup,
  reviewInterrupted,
  setRecoveryDecision,
  submitRecoverySecret,
  useTransferRecovery,
} from "@/store/transfer-recovery.store";
import { endpointLabel, recordedProgressText } from "@/lib/transfer-recovery.utils";
import { Button } from "@/components/ui/button";
import type { Favorite } from "@shared/favorite/favorite.types";
import { Input } from "@/components/ui/input";
import { ModalDialog } from "@/components/feedback/ModalDialog";
import { formatBytes } from "@/lib/format.utils";
import { recoveryBlockMessage } from "@shared/transfer/transfer-recovery.utils";
import { useAppState } from "@/store/pane.store";
import { useState } from "react";

function jobTitle(names: readonly string[]): string {
  if (names.length === 0) return "Transfer";
  return names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`;
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function Actions({ job, canReview, busy }: { job: InterruptedTransfer; canReview: boolean; busy: boolean }): React.JSX.Element {
  const pending = job.status !== "unreadable" && job.state === "cleanupPending";
  return (
    <div className="mt-2 flex justify-end gap-1.5">
      {pending ? (
        <>
          <Button
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => void forgetInterrupted(job.id)}
          >
            Forget
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => void retryInterruptedCleanup(job.id)}
          >
            Retry
          </Button>
        </>
      ) : (
        <>
          <Button
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => void discardInterrupted(job.id)}
          >
            Discard
          </Button>
          {canReview && (
            <Button
              size="xs"
              disabled={busy}
              onClick={() => reviewInterrupted(job.id)}
            >
              Review
            </Button>
          )}
        </>
      )}
    </div>
  );
}

function InterruptedRow({
  job,
  favorites,
  busy,
  note,
}: {
  job: InterruptedTransfer;
  favorites: readonly Favorite[];
  busy: boolean;
  note?: string;
}): React.JSX.Element {
  if (job.status === "unreadable") {
    return (
      <div
        data-interrupted-row=""
        className="border-hairline border-t px-3 py-2.5 first:border-t-0"
      >
        <p className="text-text text-[13px] font-medium">Unreadable transfer record</p>
        <p className="text-text-secondary mt-1 text-[12px] leading-4">
          {job.reason === "newerVersion"
            ? "A newer version of Crane saved this transfer. Discarding removes only its record; no files are touched."
            : "This record is damaged and can't be resumed. Discarding removes only its record; no files are touched."}
        </p>
        <Actions
          job={job}
          canReview={false}
          busy={busy}
        />
      </div>
    );
  }
  const pending = job.state === "cleanupPending";
  return (
    <div
      data-interrupted-row=""
      className="border-hairline border-t px-3 py-2.5 first:border-t-0"
    >
      <p className="text-text truncate text-[13px] font-medium">{jobTitle(job.names)}</p>
      <p className="text-text-secondary mt-1 truncate text-[12px] leading-4">
        From {endpointLabel(job.from, favorites)}:{" "}
        {job.names.length === 1 ? joinPath(job.sourceBase, job.names[0]) : job.sourceBase}
      </p>
      <p className="text-text-secondary truncate text-[12px] leading-4">
        To {endpointLabel(job.to, favorites)}: {job.destDir}
      </p>
      <p className="text-text-secondary mt-1 text-[12px] leading-4 tabular-nums">
        {pending ? "Cleanup pending · partial files may remain" : recordedProgressText(job)}
      </p>
      {job.status === "blocked" &&
        job.blocks.map((block) => (
          <p
            key={`${block.side}-${block.code}`}
            className="text-caution mt-1 text-[12px] leading-4"
          >
            {recoveryBlockMessage(block)} It can&apos;t resume as recorded.
          </p>
        ))}
      {note && <p className="text-caution mt-1 text-[12px] leading-4">{note}</p>}
      <Actions
        job={job}
        canReview={job.status === "reviewable" && !pending}
        busy={busy}
      />
    </div>
  );
}

/** The list itself, given everything it shows. */
export function InterruptedTransfersView({
  interrupted,
  favorites,
  busy = {},
  notes = {},
}: {
  interrupted: readonly InterruptedTransfer[];
  favorites: readonly Favorite[];
  busy?: Readonly<Record<string, true>>;
  notes?: Readonly<Record<string, string>>;
}): React.JSX.Element {
  return (
    <div
      data-interrupted-transfers=""
      className="bg-raised"
    >
      <h2 className="text-text border-hairline border-b px-3 py-2 text-[12px] font-semibold">Interrupted transfers</h2>
      <div className="max-h-[50vh] overflow-y-auto overscroll-contain">
        {interrupted.map((job) => (
          <InterruptedRow
            key={job.id}
            job={job}
            favorites={favorites}
            busy={!!busy[job.id]}
            note={notes[job.id]}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * Jobs an earlier run left unfinished. Listing them is read-only: nothing
 * connects until the user chooses Review, Discard or Retry.
 */
export function InterruptedTransfersSection({
  interrupted,
}: {
  interrupted: readonly InterruptedTransfer[];
}): React.JSX.Element {
  const { busy, notes } = useTransferRecovery();
  const { favorites } = useAppState();
  return (
    <InterruptedTransfersView
      interrupted={interrupted}
      favorites={favorites}
      busy={busy}
      notes={notes}
    />
  );
}

const REASON_TEXT: Record<string, string> = {
  destinationExists: "A file already exists at the destination.",
  destinationMissing: "The copied file is missing from the destination.",
  destinationMismatch: "The destination file differs from the source.",
  destinationNotFile: "Something other than a file is at the destination.",
  sourceMissing: "The source file is gone.",
  sourceNotFile: "The source is no longer a file.",
  sourceChanged: "The source changed since the transfer was saved.",
  sourceUnreadable: "The source couldn't be read for the check.",
  destinationUnreadable: "The destination couldn't be read for the check.",
  changedDuringCheck: "A file changed while it was being checked.",
};

const DECISION_LABELS: Record<RecoveryDecision, string> = { recopy: "Copy again", skip: "Skip" };

function ConflictRow({
  file,
  decision,
  disabled,
}: {
  file: RecoveryReviewFile;
  decision: RecoveryDecision | undefined;
  disabled: boolean;
}): React.JSX.Element {
  return (
    <li
      data-recovery-conflict=""
      className="border-hairline flex items-start gap-3 border-t py-2 first:border-t-0"
    >
      <div className="min-w-0 flex-1">
        <p className="truncate text-[12px] font-medium">{file.relPath}</p>
        <p className="text-muted-foreground text-[11px]">{file.reason ? REASON_TEXT[file.reason] : ""}</p>
      </div>
      <div
        role="radiogroup"
        aria-label={`What to do with ${file.relPath}`}
        className="flex shrink-0 gap-1"
      >
        {file.allowed.map((option) => (
          <Button
            key={option}
            role="radio"
            aria-checked={decision === option}
            variant={decision === option ? "default" : "outline"}
            size="xs"
            disabled={disabled}
            onClick={() => setRecoveryDecision(file.relPath, option)}
          >
            {DECISION_LABELS[option]}
          </Button>
        ))}
      </div>
    </li>
  );
}

/** The verified outcome of a review: what is kept, copied again, and needs a decision. */
export function RecoverySummary({
  summary,
  decisions,
  disabled,
}: {
  summary: RecoveryReviewSummary;
  decisions: Record<string, RecoveryDecision>;
  disabled: boolean;
}): React.JSX.Element {
  const { totals } = summary;
  const conflicts = summary.files.filter((file) => file.status === "decide");
  const decidedCopyBytes = conflicts.reduce(
    (sum, file) => sum + (decisions[file.relPath] === "recopy" ? (file.size ?? 0) : 0),
    0,
  );
  const bytesLeft = totals.copyBytes + decidedCopyBytes;
  return (
    <div className="flex flex-col gap-3 text-sm">
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-[12px] tabular-nums">
        <dt>Files kept (already copied and verified)</dt>
        <dd data-recovery-total="kept">
          {totals.retainFiles} · {formatBytes(totals.retainBytes)}
        </dd>
        <dt>Files copied again</dt>
        <dd data-recovery-total="copy">
          {totals.copyFiles} · {formatBytes(totals.copyBytes)}
        </dd>
        <dt>Conflicts to decide</dt>
        <dd data-recovery-total="decide">{totals.decideFiles}</dd>
        <dt>Left to copy</dt>
        <dd data-recovery-total="bytes-left">{formatBytes(bytesLeft)}</dd>
      </dl>
      {summary.staleStagingFiles > 0 && (
        <p className="text-muted-foreground text-[12px]">
          Resuming first removes {summary.staleStagingFiles} partial {summary.staleStagingFiles === 1 ? "file" : "files"} left
          by the interrupted run.
        </p>
      )}
      {conflicts.length > 0 && (
        <ul className="max-h-48 overflow-y-auto">
          {conflicts.map((file) => (
            <ConflictRow
              key={file.relPath}
              file={file}
              decision={decisions[file.relPath]}
              disabled={disabled}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function SecretForm({ dialog }: { dialog: RecoveryDialogState & { phase: { kind: "secret" } } }): React.JSX.Element {
  const [value, setValue] = useState("");
  const { problem } = dialog.phase;
  const label = problem.kind === "password" ? "Password" : "Key passphrase";
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!value) return;
        submitRecoverySecret(value);
        setValue("");
      }}
    >
      <DialogDescription>{recoveryProblemText(problem)}</DialogDescription>
      <p className="text-muted-foreground text-[12px]">Used for this connection only. Crane doesn&apos;t save it.</p>
      <label className="flex flex-col gap-1 text-[12px]">
        {label} for {problem.username}@{problem.host}
        <Input
          type="password"
          autoFocus
          autoComplete="off"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={closeRecoveryDialog}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={!value}
        >
          Continue
        </Button>
      </div>
    </form>
  );
}

function DialogBody({ dialog, job }: { dialog: RecoveryDialogState; job: InterruptedTransfer | undefined }): React.JSX.Element {
  const { phase } = dialog;
  if (phase.kind === "secret") {
    return (
      <SecretForm
        key={`${phase.problem.side}-${phase.problem.rejected}`}
        dialog={{ ...dialog, phase }}
      />
    );
  }
  if (phase.kind === "checking") {
    return (
      <div className="flex flex-col gap-3 text-sm">
        <DialogDescription>
          Connecting and checking the saved file list. Nothing is copied or changed until you resume.
        </DialogDescription>
        {job && job.status !== "unreadable" && (
          <p
            data-recovery-unverified=""
            className="text-muted-foreground text-[12px] tabular-nums"
          >
            Last recorded: {recordedProgressText(job)}
          </p>
        )}
        <div className="flex justify-end">
          <Button
            variant="outline"
            size="sm"
            autoFocus
            onClick={closeRecoveryDialog}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  }
  if (phase.kind === "failed") {
    return (
      <div className="flex flex-col gap-3 text-sm">
        <DialogDescription data-recovery-problem="">{recoveryProblemText(phase.problem)}</DialogDescription>
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            autoFocus
            onClick={closeRecoveryDialog}
          >
            Close
          </Button>
          {dialog.purpose === "review" && (
            <Button
              size="sm"
              onClick={() => reviewInterrupted(dialog.jobId)}
            >
              Try Again
            </Button>
          )}
        </div>
      </div>
    );
  }
  const { summary } = phase;
  const resuming = phase.kind === "resuming";
  const complete = recoveryDecisionsComplete(summary, dialog.decisions);
  return (
    <div className="flex flex-col gap-3">
      <DialogDescription>
        Checked against both servers. Resume copies only what is listed below; kept files aren&apos;t copied again.
      </DialogDescription>
      <RecoverySummary
        summary={summary}
        decisions={dialog.decisions}
        disabled={resuming}
      />
      <div className="flex justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          autoFocus
          disabled={resuming}
          onClick={closeRecoveryDialog}
        >
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={resuming || !complete}
          onClick={() => void resumeReviewed()}
        >
          Resume
        </Button>
      </div>
    </div>
  );
}

/** Review, one-time sign-in and cleanup prompts for interrupted transfers. */
export function RecoveryDialog(): React.JSX.Element | null {
  const { dialog, interrupted } = useTransferRecovery();
  if (!dialog) return null;
  const job = interrupted.find((entry) => entry.id === dialog.jobId);
  const title =
    dialog.purpose === "cleanup"
      ? "Remove partial files"
      : job && job.status !== "unreadable"
        ? `Resume “${jobTitle(job.names)}”`
        : "Resume transfer";
  return (
    <ModalDialog
      dialog={recoveryDialog}
      onOpenChange={(open) => !open && dialog.phase.kind !== "resuming" && closeRecoveryDialog()}
    >
      <DialogContent
        className="sm:max-w-md"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogBody
          dialog={dialog}
          job={job}
        />
      </DialogContent>
    </ModalDialog>
  );
}
