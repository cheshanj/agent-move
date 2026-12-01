# agent-move snapshots: design note

Status: **draft for approval**. No code yet.

## Goal

Keep encrypted, deduplicated, point-in-time backups of the agent folders
(`~/.claude`, `~/.claude.json`, `~/.codex`, `~/.agents`, plus the dev-setup
items agent-move already knows) in one local folder, e.g. `E:\agent-move-repo`.

- Daily snapshots cost only what changed: tens to hundreds of MB, not 14 GB.
- A snapshot can be restored to this PC, or used to set up a new PC through the
  existing import pipeline (path rewriting, keys, linked skills, backup/undo).
- Nothing in the repository is readable without the password.
- A crash or kill at any moment never makes the repository unreadable.
- `verify` proves it can be restored.

Non-goals for v1:
- multiple writers at once
- cloud backends
- error-correcting codes
- Windows VSS (shadow copies)
- per-file ACLs and alternate data streams

## Where the design comes from

The storage design is adapted from Kopia (<https://github.com/kopia/kopia>,
Apache-2.0). Kopia allows many concurrent writers on eventually consistent
cloud storage. We have exactly one writer on a local disk, so most of its
machinery (epochs, sessions, time-based GC margins) collapses into one rule:
**hold an exclusive lock, write in a strict order, and never delete before the
replacement is durable.**

Every adapted module gets a header comment naming the Kopia file it follows and
what we changed, as `NOTICE` requires.

| Topic | Kopia source | What we keep | What we change or drop |
|---|---|---|---|
| Chunking | `repo/splitter/splitter_buzhash32.go` | buzhash32 content-defined chunking; min = avg/2, max = 2×avg | 1 MiB average instead of 4 MiB (better dedup for SQLite pages); 48-byte window, because Kopia's 64-byte window cuts on every run of 64 identical bytes (a multiple of 32); hash table generated from SHA-256, not Go `math/rand` |
| Content IDs | `repo/hashing/hashing.go` | keyed hash with a random 32-byte repo secret, so the repo can't be probed for known files; prefixes `k` dir, `x` chunk list, `m` manifest | HMAC-SHA256 (built into Node) instead of keyed BLAKE2b; full 32 bytes, not truncated |
| Encryption | `repo/encryption/aes256_gcm_hmac_sha256_encryptor.go`, `repo/format/format_blob.go` | AES-256-GCM; per-content key = HMAC(HKDF(master,"encryption"), id); random 12-byte nonce; **AAD = content ID**; master key + HMAC secret sealed in `repo.json` with scrypt N=65536 r=8 p=1 + HKDF; wrong password = GCM failure on the config | same scheme, Node `crypto` only (`scrypt` needs `maxmem` ≈ 128 MiB) |
| Compression | `repo/compression/*` | compress before encrypt; store raw when it doesn't shrink | deflate (Node `zlib`), **on** for data (Kopia defaults to off); 1-byte header |
| Packs + index | `repo/content/content_manager*.go`, `repo/content/index/*`, `repo/content/content_index_recovery.go` | immutable packs (~32 MiB); pack written and fsynced before any index mentions it; append-only index files, readers merge them (newest timestamp wins, tombstones for deletes); trailing local index in each pack so a lost index can be rebuilt | JSON-lines index (encrypted), not Kopia's binary v2; no epoch manager, no sessions, no name sharding |
| Objects | `repo/object/object_writer.go`, `snapshot/manifest.go` | Merkle tree: file = ordered chunk list, directory = sorted entries (name, type, mode, size, mtime, object id); unchanged folders reuse the same directory object | chunk list inline in the dir entry when short; no 2 GiB parallel parts; no label-indexed manifest manager (one encrypted file per snapshot) |
| Prune / GC | `snapshot/snapshotgc/gc.go`, `repo/maintenance/*` | mark live from all snapshots (fail hard if any chunk is missing); rewrite packs under 60 % live; new index durable **before** deletes | under the exclusive lock, so no 24 h / two-cycle margins; doomed packs go to `trash/` and are emptied on the next prune (one cycle of undo) |
| Verify | `snapshot/snapshotfs/snapshot_verifier.go`, `repo/content/verify.go` | structural check (every reference resolves, every pack exists and is long enough); random-percent read | plus `--full`: decrypt everything and re-hash to confirm each ID; compare each pack's local index with the global index |
| Format | `repo/format/*`, `internal/feature/feature.go` | format version + `requiredFeatures` in the sealed config; refuse to write when unsure | version byte in every pack, index and manifest; reserved key-id byte |
| Incremental | `snapshot/upload/upload.go` `findCachedEntry` | skip reading a file whose size + mtime + mode match the previous snapshot | plus a stat before and after each read: a file that changed mid-read is re-read, and after 3 tries it is marked `inconsistent` (Kopia stores it silently) |

Not taken from Kopia: SQLite handling. Kopia reads database files raw. agent-move
already snapshots SQLite consistently with `node:sqlite` (`src/sqlite.ts`), and
snapshots reuse that, so Codex's databases are point-in-time even while Codex runs.

## Repository layout

```
E:\agent-move-repo\
  repo.json            plaintext: format, kdf + salt, sealed config (master key, HMAC secret, chunker params, features)
  repo.json.bak        second copy, written after repo.json succeeds
  lock                 exclusive writer lock (pid, host, start time); stale-lock rules below
  packs\ab\<id>.pack   immutable; sharded by the first 2 hex characters
  index\<id>.idx       immutable, encrypted; merged on read
  snapshots\<id>.snap  immutable, encrypted manifest: time, host, roots, stats, root dir id, incomplete flag
  journal\             in-progress snapshot / prune state (see crash safety)
  trash\               packs removed by the last prune
```

Every file is written to `name.tmp-<random>`, fsynced and renamed into place.
The directory is fsynced where the OS allows it. Renames are retried on
`EBUSY`/`EPERM`, because antivirus software holds files on Windows.

## Write order (crash safety)

**Snapshot:**
1. Take the lock and write `journal/snapshot-<id>`.
2. Chunk, compress, encrypt and append to the current pack. When the pack is full, fsync and rename it.
3. After each pack is durable, add its entries to the pending index. Flush an index file every N packs.
4. Write directory objects bottom-up.
5. Flush the final pack, then the index, fsyncing both.
6. Write `snapshots/<id>.snap`.
7. Remove the journal, then release the lock.

A crash at any step leaves only packs or indexes that no snapshot references.
The next run cleans them up, or prune does.

**Prune:**
1. Take the lock and write `journal/prune-<id>`, listing the planned actions.
2. Mark live chunks from all kept snapshots.
3. Rewrite mostly-dead packs into new packs, fsynced.
4. Write the compacted index, fsynced.
5. Move old indexes and dead packs to `trash/` (after emptying the previous `trash/`).
6. Delete the expired `.snap` files, then the journal.

Every step is idempotent, so a crash resumes from the journal.

**Stale lock:** taken over only if its pid is not running on this host **and**
it is older than 10 minutes. A lock from another host is never taken over
automatically.

## Commands (CLI and the same buttons in the app)

```
agent-move repo init E:\agent-move-repo          # asks for the password (or AGENT_MOVE_PASSWORD)
agent-move snapshot  [--repo E:\agent-move-repo]
agent-move snapshots                             # list: date, size added, total, status
agent-move verify    [--read-percent 10 | --full]
agent-move prune     --keep-daily 7 --keep-weekly 4 --keep-monthly 6
agent-move restore   <snapshot|latest> [--to-home DIR]   # this PC, through the existing backup/undo
agent-move import    --from-repo E:\agent-move-repo [--snapshot latest]   # new PC: paths + keys + links
```

The vault becomes part of the repository: keys and sign-ins are ordinary
encrypted contents, so no separate vault file is needed. `--no-logins` and
`--secret-files` keep their meaning.

## Tests (before any real use)

- **Round trip:** snapshot → restore into a scratch home matches byte for byte; a second snapshot stores only changed chunks.
- **Kill tests:** a child process is killed at every write step of snapshot and prune. Then `verify` passes, the next snapshot works and no snapshot loses data.
- **Damage tests:**
  - flip bytes in a pack, index, manifest or `repo.json`
  - truncate a pack
  - delete a pack or an index
  - expected result: `verify` names exactly the affected snapshots and files, and never crashes or reports a pass
- **Wrong password:** a clear error, and nothing is written.
- **Chunker:** deterministic boundaries across runs and machines (golden test vectors); an insert in the middle of a file changes only nearby chunks.
- **Files that change mid-read:** re-read, then marked `inconsistent`.
- **Windows:** junctions in the source, long paths, case-only name collisions on restore, antivirus-style rename failures (simulated).
- **Real run on CHESHAN-DT:**
  1. `repo init` on E: and a first snapshot of the real profile
  2. a second snapshot the next day, recording the size added
  3. `verify --full`
  4. restore into a scratch home and compare
  5. delete the scratch home
- **Fable review** of the finished branch before merge.

## Open questions for the owner

1. Repository location: is `E:\agent-move-repo` right?
2. Default retention: 7 daily / 4 weekly / 6 monthly?
3. Include chat history by default? (Recommended: yes. That is what makes the snapshot a full backup.)
4. Should one password serve both the vault and the repository? (Recommended: yes.)
