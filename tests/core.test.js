"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Core = require("../src/core.js");

const T0 = "2026-01-01T00:00:00.000Z";
const DELETE_DOC = "abcdefghij";

function deletion(id, from, to, overrides = {}) {
  return Object.assign(
    {
      id: id,
      kind: "delete",
      from: from,
      to: to,
      text: DELETE_DOC.slice(from, to),
      author: "Alice",
      time: T0,
      status: "pending",
      lost: false,
      anchor: Core.makeAnchor(DELETE_DOC, from, to, true),
    },
    overrides
  );
}

function fakeText(s) {
  return { length: s.length, toString: () => s };
}

test("makeAnchor/reanchor roundtrip for an insertion point", () => {
  const doc = "第一行文本\n第二行文本\n第三行";
  const at = doc.indexOf("第二行") + 3;
  const anchor = Core.makeAnchor(doc, at, at, false);
  assert.deepEqual(Core.reanchor(anchor, doc), { from: at, to: at });
});

test("makeAnchor/reanchor roundtrip for a deleted span", () => {
  const doc = "abcdefghij";
  const anchor = Core.makeAnchor(doc, 3, 6, true);
  assert.deepEqual(Core.reanchor(anchor, doc), { from: 3, to: 6 });
});

test("reanchor follows content shifted by a prefix insertion", () => {
  const doc = "hello world foo";
  const anchor = Core.makeAnchor(doc, 6, 11, true);
  const shifted = "PREFIX\n" + doc;
  assert.deepEqual(Core.reanchor(anchor, shifted), { from: 13, to: 18 });
});

test("reanchor picks the nearest occurrence among duplicates", () => {
  const block = "x".repeat(60) + "TARGET" + "y".repeat(60);
  const doc = block + "\n---\n" + block;
  const first = doc.indexOf("TARGET");
  const second = doc.indexOf("TARGET", first + 1);
  const anchor = Core.makeAnchor(doc, second, second + 6, true);
  assert.deepEqual(Core.reanchor(anchor, doc), { from: second, to: second + 6 });
});

test("reanchor returns null when the anchor text no longer exists", () => {
  const doc = "keep TARGET keep";
  const anchor = Core.makeAnchor(doc, 5, 11, true);
  assert.equal(Core.reanchor(anchor, "completely different text"), null);
});

test("mapOffset handles insertion and deletion edits", () => {
  assert.equal(Core.mapOffset(2, 5, 5, 3), 2);
  assert.equal(Core.mapOffset(7, 5, 5, 3), 10);
  assert.equal(Core.mapOffset(4, 5, 9, 3), 4);
  assert.equal(Core.mapOffset(7, 5, 9, 3), 8);
  assert.equal(Core.mapOffset(10, 5, 9, 3), 9);
});

test("editForChange: accept applies text, reject leaves document alone", () => {
  const ins = { id: "i", kind: "insert", from: 3, to: 3, text: "NEW" };
  const del = { id: "d", kind: "delete", from: 3, to: 6, text: "OLD" };
  assert.deepEqual(Core.editForChange(ins, "accept"), { from: 3, to: 3, insert: "NEW" });
  assert.equal(Core.editForChange(ins, "reject"), null);
  assert.deepEqual(Core.editForChange(del, "accept"), { from: 3, to: 6, insert: "" });
  assert.equal(Core.editForChange(del, "reject"), null);
});

test("applyPlainTextEdit performs an exact range replacement", () => {
  assert.equal(Core.applyPlainTextEdit("abcdef", { from: 2, to: 4, insert: "XY" }), "abXYef");
  assert.equal(Core.applyPlainTextEdit("abcdef", { from: 2, to: 2, insert: "XY" }), "abXYcdef");
});

test("rebaseRecords keeps anchors valid after an accepted insertion", () => {
  const before = "alpha beta gamma";
  const record = {
    id: "c1",
    kind: "comment",
    from: 6,
    to: 10,
    anchor: Core.makeAnchor(before, 6, 10, true),
  };
  const edit = { from: 0, to: 0, insert: "PRE " };
  const after = Core.applyPlainTextEdit(before, edit);
  Core.rebaseRecords([record], before, after, edit);
  assert.equal(record.from, 10);
  assert.equal(record.to, 14);
  assert.deepEqual(Core.reanchor(record.anchor, after), { from: 10, to: 14 });
});

test("rebaseRecords keeps anchors valid after an accepted deletion", () => {
  const before = "alpha beta gamma";
  const record = {
    id: "c2",
    kind: "comment",
    from: 12,
    to: 16,
    anchor: Core.makeAnchor(before, 12, 16, true),
  };
  const edit = { from: 0, to: 6, insert: "" };
  const after = Core.applyPlainTextEdit(before, edit);
  Core.rebaseRecords([record], before, after, edit);
  assert.equal(record.from, 6);
  assert.equal(record.to, 10);
  assert.deepEqual(Core.reanchor(record.anchor, after), { from: 6, to: 10 });
});

test("changesFromTransaction records delete and insert with anchors", () => {
  const doc = "abcdefgh";
  const changeSet = {
    iterChanges(cb) {
      cb(2, 4, 2, 4, fakeText(""));
      cb(6, 6, 6, 8, fakeText("XY"));
    },
  };
  const records = Core.changesFromTransaction(doc, changeSet, "Alice", T0);
  assert.equal(records.length, 2);
  assert.equal(records[0].kind, "delete");
  assert.equal(records[0].text, "cd");
  assert.deepEqual(Core.reanchor(records[0].anchor, doc), { from: 2, to: 4 });
  assert.equal(records[1].kind, "insert");
  assert.equal(records[1].text, "XY");
  assert.equal(records[1].from, 6);
  assert.equal(records[1].to, 6);
  assert.equal(records[1].author, "Alice");
  assert.equal(records[1].time, T0);
});

test("mergeInsertInto keeps a typing run together and rejects other authors/positions", () => {
  const now = Date.parse(T0);
  const first = {
    id: "i1",
    kind: "insert",
    from: 5,
    to: 5,
    text: "a",
    author: "Alice",
    time: T0,
    status: "pending",
  };
  const changes = [first];
  const candidate = (overrides = {}) => ({
    id: "i2",
    kind: "insert",
    from: 5,
    to: 5,
    text: "b",
    author: "Alice",
    time: T0,
    status: "pending",
    ...overrides,
  });

  assert.equal(Core.mergeInsertInto(changes, candidate(), now + 500), first);
  assert.equal(first.text, "ab");
  assert.equal(Core.mergeInsertInto(changes, candidate({ author: "Bob" }), now + 600), null);
  assert.equal(Core.mergeInsertInto(changes, candidate({ from: 6 }), now + 600), null);

  // Tracked insertions never move the caret, so a pause in the middle of a
  // sentence must still extend the same suggestion instead of starting a new
  // one (that used to leave one record — and one gap — per keystroke).
  assert.equal(Core.mergeInsertInto(changes, candidate({ text: "c" }), now + 5000), first);
  assert.equal(first.text, "abc");

  // Whitespace-only keystrokes right after existing whitespace are noise.
  assert.equal(Core.mergeInsertInto(changes, candidate({ text: " " }), now + 5100), first);
  assert.equal(first.text, "abc ");
  assert.equal(Core.mergeInsertInto(changes, candidate({ text: "  " }), now + 5200), first);
  assert.equal(first.text, "abc ");
});

test("mergeAdjacentChange merges consecutive backspaces into one deletion", () => {
  const now = Date.parse(T0);
  const changes = [deletion("d1", 8, 9)];
  const candidate = deletion("d2", 7, 8, { time: new Date(now + 400).toISOString() });
  assert.equal(Core.mergeAdjacentChange(changes, candidate, now + 400, DELETE_DOC), changes[0]);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].from, 7);
  assert.equal(changes[0].to, 9);
  assert.equal(changes[0].text, "hi");
  assert.deepEqual(Core.reanchor(changes[0].anchor, DELETE_DOC), { from: 7, to: 9 });
});

test("mergeAdjacentChange merges consecutive forward deletes into one deletion", () => {
  const now = Date.parse(T0);
  const changes = [deletion("d1", 2, 3)];
  const candidate = deletion("d2", 3, 4, { time: new Date(now + 300).toISOString() });
  assert.equal(Core.mergeAdjacentChange(changes, candidate, now + 300, DELETE_DOC), changes[0]);
  assert.equal(changes.length, 1);
  assert.deepEqual(
    { from: changes[0].from, to: changes[0].to, text: changes[0].text },
    { from: 2, to: 4, text: "cd" }
  );
});

test("mergeAdjacentChange keeps merging a third consecutive deletion", () => {
  const now = Date.parse(T0);
  const changes = [deletion("d1", 8, 9)];
  Core.mergeAdjacentChange(changes, deletion("d2", 7, 8, { time: new Date(now + 200).toISOString() }), now + 200, DELETE_DOC);
  Core.mergeAdjacentChange(changes, deletion("d3", 6, 7, { time: new Date(now + 400).toISOString() }), now + 400, DELETE_DOC);
  assert.equal(changes.length, 1);
  assert.deepEqual(
    { from: changes[0].from, to: changes[0].to, text: changes[0].text },
    { from: 6, to: 9, text: "ghi" }
  );
});

test("mergeAdjacentChange rejects non-adjacent, cross-author and cross-kind changes", () => {
  const now = Date.parse(T0);
  const fresh = () => [deletion("d1", 8, 9)];
  assert.equal(Core.mergeAdjacentChange(fresh(), deletion("d2", 6, 7), now + 300, DELETE_DOC), null);
  assert.equal(Core.mergeAdjacentChange(fresh(), deletion("d2", 7, 8, { author: "Bob" }), now + 300, DELETE_DOC), null);
  // a pause does not split a deletion run any more (see the test below)
  assert.equal(
    Core.mergeAdjacentChange(fresh(), deletion("d2", 7, 8, { lost: true }), now + 300, DELETE_DOC),
    null
  );
  const insertLast = [{ id: "i", kind: "insert", from: 8, to: 8, text: "X", author: "Alice", time: T0, status: "pending" }];
  assert.equal(Core.mergeAdjacentChange(insertLast, deletion("d2", 8, 9), now + 300, DELETE_DOC), null);
  assert.equal(
    Core.mergeAdjacentChange(fresh(), { id: "i2", kind: "insert", from: 8, to: 8, text: "X", author: "Alice", time: T0, status: "pending" }, now + 300, DELETE_DOC),
    null
  );
});

test("mergeAdjacentChange deduplicates repeated deletion of the same span", () => {
  const changes = [deletion("d1", 8, 9)];
  const candidate = deletion("d2", 8, 9);
  assert.equal(
    Core.mergeAdjacentChange(changes, candidate, Date.parse(T0) + 200, DELETE_DOC),
    changes[0]
  );
  assert.equal(changes.length, 1);
  assert.equal(changes[0].text, "i");
});

test("compactChanges merges historical adjacent deletions regardless of age", () => {
  const old = "2025-01-01T00:00:00.000Z";
  const recent = "2026-01-01T00:00:00.000Z";
  const changes = [
    deletion("d1", 8, 9, { time: old }),
    deletion("d2", 7, 8, { time: recent }),
    deletion("d3", 2, 3, { time: recent }),
  ];
  const out = Core.compactChanges(changes, DELETE_DOC);
  assert.equal(out.length, 2);
  assert.deepEqual(
    { id: out[0].id, from: out[0].from, to: out[0].to, text: out[0].text },
    { id: "d1", from: 7, to: 9, text: "hi" }
  );
  assert.equal(out[1].id, "d3");
});

test("compactChanges keeps different authors and insertions separate", () => {
  const changes = [
    deletion("d1", 8, 9),
    deletion("d2", 7, 8, { author: "Bob" }),
    {
      id: "i1", kind: "insert", from: 3, to: 3, text: "a",
      author: "Alice", time: T0, status: "pending", lost: false,
    },
    {
      id: "i2", kind: "insert", from: 3, to: 3, text: "b",
      author: "Alice", time: T0, status: "pending", lost: false,
    },
  ];
  const out = Core.compactChanges(changes, DELETE_DOC);
  assert.equal(out.length, 3);
  assert.equal(out[0].id, "d1");
  assert.equal(out[1].id, "d2");
  assert.equal(out[2].text, "ab");
});

test("resolveRecords marks unlocatable records as lost", () => {
  const doc = "TARGET " + "z".repeat(120) + " marker " + "q".repeat(120);
  const changed = doc.replace("marker", "MARKER");
  const found = {
    id: "a",
    anchor: Core.makeAnchor(doc, 0, 6, true),
    from: 0,
    to: 6,
  };
  const markerAt = doc.indexOf("marker");
  const missing = {
    id: "b",
    anchor: Core.makeAnchor(doc, markerAt, markerAt + 6, true),
    from: markerAt,
    to: markerAt + 6,
  };
  const out = Core.resolveRecords([found, missing], changed);
  assert.equal(out[0].lost, false);
  assert.deepEqual({ from: out[0].from, to: out[0].to }, { from: 0, to: 6 });
  assert.equal(out[1].lost, true);
});

test("nextPendingChange finds the change at or nearest to the cursor", () => {
  const changes = [
    { id: "a", from: 2, to: 4, status: "pending" },
    { id: "b", from: 10, to: 10, status: "pending" },
    { id: "c", from: 20, to: 22, status: "accepted" },
  ];
  assert.equal(Core.nextPendingChange(changes, 3).id, "a");
  assert.equal(Core.nextPendingChange(changes, 9).id, "b");
  assert.equal(Core.nextPendingChange(changes, 30).id, "b");
  assert.equal(Core.nextPendingChange([], 5), null);
  assert.equal(Core.nextPendingChange(changes.slice(2), 5), null);
});

/* ---- multi-range comments ---------------------------------------------- */

function comment(id, from, to, overrides = {}) {
  return Object.assign(
    {
      id: id,
      kind: "comment",
      from: from,
      to: to,
      quote: DELETE_DOC.slice(from, to),
      text: "note",
      author: "Alice",
      time: T0,
      resolved: false,
      lost: false,
      anchor: Core.makeAnchor(DELETE_DOC, from, to, true),
    },
    overrides
  );
}

function rangeAt(docText, from, to) {
  return {
    from: from,
    to: to,
    quote: docText.slice(from, to),
    anchor: Core.makeAnchor(docText, from, to, true),
    lost: false,
  };
}

test("resolveComments resolves every range and mirrors the primary one", () => {
  const doc = "abcdefghij";
  const c = comment("c1", 2, 4);
  c.ranges = [rangeAt(doc, 2, 4), rangeAt(doc, 6, 8)];

  const out = Core.resolveComments([c], doc)[0];
  assert.deepEqual(
    { from: out.ranges[0].from, to: out.ranges[0].to },
    { from: 2, to: 4 }
  );
  assert.deepEqual(
    { from: out.ranges[1].from, to: out.ranges[1].to },
    { from: 6, to: 8 }
  );
  assert.deepEqual({ from: out.from, to: out.to, quote: out.quote }, { from: 2, to: 4, quote: "cd" });
  assert.equal(out.lost, false);
});

test("resolveComments normalizes a legacy single-range comment", () => {
  const doc = "abcdefghij";
  const legacy = comment("c2", 3, 6);
  assert.equal(legacy.ranges, undefined);
  const out = Core.resolveComments([legacy], doc)[0];
  assert.equal(out.ranges.length, 1);
  assert.deepEqual({ from: out.ranges[0].from, to: out.ranges[0].to }, { from: 3, to: 6 });
});

test("resolveComments marks a comment lost only when every range is lost", () => {
  const doc = "abcdefghij";
  const partial = comment("c3", 2, 4);
  partial.ranges = [
    rangeAt("totally different", 0, 6),
    rangeAt(doc, 6, 8),
  ];
  const all = comment("c4", 2, 4);
  all.ranges = [rangeAt("totally different", 0, 6)];
  const out = Core.resolveComments([partial, all], doc);
  assert.equal(out[0].lost, false);
  assert.equal(out[0].ranges[0].lost, true);
  assert.equal(out[0].ranges[1].lost, false);
  assert.equal(out[1].lost, true);
});

test("appendCommentRange adds a linked position and dedupes the same span", () => {
  const doc = "abcdefghij";
  const stored = comment("c5", 2, 4);
  Core.appendCommentRange(stored, 6, 8, doc);
  assert.equal(stored.ranges.length, 2);
  assert.equal(stored.ranges[1].quote, "gh");
  assert.deepEqual(Core.reanchor(stored.ranges[1].anchor, doc), { from: 6, to: 8 });
  // Mirrors keep pointing at the primary range.
  assert.deepEqual({ from: stored.from, to: stored.to, quote: stored.quote }, { from: 2, to: 4, quote: "cd" });
  Core.appendCommentRange(stored, 6, 8, doc);
  assert.equal(stored.ranges.length, 2);
});

test("pruneCommentRanges removes only the ranges covered by the span", () => {
  const doc = "abcdefghij";
  const stored = comment("c6", 2, 4);
  stored.ranges = [rangeAt(doc, 2, 4), rangeAt(doc, 6, 8)];

  assert.equal(Core.pruneCommentRanges(stored, 6, 8), 1);
  assert.equal(stored.ranges.length, 1);
  assert.deepEqual({ from: stored.from, to: stored.to }, { from: 2, to: 4 });
  assert.equal(Core.pruneCommentRanges(stored, 0, doc.length), 1);
  assert.equal(stored.ranges.length, 0);
});

test("rebaseRecords shifts every range of a multi-range comment", () => {
  const before = "alpha beta gamma";
  // alpha 0-5, beta 6-10, gamma 11-16
  const record = comment("c7", 6, 10);
  record.ranges = [rangeAt(before, 6, 10), rangeAt(before, 11, 16)];
  const edit = { from: 0, to: 0, insert: "X " };
  const after = Core.applyPlainTextEdit(before, edit);
  Core.rebaseRecords([record], before, after, edit);
  assert.deepEqual({ from: record.ranges[0].from, to: record.ranges[0].to }, { from: 8, to: 12 });
  assert.deepEqual({ from: record.ranges[1].from, to: record.ranges[1].to }, { from: 13, to: 18 });
  assert.deepEqual({ from: record.from, to: record.to, quote: record.quote }, { from: 8, to: 12, quote: "beta" });
  assert.deepEqual(Core.reanchor(record.ranges[1].anchor, after), { from: 13, to: 18 });
});

/* ---- multi-range revisions ---------------------------------------------- */

function multiDelete(id, doc, spans) {
  const change = deletion(id, spans[0][0], spans[0][1]);
  change.ranges = spans.map((span) => rangeAt(doc, span[0], span[1]));
  return change;
}

test("editsForChange returns one edit per live range, farthest first", () => {
  const doc = "abcdefghij";
  const change = multiDelete("d10", doc, [[2, 4], [6, 8]]);
  assert.deepEqual(Core.editsForChange(change, "accept"), [
    { from: 6, to: 8, insert: "" },
    { from: 2, to: 4, insert: "" },
  ]);
  change.ranges[0].lost = true; // a dead position is skipped
  assert.deepEqual(Core.editsForChange(change, "accept"), [
    { from: 6, to: 8, insert: "" },
  ]);
  assert.deepEqual(Core.editsForChange(change, "reject"), []);
});

test("editsForChange maps insertions to zero-width edits", () => {
  const doc = "abcdefghij";
  const change = deletion("i10", 3, 3, { kind: "insert", text: "XY" });
  change.ranges = [rangeAt(doc, 3, 3), rangeAt(doc, 8, 8)];
  const edits = Core.editsForChange(change, "accept");
  assert.deepEqual(edits, [
    { from: 8, to: 8, insert: "XY" },
    { from: 3, to: 3, insert: "XY" },
  ]);
});

test("resolveRecords resolves every range of a multi-position change", () => {
  const doc = "abcdefghij";
  const change = multiDelete("d11", doc, [[2, 4], [6, 8]]);
  const out = Core.resolveRecords([change], doc)[0];
  assert.equal(out.ranges.length, 2);
  assert.deepEqual({ from: out.ranges[1].from, to: out.ranges[1].to }, { from: 6, to: 8 });
  assert.deepEqual({ from: out.from, to: out.to }, { from: 2, to: 4 });
  assert.equal(out.lost, false);
});

test("merge functions refuse to fold into multi-range records", () => {
  const now = Date.parse(T0);
  const doc = "abcdefghij";
  const multi = multiDelete("d12", doc, [[2, 4], [6, 8]]);
  const candidate = deletion("d13", 1, 2);
  assert.equal(Core.mergeAdjacentChange([multi], candidate, now + 100, doc), null);
  assert.equal(multi.ranges.length, 2);
});

test("nextPendingChange matches any linked range of a multi-position change", () => {
  const doc = "abcdefghij";
  const change = multiDelete("d14", doc, [[2, 4], [6, 8]]);
  assert.equal(Core.nextPendingChange([change], 7).id, "d14");
  assert.equal(Core.nextPendingChange([change], 21).id, "d14");
});

/* ---- linked live positions -------------------------------------------- */

test("nextLiveRangeIndex skips lost positions and wraps around", () => {
  const ranges = [{ lost: false }, { lost: true }, { lost: false }];
  assert.equal(Core.nextLiveRangeIndex(ranges, 0, 1), 2);
  assert.equal(Core.nextLiveRangeIndex(ranges, 2, 1), 0);
  assert.equal(Core.nextLiveRangeIndex(ranges, 0, -1), 2);
  assert.equal(Core.nextLiveRangeIndex([{ lost: true }, { lost: true }], 0, 1), -1);
  assert.equal(Core.nextLiveRangeIndex([], 0, 1), -1);
});

test("liveRangeCount / recordRanges describe linked positions", () => {
  const doc = "abcdefghij";
  const change = multiDelete("d15", doc, [[2, 4], [6, 8]]);
  assert.equal(Core.liveRangeCount(change.ranges), 2);
  change.ranges[1].lost = true;
  assert.equal(Core.liveRangeCount(change.ranges), 1);

  const legacy = { id: "x", from: 1, to: 3, quote: "bc", lost: false };
  assert.deepEqual(Core.recordRanges(legacy), [
    { from: 1, to: 3, quote: "bc", lost: false },
  ]);
});

test("refreshRecords re-anchors in place and mirrors the primary range", () => {
  const record = deletion("d16", 0, 5);
  const identity = record;
  Core.refreshRecords([record], "PREFIX " + DELETE_DOC);
  assert.equal(record, identity, "the record object is reused");
  assert.deepEqual({ from: record.from, to: record.to }, { from: 7, to: 12 });
  assert.deepEqual({ from: record.ranges[0].from, to: record.ranges[0].to }, { from: 7, to: 12 });
  assert.equal(record.lost, false);

  Core.refreshRecords([record], "completely different text");
  assert.equal(record.lost, true);
  assert.equal(record.ranges[0].lost, true);
});

test("a span replaced by the same text records nothing", () => {
  const doc = "# heading";
  const changeSet = {
    iterChanges(cb) {
      // Obsidian's live preview can "re-create" a marker as a no-op replace.
      cb(0, 1, 0, 1, fakeText("#"));
    },
  };
  assert.deepEqual(Core.changesFromTransaction(doc, changeSet, "Alice", T0), []);
});

test("stray IME spaces are dropped from a suggestion when enabled", () => {
  const now = Date.parse(T0);
  const record = {
    id: "i1",
    kind: "insert",
    from: 5,
    to: 5,
    text: "这是",
    author: "Alice",
    time: new Date(now).toISOString(),
    status: "pending",
  };
  const changes = [record];
  const space = (offsetMs, overrides = {}) => ({
    id: "i2",
    kind: "insert",
    from: 5,
    to: 5,
    text: " ",
    author: "Alice",
    time: new Date(now + offsetMs).toISOString(),
    status: "pending",
    ...overrides,
  });

  // Space arriving in the same keystroke burst after a CJK character: noise.
  assert.ok(Core.mergeInsertInto(changes, space(60), now + 60, { ignoreImeSpaces: true }));
  assert.equal(record.text, "这是");
  // Same space with the option off is kept.
  assert.ok(Core.mergeInsertInto(changes, space(60), now + 60, { ignoreImeSpaces: false }));
  assert.equal(record.text, "这是 ");
});

test("deliberate spaces survive and blank prefixes are dropped", () => {
  const now = Date.parse(T0);
  const record = {
    id: "i1",
    kind: "insert",
    from: 5,
    to: 5,
    text: "hello",
    author: "Alice",
    time: new Date(now).toISOString(),
    status: "pending",
  };
  const changes = [record];
  const typed = (text, offsetMs) => ({
    id: "i2",
    kind: "insert",
    from: 5,
    to: 5,
    text: text,
    author: "Alice",
    time: new Date(now + offsetMs).toISOString(),
    status: "pending",
  });

  // Latin text: the space is real content.
  Core.mergeInsertInto(changes, typed(" ", 60), now + 60, { ignoreImeSpaces: true });
  assert.equal(record.text, "hello ");
  Core.mergeInsertInto(changes, typed("world", 120), now + 120, { ignoreImeSpaces: true });
  assert.equal(record.text, "hello world");

  // A run that starts with blanks and then gets a word drops the blanks.
  const blank = {
    id: "i3",
    kind: "insert",
    from: 5,
    to: 5,
    text: "  ",
    author: "Alice",
    time: new Date(now).toISOString(),
    status: "pending",
  };
  const list = [blank];
  Core.mergeInsertInto(list, typed("这是", 60), now + 60, { ignoreImeSpaces: true });
  assert.equal(blank.text, "这是");
});

test("compactChanges drops delete/insert pairs that only re-created the same text", () => {
  const doc = "# heading";
  const make = (id, kind, from, to, text, spanInDoc) => ({
    id: id,
    kind: kind,
    from: from,
    to: to,
    text: text,
    author: "Alice",
    time: T0,
    status: "pending",
    lost: false,
    anchor: Core.makeAnchor(doc, from, to, spanInDoc),
  });
  const changes = [
    make("d1", "delete", 0, 1, "#", true),
    make("i1", "insert", 1, 1, "#", false),
    make("d2", "delete", 4, 6, "he", true),
  ];
  const out = Core.compactChanges(changes, doc);
  assert.deepEqual(out.map((item) => item.id), ["d2"]);
});

test("editsForRecord keeps in-document suggestions on accept and deletes on reject", () => {
  const inDoc = {
    id: "i1",
    kind: "insert",
    inDoc: true,
    from: 5,
    to: 8,
    text: "新词",
    ranges: [{ from: 5, to: 8, quote: "新词", lost: false }],
  };
  assert.deepEqual(Core.editsForRecord(inDoc, "accept"), [], "text already in the note");
  assert.deepEqual(Core.editsForRecord(inDoc, "reject"), [{ from: 5, to: 8, insert: "" }]);

  // Legacy out-of-document suggestions still need to be written in.
  const legacy = { id: "i2", kind: "insert", from: 5, to: 5, text: "X", ranges: [{ from: 5, to: 5, lost: false }] };
  assert.deepEqual(Core.editsForRecord(legacy, "accept"), [{ from: 5, to: 5, insert: "X" }]);
  assert.deepEqual(Core.editsForRecord(legacy, "reject"), []);
});

test("adjacent deletions merge even after a long pause", () => {
  const now = Date.parse(T0);
  const changes = [deletion("d20", 8, 9)];
  // 30 seconds later the user deletes the neighbouring character: still the
  // same run, so it must not become a second suggestion (and a second badge).
  const later = new Date(now + 30000).toISOString();
  const candidate = deletion("d21", 7, 8, { time: later });
  assert.equal(Core.mergeAdjacentChange(changes, candidate, now + 30000, DELETE_DOC), changes[0]);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].text, "hi");
  assert.deepEqual({ from: changes[0].from, to: changes[0].to }, { from: 7, to: 9 });

  // A non-adjacent deletion still starts its own record.
  const gap = deletion("d22", 2, 3, { time: later });
  assert.equal(Core.mergeAdjacentChange(changes, gap, now + 30000, DELETE_DOC), null);
});

test("two touching in-document suggestions merge into one range", () => {
  const doc = "hello这是新增内容 world";
  const first = {
    id: "i1",
    kind: "insert",
    inDoc: true,
    num: 5,
    from: 7,
    to: 11,
    text: "新增内容",
    quote: "新增内容",
    author: "Alice",
    time: T0,
    status: "pending",
    ranges: [{ from: 7, to: 11, quote: "新增内容", anchor: Core.makeAnchor(doc, 7, 11, true), lost: false }],
  };
  const changes = [first];
  const candidate = {
    id: "i2",
    kind: "insert",
    inDoc: true,
    from: 5,
    to: 7,
    text: "这是",
    author: "Alice",
    time: T0,
    status: "pending",
    ranges: [{ from: 5, to: 7, quote: "这是", lost: false }],
  };
  assert.equal(Core.mergeAdjacentChange(changes, candidate, Date.parse(T0), doc), first);
  assert.equal(changes.length, 1);
  assert.deepEqual({ from: first.from, to: first.to }, { from: 5, to: 11 });
  assert.equal(first.text, "这是新增内容");
  assert.equal(first.num, 5, "the run keeps its number");
});
