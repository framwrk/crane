# Directory comparison

**Compare Folders…** compares the folders open in the two panes and copies the differences you
pick in one direction. It is a reviewed, one-way copy. It never deletes anything, and it does not
run on a schedule or watch the folders for changes. Comparing reads both trees and changes
neither of them. Nothing is written until you confirm a copy.

## Where it works

The pane **More** menu and the pane background's context menu both offer **Compare Folders…**.
The pane you open it from starts as the source. The item is disabled, with its reason shown under
it, when:

- only one pane is open, or a pane has no folder listed yet;
- both panes show the same folder, or one folder is inside the other on the same disk or server
  (compared ignoring case and Unicode form, so an alias that may be the same folder is refused);
- either pane is an S3, SMB, or WebDAV connection.

Local folders, SFTP, SCP, FTP, and FTPS (explicit and implicit) can be compared in any
combination: local to remote, remote to local, and remote to remote. S3 has no real folders. SMB
and WebDAV timestamps, folder semantics, and name matching have not been checked against the rules
below, so those connections are blocked rather than compared loosely.

Two remote panes on the same host count as the same server for the overlap check, even through
different sessions or protocols.

## Scanning

The dialog shows both full paths, which pane and connection each comes from, and the direction
(**Left to Right** or **Right to Left**). Changing the direction starts a new scan.

The scan walks both trees in the background and shows a running count of entries examined. It
shows no percentage, because the total is unknown until it finishes. **Cancel** stops it, and
**Copy Selected…** stays disabled until the scan completes. A canceled, failed, or disconnected
scan can never be copied from.

Each remote session gets **one request in flight at a time** from a comparison: one listing, stat,
or MDTM read. A scan opens no extra SFTP channels, SCP exec channels, or FTP connections, so
browsing and transfers on the same connection keep working while it runs. Local folders are read
with up to eight requests at once.

The scan includes hidden files whatever the browsing setting, and the dialog says so. It skips
Crane's own `.crane-part` staging files and shows how many it excluded. It does not follow
symbolic links, and it lists folders that exist only in the destination without opening them.

## What the rows mean

| Status                                 | Meaning                                                                                              | Default         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------- |
| Only in source / Folder only in source | Missing from the destination.                                                                        | Selected        |
| Changed                                | Both sides have a file, and the size or modification time differs.                                   | Not selected    |
| Same size and time                     | Same size and same modification time, at the precision both sides report.                            | Nothing to copy |
| Folder in both                         | A folder on both sides; its contents get their own rows.                                             | Nothing to copy |
| Only in destination                    | Kept as it is. Comparison never deletes.                                                             | Nothing to copy |
| File vs. folder, Symbolic link         | Cannot be copied safely, so it is blocked.                                                           | Blocked         |
| Permission denied, Could not read, …   | The scan could not establish what is there. An unreadable folder is never shown as missing or equal. | Blocked         |

"Same size and time" is not a checksum match. Comparison is metadata only. Files with the same
size but different times count as changed, and there is no tolerance that hides a difference. A
file with no modification time is shown as unknown and blocked.

Selecting a file also selects the source-only folders it would be copied into. Deselecting a
folder deselects the source-only rows under it. Selecting a source-only folder copies that folder
and the rows selected under it, empty folders included, and nothing else. Filters (**Only in
Source**, **Changed**, **Blocked**, **Only in Destination**, **Same**) and sorting hide or reorder
rows without changing the selection, and the selection count says how many selected rows are
hidden.

### Time precision

Times are compared at the coarser side's precision. Local, SFTP, and SCP report times to the
second. FTP `LIST` output often shows only the minute. When an FTP file's size matches the other
side, Crane reads its exact time with `MDTM`. If the precision stays coarser than a second, the
dialog says so, because a change inside that window can look the same.

## Copying

**Copy Selected…** shows a summary before anything is written: files created, files replaced,
folders created, and total bytes. Confirming sends the copy to the Transfers panel as one job,
with the usual pause, resume, cancel, and retry controls, staging, and speed limit.

The renderer sends only the comparison ID, the direction, and the selected row IDs. The main
process builds the exact list of files and folders from its own scan and checks both roots again.
The copy never re-lists the folders, so files that appear after the scan are not copied, and
nothing outside the selection is touched.

Each comparison ID can be used once. A second **Copy Selected…** for the same scan, even after a
refused one, needs a new comparison. Changing a pane's folder, connection, or session also drops
the scan.

### When something changed after the scan

Before each file starts, and again right before the staged copy replaces the destination, Crane
checks both sides against what the scan recorded. If the source changed, or the destination
appeared, changed, or disappeared, that file stops with:

> The source (or destination) of _path_ has changed since the comparison. Compare the folders
> again to decide.

The destination file is left as it is, and the stopped file is not retried. The rest of the job
continues.

### Partial copies

A job that ends with errors, or is canceled, lists every path it did not copy, says the folders
still differ, and offers **Compare Again**. That reopens the review for the same folders with a
fresh scan, so you can fix the cause and copy what is left. Copies that already finished stay in
place. Comparison does not provide a multi-file transaction.

## Known limitations

- **FTP servers without `MFMT` keep the upload time.** Crane sets a copied file's modification
  time where the server allows it. An FTP or FTPS server without `MFMT` (the test fixture's
  Pure-FTPd, for example) stamps the time of the upload instead. Files copied onto such a server
  show as **Changed** the next time you compare, even though their bytes match. Copies from FTP
  to other destinations are not affected.
- Comparison is one-way and metadata-based. There is no mirror deletion, two-way sync, rename
  detection, content diff, saved sync profile, or custom ignore rules.
- An approved copy is not saved across app restarts.

## Code

- `src/main/services/directory-comparison.ts`: the read-only scan, classification, and `execute`.
- `src/shared/comparison/`: types, root and name checks, and the copy plan (`comparison-plan.ts`).
- `src/main/ipc/comparison.ts`: `comparison:start|cancel|summary|page|release|execute` and
  throttled `comparison:progress`.
- `TransferQueue.enqueuePrepared` in `src/main/services/transfer/transfer-queue.ts`: runs the
  prepared copy and re-checks each file.
- `src/renderer/src/components/comparison/ComparisonDialog.tsx` and
  `src/renderer/src/lib/comparison-review.utils.ts`: the review dialog and its selection model.

## Tests

- Offline (`bun run test:offline`): `src/main/services/directory-comparison.test.ts`,
  `test-server/transfer-prepared.test.ts`, and `test-server/comparison-review.test.tsx`.
- Live servers (`bun run test:comparison`): `test-server/directory-comparison.test.ts` compares and
  copies local to remote, remote to local, and remote to remote over SFTP, SCP, FTP, and FTPS. It
  checks for one request in flight per session, a source-only empty folder, a stale preview, and a
  partial failure followed by comparing again. It needs the local test servers, including the
  opt-in SCP server. An unshaped network keeps it fast:

  ```sh
  CRANE_TEST_NETWORK=off bun run server
  CRANE_TEST_NETWORK=off docker compose --profile scp up -d --build --wait scp
  bun run test:comparison
  ```

  It reads the same port and password variables as the other live suites
  (`CRANE_TEST_SERVER_PORT`, `CRANE_SCP_TEST_PORT`, `CRANE_TEST_FTP_PORT`, `CRANE_TEST_FTPS_PORT`,
  `CRANE_TEST_PASSWORD`). Without `CRANE_TEST_SERVERS=1` the suite is skipped, so
  `test:offline` stays offline.

- UI (`docs/ui-regression.md`): the `compare folders:` cases in `test-server/ui/local.ts` and
  `test-server/ui/integration.ts`.
