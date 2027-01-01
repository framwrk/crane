import { AlertTriangle, Star } from "lucide-react";
import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { bookmarkConnectionName, bookmarkProblem, endpointText } from "@/lib/bookmark.utils";
import { bookmarkDialog, setBookmarkDialog, useAppState } from "@/store/pane.store";
import { saveBookmarkEdit, saveNewBookmark } from "@/store/bookmark.store";
import { useId, useRef, useState } from "react";
import { BOOKMARK_LABEL_MAX } from "@shared/bookmark/bookmark.utils";
import { Button } from "@/components/ui/button";
import type { Favorite } from "@shared/favorite/favorite.types";
import { Input } from "@/components/ui/input";
import { ModalDialog } from "@/components/feedback/ModalDialog";
import { cn } from "@/lib/utils";
import { connectionIdentityFromFavorite } from "@shared/favorite/favorite.utils";
import { paneHostLabel } from "@/lib/pane-host.utils";
import { platform } from "@shared/platform/platform.utils";

const ROW = "grid grid-cols-[4.75rem_minmax(0,1fr)] items-baseline gap-x-3";
const ROW_LABEL = "text-muted-foreground text-right text-[11px] leading-[14px] font-medium";

function close(): void {
  setBookmarkDialog(null);
}

/** Folder path, wrapped in full so long paths are never hidden behind an ellipsis. */
function PathValue({ path }: { path: string }): React.JSX.Element {
  return (
    <p
      data-testid="bookmark-dialog-path"
      className="max-h-[4.2rem] overflow-y-auto font-mono text-[12px] leading-[16px] [overflow-wrap:anywhere] select-text"
    >
      {path}
    </p>
  );
}

function ConnectionValue({ name, detail }: { name: string; detail?: string }): React.JSX.Element {
  return (
    <p className="min-w-0 text-[13px] leading-[18px] [overflow-wrap:anywhere]">
      {name}
      {detail && <span className="text-muted-foreground block font-mono text-[12px] leading-[16px]">{detail}</span>}
    </p>
  );
}

function FavoriteSelect({
  id,
  favorites,
  value,
  onChange,
}: {
  id: string;
  favorites: readonly Favorite[];
  value: string | null;
  onChange: (id: string) => void;
}): React.JSX.Element {
  const items = Object.fromEntries(favorites.map((f) => [f.id, f.name]));
  return (
    <Select
      items={items}
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next);
      }}
    >
      <SelectTrigger
        id={id}
        size="sm"
        aria-label="Favorite"
        className="h-7 w-full text-[13px] data-[size=sm]:h-7"
      >
        <SelectValue placeholder="Choose a favorite" />
      </SelectTrigger>
      <SelectContent
        align="start"
        alignItemWithTrigger={false}
        className="w-auto p-1"
      >
        {favorites.map((f) => (
          <SelectItem
            key={f.id}
            value={f.id}
            className="py-1 text-xs"
          >
            {f.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Body of the open dialog; remounted per request so its fields re-seed. */
function BookmarkForm(): React.JSX.Element | null {
  const app = useAppState();
  const request = app.bookmarkDialog;
  const labelId = useId();
  const favoriteFieldId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const editing = request?.mode === "edit" ? app.bookmarks.find((b) => b.id === request.bookmarkId) : undefined;
  const [favoriteId, setFavoriteId] = useState<string | null>(() =>
    editing?.favoriteId && app.favorites.some((f) => f.id === editing.favoriteId) ? editing.favoriteId : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [nameMissing, setNameMissing] = useState(false);
  const [saving, setSaving] = useState(false);

  if (!request || (request.mode === "edit" && !editing)) return null;

  const create = request.mode === "create" ? request : null;
  const remote = create ? create.location === "remote" : editing?.location === "remote";
  const createFavorite = create?.favoriteId ? app.favorites.find((f) => f.id === create.favoriteId) : undefined;
  const createBackend = create ? app.panes[create.paneId].backend : null;
  const unsaved = create !== null && remote && !create.favoriteId;
  const problem = editing ? bookmarkProblem(editing) : null;
  const path = create?.path ?? editing?.path ?? "";

  let connectionName = platform.computerLabel;
  let connectionDetail: string | undefined;
  if (createFavorite) {
    connectionName = createFavorite.name;
    connectionDetail = endpointText(connectionIdentityFromFavorite(createFavorite));
  } else if (createBackend?.kind === "sftp") {
    connectionName = paneHostLabel(createBackend.host, {
      bucket: createBackend.s3?.bucket,
      share: createBackend.smbShare,
    });
    connectionDetail = endpointText(createBackend.identity);
  } else if (editing) {
    connectionName = bookmarkConnectionName(editing, app.favorites);
    if (editing.endpoint) connectionDetail = endpointText(editing.endpoint);
  }

  async function submit(): Promise<void> {
    if (saving) return;
    const label = inputRef.current?.value.trim() ?? "";
    setNameMissing(!label);
    if (!label) {
      setError("Enter a name for the bookmark.");
      inputRef.current?.focus();
      return;
    }
    if (editing && remote && favoriteId === null) {
      setError("Choose the favorite this bookmark connects through.");
      return;
    }
    setError(null);
    setSaving(true);
    const failure = create
      ? await saveNewBookmark(create, label)
      : editing
        ? await saveBookmarkEdit(editing, label, remote ? (favoriteId ?? undefined) : undefined)
        : null;
    setSaving(false);
    if (failure) {
      setError(failure);
      return;
    }
    close();
  }

  return (
    <>
      <DialogHeader className="gap-0.5 pr-8">
        <DialogTitle className="text-[15px] leading-5 font-semibold tracking-[-0.01em]">
          {create ? "Bookmark This Folder" : problem ? "Reassign Bookmark" : "Edit Bookmark"}
        </DialogTitle>
        <DialogDescription className="text-text-secondary text-[12px] leading-4">
          {create ? "Bookmarks appear in the sidebar." : "Removing or editing a bookmark never changes files."}
        </DialogDescription>
      </DialogHeader>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className={ROW}>
          <label
            htmlFor={labelId}
            className={cn(ROW_LABEL, "self-center")}
          >
            Name
          </label>
          <Input
            id={labelId}
            ref={inputRef}
            autoFocus
            defaultValue={create?.defaultLabel ?? editing?.label ?? ""}
            maxLength={BOOKMARK_LABEL_MAX}
            spellCheck={false}
            onFocus={(e) => e.currentTarget.select()}
            aria-invalid={nameMissing || undefined}
            className="h-7 text-[13px]"
          />
        </div>
        <div className={ROW}>
          <span className={ROW_LABEL}>Folder</span>
          <PathValue path={path} />
        </div>
        <div className={ROW}>
          <span className={ROW_LABEL}>{remote ? "Server" : "Location"}</span>
          <ConnectionValue
            name={connectionName}
            detail={connectionDetail}
          />
        </div>
        {editing && remote && (
          <div className={cn(ROW, "items-center")}>
            <label
              htmlFor={favoriteFieldId}
              className={ROW_LABEL}
            >
              Favorite
            </label>
            {app.favorites.length > 0 ? (
              <FavoriteSelect
                id={favoriteFieldId}
                favorites={app.favorites}
                value={favoriteId}
                onChange={(next) => {
                  setFavoriteId(next);
                  setError(null);
                }}
              />
            ) : (
              <p className="text-muted-foreground text-[12px]">No favorites to reassign to. Remove the bookmark instead.</p>
            )}
          </div>
        )}
        {problem && (
          <p className="bg-caution/10 text-foreground flex items-start gap-2 rounded-[8px] px-2.5 py-2 text-[12px] leading-4 shadow-[inset_0_0_0_0.5px_var(--hairline)]">
            <AlertTriangle
              aria-hidden="true"
              className="text-caution-text mt-px size-3.5 shrink-0"
            />
            <span>{problem} Saving connects it through the favorite chosen above.</span>
          </p>
        )}
        {unsaved && (
          <p className="text-muted-foreground flex items-start gap-2 text-[12px] leading-4">
            <Star
              aria-hidden="true"
              className="mt-px size-3.5 shrink-0"
            />
            <span>Bookmarks open saved connections, so this connection is added to Favorites first. Cancel saves nothing.</span>
          </p>
        )}
        {error && (
          <p
            role="alert"
            className="text-destructive text-[12px] leading-4"
          >
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={close}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={saving || (editing !== undefined && remote && app.favorites.length === 0)}
          >
            {create ? (unsaved ? "Add to Favorites and Bookmark" : "Add Bookmark") : "Save"}
          </Button>
        </div>
      </form>
    </>
  );
}

/** Create, rename and reassign folder bookmarks. */
export function BookmarkDialog(): React.JSX.Element {
  const app = useAppState();
  const request = app.bookmarkDialog;
  const key = request ? (request.mode === "edit" ? request.bookmarkId : `${request.paneId}:${request.path}`) : "closed";

  return (
    <ModalDialog
      dialog={bookmarkDialog}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="gap-4 sm:max-w-[440px]">
        <BookmarkForm key={key} />
      </DialogContent>
    </ModalDialog>
  );
}
