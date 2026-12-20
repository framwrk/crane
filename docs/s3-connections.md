# S3 connections

Crane's Quick Connect supports S3-compatible object storage alongside SFTP, FTP, and explicit FTPS.
One connection is scoped to a single general-purpose bucket plus an optional starting key prefix; it
is not a bucket browser. MinIO is exercised against a disposable local server; AWS S3 uses the same
client and configuration but is only verified when an operator runs the opt-in real-AWS check. Other
S3-compatible services use the same configuration, but are not separately verified. Backblaze B2 and
Google Cloud Storage have [provider presets](#provider-presets) on the same connection type.

## Setup fields

| Field                     | Notes                                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Protocol**              | S3.                                                                                                                                                                                                                                               |
| **Provider**              | **AWS or custom endpoint**, or a provider preset such as **Backblaze B2** or **Google Cloud Storage**. A preset hides **Endpoint** and **Session Token**, derives the endpoint from **Region** (Cloud Storage fixes both), and relabels the keys. |
| **Endpoint**              | Optional `http://` or `https://` origin for MinIO, Cloudflare R2, Wasabi, and similar. The scheme may be omitted, in which case `https://` is assumed. Blank uses the AWS regional endpoint.                                                      |
| **Region**                | Required for AWS. Optional with a custom endpoint, where blank defaults to `us-east-1`; it is always sent as the request-signing region.                                                                                                          |
| **Bucket**                | One existing general-purpose bucket. Crane does not list your buckets, create them, or delete them.                                                                                                                                               |
| **Starting Prefix**       | Optional key prefix, stored in the favorite's **Remote Path** and shown as **Prefix**. The pane's `/` is this prefix; blank means the bucket root.                                                                                                |
| **Access Key ID**         | Stored in the favorite's nonsecret username field.                                                                                                                                                                                                |
| **Secret Access Key**     | Stored in the encrypted secret blob.                                                                                                                                                                                                              |
| **Session Token**         | Optional, for temporary credentials. Stored in the same encrypted blob.                                                                                                                                                                           |
| **Path-style addressing** | Defaults on for custom endpoints and off for AWS. Enable or disable it per connection.                                                                                                                                                            |

The endpoint must be an origin: no credentials, query, fragment, or base path. HTTPS uses the
platform trust store with verification always on; there is no insecure-verification switch. When the
scheme is omitted, `https://` is assumed; plain `http` is accepted when the endpoint is specified
with that scheme.

## Provider presets

A preset is a static entry in `src/shared/s3/s3-presets.ts` with an id, a label, an endpoint template,
a region placeholder, and the provider's names for the key fields. It is not a separate client:
connections still use the S3 client described here. The favorite stores the preset id next to the
derived endpoint, and the main process recomputes the endpoint from the region on save, so a preset
favorite cannot point anywhere but its provider. A region must be one DNS label, such as
`us-west-004`. A preset can also fix the region and require path-style addressing, as Google Cloud
Storage does.

### Backblaze B2

Choose **Provider → Backblaze B2**, enter the region from the bucket's S3 endpoint (for example
`us-west-004` for `s3.us-west-004.backblazeb2.com`), the bucket, and an application key's **Key ID**
and **Application key**. Path-style addressing defaults on and can still be toggled; B2 accepts both
styles. Changing a saved favorite's provider requires re-entering the secret. Live B2 behavior is
not verified by the automated checks.

- **Checksums.** Newer AWS SDKs add CRC32 checksum headers to uploads by default, which B2 rejects
  with `Unsupported header`. Crane sets the SDK's request checksum calculation and response
  validation to `WHEN_REQUIRED` for every custom endpoint, B2 included, so uploads and copies carry
  no optional checksum headers. `DeleteObjects` still needs a checksum under that setting, and the
  SDK sends CRC32 rather than `Content-MD5`. Crane uses `DeleteObjects` for every delete, including
  the source cleanup after a rename, so this is unverified against live B2: if delete or rename fails
  with an unsupported-header error, this is the likely cause, and a failed rename leaves both the
  source and the copy.
- **Part sizes.** B2's minimum part size is 5 MB, except for the last part, and its maximum is 5 GB.
  Crane uploads in 8 MiB parts and copies objects over 5,000,000,000 bytes with `UploadPartCopy`
  parts of at least 5 MiB, so both are inside B2's limits. The single-copy cutoff uses decimal
  gigabytes for every provider because B2 documents its copy limit as 5 GB.
- **Copy and rename.** File and folder rename use plain `CopyObject` (or `UploadPartCopy` over 5 GB)
  followed by `DeleteObjects`, without conditional or metadata-replacing headers; B2 supports both.
  B2 buckets keep file versions, so an S3 delete only hides the old version. Renamed sources, deleted
  files, and Crane's `.crane-<id>.crane-part` staging keys stay billed as hidden versions until a
  lifecycle rule removes them. Set the bucket's lifecycle to **Keep only the last version** (or a
  rule with `daysFromHidingToDeleting`) if that matters.
- **Bucket-scoped keys.** Crane never lists buckets, so a key restricted to one bucket works. A key
  restricted to a file-name prefix only lists inside that prefix: set **Starting Prefix** to the key's
  prefix or a folder under it, or the connection test fails with access denied. The key needs the
  `listFiles`, `readFiles`, `writeFiles`, and `deleteFiles` capabilities.
- **Credentials.** B2 application keys are long-lived, so the preset has no session token field.

### Google Cloud Storage

Choose **Provider → Google Cloud Storage** to connect to a Cloud Storage bucket through its
S3-compatible XML API. The preset fills in and locks the endpoint (`https://storage.googleapis.com`)
and signing region (`auto`), always uses path-style addressing, and relabels the credential fields
**HMAC Access ID** and **HMAC Secret**. There is no session token field. The favorite stores the
preset, and it reopens with the same settings.

#### Creating an HMAC key

1. In the Google Cloud console, open **Cloud Storage → Settings → Interoperability**.
2. Under **Service account HMAC**, choose **Create a key for a service account** and pick (or
   create) a service account. Google recommends service account keys over user account keys.
3. Copy the access ID (it starts with `GOOG1`) and the secret. The secret is shown only once.
4. In Crane, enter the bucket name, the access ID, and the secret.

With `gcloud`: `gcloud storage hmac create SERVICE_ACCOUNT_EMAIL`.

HMAC sign-in fails with 403 if an organization policy enforces `constraints/storage.restrictAuthTypes`
against HMAC keys.

#### IAM roles

Grant the service account a role on the bucket (not the project) that covers the operations Crane
uses:

| Use                                  | Role                                                       |
| ------------------------------------ | ---------------------------------------------------------- |
| Browse, preview, and download only   | `roles/storage.objectViewer`                               |
| Browse, upload, rename, delete, edit | `roles/storage.objectUser`, or `roles/storage.objectAdmin` |

`roles/storage.objectCreator` alone is not enough: Crane lists, reads, and deletes its staging
objects. The permissions involved are `storage.objects.list`, `storage.objects.get`,
`storage.objects.create`, `storage.objects.delete`, and `storage.multipartUploads.*` for uploads
larger than one 8 MiB part. To limit a connection to a prefix, add an IAM condition on
`resource.name.startsWith("projects/_/buckets/BUCKET/objects/PREFIX/")` for object access; listing
still needs `storage.objects.list` on the bucket.

#### How the preset differs from generic S3

- **Addressing:** path-style (`storage.googleapis.com/BUCKET/KEY`), so bucket names containing dots
  stay valid under Google's TLS certificate.
- **Checksums:** recent AWS SDK versions add CRC32 checksum headers and trailers to uploads by
  default, which Cloud Storage does not accept. As with every custom endpoint, the client asks for
  checksums only when an operation requires one, which also keeps multipart uploads from requesting
  a CRC32 checksum algorithm. `DeleteObjects` still carries the CRC32 checksum it requires (see
  [Backblaze B2](#backblaze-b2)); Google documents multi-object delete, but acceptance of that header
  is unverified, and a failed delete during rename leaves both the source and the copy.
- **Copies:** Cloud Storage has no `UploadPartCopy`, but one `CopyObject` covers objects up to its
  5 TiB maximum, so Crane never uses multipart server-side copy with this preset.
- **Uploads:** large uploads use the XML API's S3-compatible multipart upload with 8 MiB parts.
- **Reads:** downloads and previews send `Accept-Encoding: gzip`. Cloud Storage ignores `Range` when
  it decompresses an object stored with `Content-Encoding: gzip`, so Crane asks for the stored bytes
  instead. Such objects download in their stored, compressed form.
- **Credentials:** HMAC keys have no session token. Changing an existing favorite's provider requires
  entering a new key pair, so a saved credential never moves to another provider.

#### Limitations

- Only HMAC keys are supported: no OAuth, service account JSON keys, workload identity, or
  `gcloud` credentials.
- Bucket features Crane does not use elsewhere (Object Versioning, retention, holds, Autoclass,
  storage classes) are not exposed. A replace fails if the destination object is under a hold or an
  unexpired retention period.
- Incomplete multipart uploads never expire on their own in Cloud Storage. Add a lifecycle rule
  that deletes `.crane-` staging objects and aborts incomplete multipart uploads if crashes are a
  concern.
- The preset has not been verified against a live Cloud Storage bucket by Crane's automated checks.

## Required IAM permissions

Crane only needs access to the configured bucket and prefix. Bucket-level `s3:ListBucket` with a
prefix condition is enough; `s3:ListAllMyBuckets` is never called. The implementation lists and
reads objects, uploads, copies, deletes, and aborts its own multipart uploads:

| Operation                     | Permission                                                         |
| ----------------------------- | ------------------------------------------------------------------ |
| List objects and folder sizes | `s3:ListBucket`                                                    |
| Read, preview, download       | `s3:GetObject`                                                     |
| Upload, create folder marker  | `s3:PutObject`                                                     |
| Delete objects and folders    | `s3:DeleteObject` (also covers `DeleteObjects`)                    |
| Copy an object                | `s3:GetObject` on the source and `s3:PutObject` on the destination |
| Multipart copy and upload     | `s3:PutObject` plus `s3:AbortMultipartUpload`                      |

`HeadObject` is authorized by `s3:GetObject`. Minimal policy example for a connection whose starting
prefix is `logs/`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListConnectionPrefix",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::example-bucket",
      "Condition": {
        "StringLike": { "s3:prefix": ["", "logs", "logs/*"] }
      }
    },
    {
      "Sid": "ReadWriteObjects",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::example-bucket/logs/*"
    },
    {
      "Sid": "AbortStagingUploads",
      "Effect": "Allow",
      "Action": "s3:AbortMultipartUpload",
      "Resource": "arn:aws:s3:::example-bucket/logs/*"
    }
  ]
}
```

A connection at the bucket root uses `arn:aws:s3:::example-bucket/*` for object actions and needs
`"*"` (or no condition) in the prefix condition. Bucket administration, ACLs, policies, and CORS are
not used.

## Paths

Pane paths are absolute and POSIX-like. `/` is the configured prefix, or the bucket root when no
prefix is set. Paths cannot contain `.` or `..` segments, empty segments, control characters, or a
trailing slash, and Crane never operates outside the configured prefix.

S3 has no real directories. A folder is a key prefix, and creating one writes an empty marker object
ending in `/`. If a bucket contains both an object and a folder with the same visible name in one
place, Crane reports the ambiguity and asks you to rename one outside Crane instead of silently
merging them. The connection root cannot be renamed or deleted.

## Secrets and favorites

Each favorite has one encrypted, Keychain-backed secret file with mode `0600`, written through
Electron's `safeStorage`. It contains a versioned JSON payload with the secret access key and optional
session token. For S3 settings, SQLite stores only the endpoint origin, region, bucket, addressing
style, provider preset, prefix, and access key ID; the renderer receives favorites with `secretStored` and never the
secret itself.

When editing a favorite:

- Leaving the secret field blank keeps the existing secret.
- Entering a new access key and secret without a session token replaces the stored secret with
  long-term credentials.
- Replacing only the session token requires re-entering the access key and secret as well, so the
  stored payload always describes one consistent credential set.

## Transfers, staging, and cost

Uploads are written to a unique staging key named `.crane-<id>.crane-part` in the destination
folder, then copied server-side to the final key. Same-session S3-to-S3 copies use server-side
`CopyObject` (or bounded-concurrency `UploadPartCopy` over 5,000,000,000 bytes) directly into the
staging key instead of downloading and re-uploading through the Mac, unless a speed limit is active.
An existing final object is replaced only after the staged copy and commit succeed, so a failed
replacement leaves it intact. Deleting the staging key or aborting an upload is best effort.

Interrupted files that involve S3 restart from byte zero; Crane does not persist multipart upload
IDs or resume partial objects. With AWS and custom endpoints, objects larger than 5,000,000,000 bytes
are copied server-side with multipart `UploadPartCopy`; the Google Cloud Storage preset always uses a
single `CopyObject`.

A crash or unreachable endpoint can leave staging objects and incomplete multipart uploads behind,
which may incur storage cost. Crane never changes a bucket's lifecycle configuration. If that risk
matters for a bucket, add your own lifecycle rule that expires the `.crane-` staging prefix and
aborts incomplete multipart uploads.

Optional **Verify copied files with SHA-256** rereads the entire source and the staged destination
before replacement. It is off by default and adds full-object read traffic.

## Rename and delete

A single object rename is a copy followed by a delete; renaming refuses to overwrite an existing
destination. A folder rename snapshots every key under the folder, preflights every destination,
copies all objects, and only then deletes the sources. **Folder rename is not atomic.** If a copy
fails, the sources are left intact and the error reports how many objects were copied; objects
already copied remain at the destination until you review and remove them.

Delete is recursive for folders, batched through `DeleteObjects` in groups of 1000, and inspects the
per-key results. A delete that partially fails reports the affected keys instead of treating the
request as successful. Crane has no S3 Trash: a delete removes the live object. Bucket versioning,
or soft delete in Google Cloud Storage, may still keep a recoverable copy outside Crane.

## Sizing, previews, and editing

Folder sizes use a non-delimited, paginated listing of the prefix and sum object sizes; folder
markers add no bytes. Previews use bounded `Range` reads, so Crane downloads only the requested
prefix of a large object. External editing downloads the object, watches for saved changes, and
re-uploads through the same staging and replacement path.

S3 has no POSIX modes, cannot preserve a source modification time, and has no symlinks or free-space
value. Pane entries show synthetic permissions (`0755` for folders, `0644` for files), permissions
cannot be changed, and the status line does not show available space. ETags are opaque version tokens
for source-change checks, not content hashes.

With **Speed limit** on, S3 uploads still send each 8 MB part at link speed, so the wire sees short
bursts even though the multi-part average stays within the limit.

## Recovery and errors

Only connectivity failures (DNS, refused/reset connections, timeouts, 5xx responses) pause work and
trigger the normal reconnect and auto-resume flow. Access denied, signature mismatch, expired or
invalid session token, missing bucket, invalid region, and invalid endpoint fail directly with an
actionable error instead of retrying. An expired session token requires editing the favorite and
re-entering credentials; Crane does not refresh tokens or use a credential provider chain.

## Not supported in this release

- Default credential chains, environment variables, shared AWS config, IAM roles, SSO, and token
  refresh. Credentials are always supplied explicitly with the connection.
- Listing all buckets, creating or deleting buckets, or bucket administration; access points; S3
  Express; Requester Pays.
- Anonymous access, custom certificate authorities, endpoint base paths, SSE-C, and ACL, policy, or
  CORS editing.
- Version browsing, Object Lock, Glacier storage classes, and POSIX semantics such as chmod, mtime,
  symlinks, and free space.
- Atomic folder rename, durable transfer recovery across app restarts, and resuming interrupted
  multipart uploads.

## Verification status

MinIO, AWS S3, and packaged-app checks are opt-in and are not part of the default CI suite. The
default offline, UI, and release checks do not exercise an S3 endpoint. The offline suite covers how
the Google Cloud Storage preset becomes client configuration, but there is no live Cloud Storage
check.
