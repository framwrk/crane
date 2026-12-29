# Remote file operations

Everything Crane does to a file on a server outside the transfer queue goes through one module,
`RemoteFiles` in `src/main/services/remote-files/`: listing, info, previews, new folder, rename,
delete, permissions, and folder totals. Callers pass a **Session** ID and a path. They never check
the protocol.

`RemoteFiles` picks an adapter on a Session's first operation and keeps it until the Session
disconnects. Each adapter lives beside its protocol:

| Protocol  | Adapter                                                            |
| --------- | ------------------------------------------------------------------ |
| SFTP      | `sftp/sftp-files.ts`                                               |
| SCP       | `scp/scp-files.ts`                                                 |
| FTP, FTPS | `ftp/ftp-files.ts`, which queues work on the one browse connection |
| S3        | `s3/s3-files.ts`                                                   |
| SMB       | `smb/smb-files.ts`                                                 |
| WebDAV    | `webdav/webdav-files.ts`                                           |

`RemoteFiles` itself names new folders ("untitled folder 2"), refuses to rename or delete the top
folder, and answers for protocols that can't change permissions. `FolderSizes` adds the cache and
the queue on top of its totals.

## Transfers and Compare Folders

The transfer queue and Compare Folders use the separate `TransferEndpoint` interface, which adds
streams, ranges, staging, and server-side copies. Endpoints lease their own connections; browsing
keeps to the Session's one browse connection.

How a protocol lists a folder, describes a path, checks it, and names its errors is written once, in
its `*-files.ts` (SCP and S3 keep some of it in `scp/scp-shell.ts` and `s3/s3-ops.ts`). The endpoint
calls the same functions, so the rules for **Errors** and **List** below hold for transfers too: an
unreadable subfolder fails the copy, and Compare Folders reports it as not allowed. The parts
endpoints share with each other are in `transfer/transfer-endpoint.utils.ts`.

Endpoints differ from browsing in three ways:

- A missing path is `null` from `statOrNull`, not an error.
- Links keep their own size and date, because transfers never follow them.
- `mkdirp` creates missing parents and accepts a folder that already exists.

## What every protocol does

- **Errors** carry a standard code when the server says enough to tell: `ENOENT` (missing), `EACCES`
  (not allowed), `EEXIST` (name taken), `ENOTSUP` (not possible here), `ETIMEDOUT`. Anything else
  keeps the server's own code and message.
- **List** fails for a missing or unreadable folder. It never shows one as empty.
- **New folder** creates exactly one folder. It fails if the name is taken or the parent is missing.
- **Rename** never replaces an existing name. The check and the rename are separate requests, so a
  file created between them can still be overwritten on some servers.
- **Delete** is recursive, removes links without following them, and fails if the path is missing.
  The 20-second timeout applies to each request, not to the whole folder. FTP deletes one file at a
  time over the browse connection, and browsing takes its turn between files.
- **Links** show the size and date of their target. A link without a target shows its own.
- **Folder totals** count links at their own size and never follow them. Unreadable subfolders add
  nothing. A folder that can't be read itself is an error, not a total of 0.
- **Permissions** can be changed over SFTP, SCP, and FTP. `permissionsNote` in
  `src/shared/sftp/sftp.utils.ts` says why not for the rest, and the inspector shows that text.

## Exceptions

- **S3** folders are only prefixes of object names. A missing folder lists as empty and totals 0, and
  a new folder needs no parent.
- **FTP** listings don't say what a link points to, so links show their own size and an unknown
  target. Servers may also answer a listing of a missing or unreadable folder with an empty one, so
  when a listing comes back empty Crane tries to enter the folder and then leaves it, two extra round
  trips. It never stays in a folder, because some servers hang up when the current one is deleted. A
  folder that can be entered but not read still lists as empty, as it does over SCP. Changing
  permissions uses `SITE CHMOD`, which some servers don't have; that reports `ENOTSUP`. Error codes
  come from the wording of the server's reply, so an unfamiliar wording keeps its numeric code.

## Tests

`test-server/remote-files.test.ts` runs one suite against every adapter and its transfer endpoint, as
part of `bun run test:offline`. SFTP and SCP run against an in-process SSH server that uses this Mac's own
`sftp-server`, `sh`, and `scp`. FTP and WebDAV run against small in-process servers, and S3 and SMB
against in-memory clients, all in `test-server/stand-ins/`. A new adapter needs an entry there.

With the Docker servers running, the same suite also covers real SFTP, SCP, FTP, and FTPS servers:

```sh
docker compose --profile scp up -d --build --wait
bun run test:remote-files
```

Don't run it alongside other suites that use the FTP servers, which accept five logins each.
