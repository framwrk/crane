# Sessions

A **Session** is one live connection to a server. `SessionManager` in `src/main/services/sftp/` holds
every open Session by ID and hands its connection to file operations and transfers. Each Session has
two parts:

- **`sftp/session.ts`** runs the lifecycle, the same for every protocol: connect, cancel, reconnect
  with backoff, disconnect, and the status events along the way.
- **A `ConnectionAdapter`** (`sftp/connection-adapter.ts`) holds the live connection for one protocol.
  It dials, finds the folder to show first, closes, and says whether an error means the connection
  dropped.

| Protocol  | Adapter                                                 | How a drop is noticed                     |
| --------- | ------------------------------------------------------- | ----------------------------------------- |
| SFTP      | `sftp/sftp-connection.ts`, over `ssh/ssh-connection.ts` | The SSH connection closes                 |
| SCP       | `scp/scp-connection.ts`, over `ssh/ssh-connection.ts`   | The SSH connection closes                 |
| FTP, FTPS | `ftp/ftp-connection.ts`                                 | The browse connection closes              |
| S3        | `s3/s3-connection.ts`                                   | A request fails                           |
| SMB       | `smb/smb-connection.ts`                                 | The connection closes, or a request fails |
| WebDAV    | `webdav/webdav-connection.ts`                           | A request fails                           |

## Rules

- **Every dial gets a new adapter.** The Session keeps only the current one and ignores drops reported
  by any other, so a late or repeated report does nothing.
- **Only the Session closes an adapter.** `close()` can arrive while `open()` is still running, and is
  called again if `open()` finishes after that. It releases whatever the adapter holds at that moment.
- **Leases end with the connection.** SFTP and FTP adapters own the pool that transfers lease from.
- **Operations report failures with `SessionManager.noteFailure`.** They don't decide what the error
  means; the Session's adapter does. SFTP, SCP, and FTP rely on the connection closing instead.
- A dropped Session retries after 1, 2, 4, 8, and 15 seconds, then stops as disconnected until the user
  retries. It stops at once when automatic reconnect is off.

`test-server/session-lifecycle.test.ts` runs the lifecycle against an in-memory adapter.
