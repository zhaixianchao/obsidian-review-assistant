# Sharded Review Storage Design

## Goal

Store one review document per note while keeping `data.json` small. Preserve existing review data through a verified, repeatable migration. Follow note renames and moves so review data remains attached to the same note.

## Architecture

`data.json` becomes a versioned index plus plugin settings. A note's review records live in `reviews/<vault-relative-note-path>.json`. The store loads a shard only when its note is opened, keeps loaded records in memory, and writes only loaded changed shards. `data.json` contains counts and timestamps, never `changes` or `comments` arrays.

The plugin uses Obsidian's vault adapter, not Node's filesystem, so the same implementation works in Obsidian sandboxed environments. The adapter is injectable through the existing test harness.

## Index Shape

```json
{
  "version": 2,
  "settings": {},
  "documents": {
    "需求/审阅测试.md": {
      "changes": 1,
      "comments": 0,
      "updatedAt": "2026-12-03T..."
    }
  }
}
```

Index entries never duplicate record bodies. Empty notes are removed from the index and their shards are removed.

## Shard Shape

```json
{
  "version": 2,
  "path": "需求/审阅测试.md",
  "changes": [],
  "comments": [],
  "counters": {}
}
```

The `path` field is diagnostic and must match the index key.

## Lifecycle

- Startup: load `data.json` only. If it is legacy shape, migrate before normal operation.
- Note open: read its shard on demand; do not scan all shards.
- Edit: update the in-memory shard, then write that shard and the index.
- Save: write shards first, then publish the updated index. A failed shard write must not publish an index pointing at a broken shard.
- Close/reload: loaded records may remain in memory for the session. No whole-store loading occurs.
- Note rename or move: move the old shard to the new mirrored path, then update the index key. If the move fails, keep the old shard and old index entry, report the failure, and leave the data recoverable.
- Note deletion: remove the shard and index entry.

## Migration

Before changing the data shape:

1. Write a timestamped backup of the legacy `data.json` through the vault adapter.
2. Read every legacy document entry.
3. Write each non-empty document to its mirrored shard.
4. Read each shard back and compare `changes` and `comments` counts.
5. Only after all shards verify, write the version-2 index to `data.json`.
6. Leave the backup in place.

Migration is idempotent. If any write or verification fails, do not publish the new index; keep legacy data usable for the next attempt.

## Name and Path Safety

The mirrored path uses the note's vault-relative path. Reject empty paths, absolute paths, `..` path segments, and paths that escape the plugin's `reviews` directory. Move operations use the vault adapter's rename API.

## Non-Goals

- Hash-named shards or hash-collision handling.
- Database engines, indexes, or query languages.
- Automatic orphan reconciliation beyond on-demand shard lookup.
- Per-shard version history or complex transactional journals.

## Testing

- Legacy migration creates backup, shards, and a compact index.
- Migration remains retryable on shard failure.
- Startup does not read all shards.
- Opening a note loads only that note's shard.
- Saving one note does not rewrite unrelated shards.
- Rename and cross-directory move preserve review records.
- Delete removes the matching shard and index entry.
- Empty records do not create shards or index entries.
- Malformed or unsafe paths are rejected without touching unrelated data.

## Success Criteria

- `data.json` remains small as the number of notes grows.
- A note rename or move keeps its review data.
- No existing review data is lost during migration.
- The existing review behavior and test suite remain green.
