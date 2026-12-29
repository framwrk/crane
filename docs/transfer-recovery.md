# Transfer recovery

When Crane quits, or the app is killed, with a copy still running, the copy is listed under
**Interrupted transfers** in the transfer panel the next time Crane starts. You can review it,
resume it, or discard it. You don't need to pick the source files again. Files that were already
copied are checked and kept. Files that were cut off midway are copied again from the start.

Recovery is off for a transfer when **Settings → Transfers → Keep unfinished transfers for next
launch** is off. The setting is on by default. It is read when a transfer is queued, so changing
it affects only new transfers.

## What can be recovered

Copies between any two of these can be recovered:

- local folders;
- SFTP, SCP, FTP, and FTPS (explicit and implicit) servers saved as favorites.

That includes local to remote, remote to local, and remote to remote. The connection must be open
from a favorite, with the same certificate setting as that favorite, so that Crane can find the
server again after a restart. When a transfer can't be recovered, the panel says why when it is
queued:

- S3, SMB, and WebDAV connections;
- connections that aren't saved as a favorite, or whose certificate setting differs from the
  favorite's;
- moves, deletes, and uploads from an external editor;
- copies started from **Compare Folders…** (compare the folders again instead).

Crane never stores a session ID, a password, or a passphrase for recovery. The record names the
favorite and the server identity (host, port, user, protocol) and the security rule in force: the
SSH host-key check for SFTP and SCP, plain text for FTP, and the TLS certificate check for FTPS.

## Quitting and closing

Quitting Crane (⌘Q, the menu, or **Quit after transfers**) stops each recoverable transfer and
saves it for the next launch. The quit prompt lists which transfers are kept and which are
canceled. Transfers that can't be recovered are canceled and cleaned up as before. Crane spends
at most 5 seconds stopping transfers and removing their partial files before it exits.

Closing the last window is not a quit: it still cancels running transfers, as it always has.

A forced kill or crash gives Crane no chance to save anything, so the record stays as it was last
written. Partial files from that run stay on disk until you resume or discard the transfer.

## The journal

Each recoverable transfer has a record in Crane's database (`crane.db` in the app's user-data
folder): one row in `transfer_jobs` and one row per file in `transfer_job_files`. Records carry a
version number. A record written by a newer Crane can only be discarded.

A job moves through these states:

| State            | Meaning                                                             |
| ---------------- | ------------------------------------------------------------------- |
| `enumerating`    | The source is still being listed. The file list isn't saved yet.    |
| `active`         | The file list is saved and files are being copied.                  |
| `suspended`      | Stopped by a quit or a failure, with work left. It can be reviewed. |
| `cleanupPending` | Discarded, but some partial files couldn't be removed yet.          |
| `completed`      | Finished. The record is removed once its cleanup is done.           |
| `canceled`       | Canceled. The record is removed once its partial files are gone.    |

Each file moves through `pending`, `copying`, `commitIntent`, and `completed`, or ends `skipped`,
`failed`, or `canceled`. Crane writes each step before doing the work it describes:

1. The job record is written before the source is listed.
2. The full file list is saved once listing finishes, before anything is written at the
   destination, including its folders.
3. A file is marked `copying`, with the path of its staging file, before that staging file is
   created. Staging files are named `.crane-<random-id>.crane-part`, in the same folder as the
   final file.
4. A file is marked `commitIntent`, with its final path and expected checksum when verification
   is on, before the staging file is renamed into place.
5. A file is marked `completed` after the rename.

Progress ticks are never written. If a journal write fails, the transfer stops with an error
before it copies or renames anything else.

When a transfer finishes, its record is removed. A canceled transfer's record is removed once its
partial files are gone. A transfer that fails is kept as `suspended`, so it can be reviewed after
a restart like one that was stopped by a quit. A record still in `enumerating` has no file list.
It can only be discarded; start the transfer again.

## Reviewing

Listing interrupted transfers reads only the database. Crane doesn't connect to anything until you
choose **Review**. Review then:

1. connects to each side through the normal connection path, so host-key and certificate prompts
   appear as usual. If a favorite has no saved password or passphrase, the dialog asks for one,
   uses it once, and doesn't store it;
2. checks that each connection reaches the same server and account the transfer was saved with,
   and that both root folders still exist as real folders (they are never recreated);
3. checks every recorded folder and path on both sides;
4. computes the checksum of each completed file at the source and the destination, one file at a
   time.

The dialog shows how many files are **kept** (their contents match), how many will be **copied**
(interrupted or never started), how many need a **decision** (the destination file changed since
the stop, or doesn't match), and how many bytes are left. Recorded progress is labeled unverified
until the review has checked it. **Resume** stays disabled until every decision is made. Reviewing
changes nothing on either side.

A review is refused, with the reason shown, when:

- a favorite was removed;
- a favorite now points at a different server or account;
- an FTPS favorite's certificate setting changed;
- a root folder is missing, for example on an unplugged volume;
- a recorded folder was replaced since the stop.

## Resuming

Resume claims the reviewed record once, so two resumes can't run the same job. Before copying,
Crane removes the partial files the interrupted run left behind. The review says how many with
"Resuming first removes N partial files left by the interrupted run." Interrupted files are then
copied again from byte zero into new staging files. Kept files are checked against the review
again before they count as done. A destination file you chose to replace is replaced only if it
is still unchanged since the review.

## Discarding and cleanup

**Discard** removes the record and the partial files it owns. When it can't reach the destination
(a server is offline, a password is needed, a favorite changed) or the removal takes longer than
15 seconds, the transfer stays listed as waiting for cleanup, with **Retry** and **Forget**.
**Forget** removes the record and leaves the partial files where they are.

Crane removes a partial file only when all of these hold:

- the record still owns that path;
- it is a Crane staging name in the same folder as that file's final path;
- it is a plain file, not a folder or a link.

Crane never removes a final file, never removes anything it found by name alone, and never sweeps
a folder for `.crane-part` files. Partial files from other transfers, other Crane installs, or a
record that was forgotten or is damaged stay where they are. Delete those yourself if you no
longer need them.

## Limits

- Interrupted files restart from byte zero. Byte offsets aren't saved across restarts, because a
  write that the server acknowledged isn't guaranteed to have survived a crash. Resuming within
  one session still continues from the last checkpoint, as before.
- A local volume replaced by a different one at the same path isn't detected. Crane checks folders
  and file contents, not volume IDs.
- A root folder reached through a symbolic link is refused rather than followed.
- Quit has a 5 second budget for stopping and cleaning up. Partial files that aren't removed in
  time stay recorded and are removed when you resume or discard.
- Settings search doesn't find **Keep unfinished transfers for next launch** yet.
- The collapsed transfer panel doesn't count interrupted transfers; expand it to see them.

## Tests

- `test-server/file-copy.test.ts` covers copying one file: when its staging file and commit are
  recorded, and what a stop, a stall, a checksum mismatch, or a failed rename leaves behind.
- `test-server/transfer-journal.test.ts` and `test-server/transfer-recovery-queue.test.ts` cover
  the journal and reconciliation, with database failures injected at each write.
- `test-server/transfer-recovery.test.ts` restarts for real. It runs a child process against a
  temporary database, quits it or kills it with `SIGKILL`, and recovers the transfer in a new
  process with new session IDs. It checks the file hashes itself and that `.crane-part` files that
  don't belong to the job survive. Without servers it covers local copies and fake remote sessions
  and runs in `bun run test:offline`. With `CRANE_TEST_SERVERS=1` and the Docker servers it also
  covers SFTP, SCP, FTP, and FTPS uploads, downloads, and server-to-server copies. Run by
  `bun run server:verify:transfers` and `bun run test:scp`.
- `test-server/transfer-shutdown.test.ts` and `test-server/transfer-history.test.ts` cover suspend
  on quit and the history rows of suspended and resumed transfers.
- The UI suites quit and force-kill Crane mid-copy, relaunch it with the same profile, and resume
  the transfer from the panel. See [UI regression](ui-regression.md).
