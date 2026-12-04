# Sharded Review Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move review records from the single `data.json` blob into one mirrored shard per note, with a compact index and safe rename/move handling.

**Architecture:** `data.json` stores settings plus an index of counts/timestamps. Each note's records live at `reviews/<vault-relative-path>.json`. Loaded shards are cached in memory; saves write dirty shards first and publish the index last.

**Tech Stack:** JavaScript, Obsidian vault adapter, Node test runner, CodeMirror/Obsidian integration harness.

**Spec:** `docs/superpowers/specs/2026-12-03-sharded-review-storage-design.md`

## Global Constraints

- Preserve all existing review behavior.
- Never keep `changes` or `comments` arrays in the index.
- Use the vault adapter, not Node `fs`.
- Migration must create a timestamped backup before rewriting data.
- Rename and cross-directory moves must retain review data.
- Do not publish an updated index until shard writes verify.

## Review Focus

- Notes opened without review data must not create index entries or shard files.
- Rename/move failures must leave old data recoverable instead of silently dropping it.
- Startup must not scan or load every shard.
- Malformed shard data must not be overwritten unnoticed.
- Migration must be safe to rerun after partial failure.

---

### Task 1: Introduce an injectable shard storage adapter and index model

**Files:**
- Modify: `src/plugin.js:155-305`
- Modify: `tests/integration.test.js:90-265`
- Test: `tests/integration.test.js`

**Interfaces:**
- Consumes: existing `ReviewStore`, `EMPTY_DOCUMENT`, `plugin.loadData()`, `plugin.saveData()`.
- Produces: `ReviewStore` methods backed by an injected storage adapter with `read(path)`, `write(path, text)`, `rename(from, to)`, `remove(path)`, `mkdir(path)`, `list(path)`.

- [ ] **Step 1: Write failing tests for index-only loading and on-demand shard reads**

Add tests in `tests/integration.test.js` covering startup without shard reads and opening one note loading only its shard.

- [ ] **Step 2: Run tests and verify they fail for missing sharded behavior**

Run: `node build.js; node --test tests/integration.test.js --test-name-pattern="startup loads|opening a note"`

Expected: FAIL because current `ReviewStore` uses `data.documents` and has no shard storage.

- [ ] **Step 3: Add the adapter and versioned index model**

In `src/plugin.js`, add `REVIEW_DATA_VERSION`, `REVIEW_DIR`, an adapter backed by the vault adapter, and `ReviewStore.documentAsync(path)` / shard path helpers.

- [ ] **Step 4: Run the targeted tests and verify they pass**

Run: `node build.js; node --test tests/integration.test.js --test-name-pattern="startup loads|opening a note"`

Expected: PASS.

- [ ] **Step 5: Run the full suite**

Run: `node build.js; node --test tests/core.test.js tests/integration.test.js`

Expected: all existing tests remain green.

### Task 2: Migrate legacy `data.json` to shards with a backup

**Files:**
- Modify: `src/plugin.js:155-305`
- Modify: `tests/integration.test.js`

**Interfaces:**
- Consumes: adapter methods from Task 1 and `REVIEW_DATA_VERSION`.
- Produces: legacy migration that writes a timestamped backup, verified shards, and then a compact index.

- [ ] **Step 1: Write a failing migration test**

Cover a legacy document entry that must appear as a shard and as count fields in the index, plus a timestamped backup.

- [ ] **Step 2: Run the test and verify it fails**

Run: `node build.js; node --test tests/integration.test.js --test-name-pattern="legacy review data migrates"`

Expected: FAIL because migration and shard writing are missing.

- [ ] **Step 3: Implement migration**

Write the timestamped backup, write and read back every shard, compare record counts, and only then publish the compact index. Keep legacy data usable if verification fails.

- [ ] **Step 4: Run the test and verify it passes**

Run: `node build.js; node --test tests/integration.test.js --test-name-pattern="legacy review data migrates"`

Expected: PASS.

- [ ] **Step 5: Add and verify a retry test**

Cover a one-time shard write failure and assert the compact index is not published, then retry successfully.

### Task 3: Save only loaded dirty shards and keep the index compact

**Files:**
- Modify: `src/plugin.js:235-305`
- Modify: all `store.save()` call sites in `src/plugin.js`
- Test: `tests/integration.test.js`

**Interfaces:**
- Consumes: shard loading and index model from Tasks 1-2.
- Produces: `ReviewStore.save()` writes only dirty shards and then the compact index.

- [ ] **Step 1: Write failing tests for save isolation**

Cover editing one note without rewriting another shard, and removing empty records without leaving a shard or index entry.

- [ ] **Step 2: Verify RED**

Run: `node build.js; node --test tests/integration.test.js --test-name-pattern="saving one note|saving an empty"`

Expected: FAIL because current save writes the entire `data`.

- [ ] **Step 3: Implement dirty shard saves**

Write dirty shards, verify them, then save the compact index. Clear dirty flags only after both writes succeed.

- [ ] **Step 4: Verify GREEN and full suite**

Run: `node build.js; node --test tests/core.test.js tests/integration.test.js`

Expected: all tests pass.

### Task 4: Handle note rename and cross-directory move

**Files:**
- Modify: `src/plugin.js` around plugin event registration and the store
- Test: `tests/integration.test.js`

**Interfaces:**
- Consumes: `store.renameDocument(oldPath, newPath)` and the injectable adapter.
- Produces: an Obsidian vault `rename` event handler that moves the shard and index key.

- [ ] **Step 1: Write failing rename/move tests**

Cover same-folder rename and cross-directory move, asserting records survive and only the new index key remains.

- [ ] **Step 2: Verify RED**

Run: `node build.js; node --test tests/integration.test.js --test-name-pattern="renaming a note|moving a note"`

Expected: FAIL because no vault rename handling exists.

- [ ] **Step 3: Implement rename/move handling**

Register the vault rename event, move the shard first, then update the index and in-memory keys.

- [ ] **Step 4: Add and verify a failure test**

Cover a failed shard move and assert the old shard and old index entry remain recoverable.

- [ ] **Step 5: Verify GREEN and full suite**

Run: `node build.js; node --test tests/core.test.js tests/integration.test.js`

Expected: all tests pass.

### Task 5: Handle note deletion and empty cleanup

**Files:**
- Modify: `src/plugin.js` around plugin event registration and the store
- Test: `tests/integration.test.js`

**Interfaces:**
- Consumes: `store.removeDocument(path)`.
- Produces: vault `delete` event handling and save-time empty cleanup.

- [ ] **Step 1: Write a failing delete test**

Seed a shard and index entry, emit vault delete, and assert both are removed.

- [ ] **Step 2: Verify RED**

Run: `node build.js; node --test tests/integration.test.js --test-name-pattern="deleting a note removes"`

Expected: FAIL because deletion is not handled.

- [ ] **Step 3: Implement delete handling**

Register the vault delete event, remove the matching shard and index entry, and clear loaded state.

- [ ] **Step 4: Verify GREEN and full suite**

Run: `node build.js; node --test tests/core.test.js tests/integration.test.js`

Expected: all tests pass.

### Task 6: Migration rehearsal, real Obsidian verification, and deployment

**Files:**
- Modify: none unless tests reveal a defect
- Test: independent temporary vault and existing smoke harness

**Interfaces:**
- Consumes: completed sharded store.
- Produces: built and deployed plugin.

- [ ] **Step 1: Run migration against a copy of the current vault data**

Create a temporary vault-backed fixture using the current `data.json` without touching the real user vault. Verify shard records and index counts.

- [ ] **Step 2: Run the complete automated suite**

Run: `node build.js; node --test tests/core.test.js tests/integration.test.js`

Expected: 0 failures.

- [ ] **Step 3: Run real Obsidian E2E in an independent temporary vault**

Cover create, edit, undo, accept, reject, rename, cross-directory move, restart, and persistence.

- [ ] **Step 4: Deploy only plugin runtime files**

Copy `main.js`, `manifest.json`, and `styles.css` to the plugin directory. Do not overwrite `data.json` until migration has been explicitly verified.

- [ ] **Step 5: Verify hashes and report data.json before/after**
