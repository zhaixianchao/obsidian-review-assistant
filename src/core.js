"use strict";

/* ===== REVIEW_CORE_START =====
 * Pure, dependency-free logic for the review plugin.
 * This block is inlined verbatim into main.js by build.js, so it must not
 * reference Obsidian, CodeMirror, DOM, or Node globals other than Date/Math.
 */

const ANCHOR_RADIUS = 48;
const ANCHOR_SEARCH_WINDOW = 1000;
// A stray space from an IME candidate commit arrives in the same keystroke
// burst as the character it follows.
const IME_SPACE_WINDOW_MS = 150;
const CJK_TAIL = /[\u2e80-\u9fff\uf900-\ufaff]$/;
let uidCounter = 0;

function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

/**
 * Keep ranges[0] in sync after a merge/compaction mutated the top-level
 * from/to/text of a record. Multi-range records only ever merge on their
 * primary position, so rewriting ranges[0] is sufficient.
 */
function syncPrimaryRange(record) {
  if (!Array.isArray(record.ranges) || record.ranges.length === 0) return record;
  const spanInDoc = record.kind !== "insert" || !!record.inDoc;
  record.ranges[0] = {
    from: record.from,
    to: record.to,
    quote: spanInDoc ? record.quote || "" : "",
    anchor: record.anchor,
    lost: !!record.lost,
  };
  return record;
}

function uid(prefix) {
  uidCounter += 1;
  return prefix + "-" + Date.now().toString(36) + "-" + uidCounter.toString(36) + Math.random().toString(36).slice(2, 6);
}

/**
 * Capture a short snippet around a change. The snippet deliberately excludes
 * the changed span for insertions (that text is not in the pristine document)
 * and includes it for deletions/comments (that text is still in the document).
 */
function makeAnchor(docText, from, to, spanInDoc) {
  const len = docText.length;
  const f = clamp(from, 0, len);
  const t = clamp(Math.max(f, to), 0, len);
  const start = Math.max(0, f - ANCHOR_RADIUS);
  const end = Math.min(len, (spanInDoc ? t : f) + ANCHOR_RADIUS);
  const relFrom = f - start;
  return {
    offset: start,
    text: docText.slice(start, end),
    relFrom: relFrom,
    relTo: relFrom + (spanInDoc ? t - f : 0),
  };
}

/** Locate an anchored range in a (possibly shifted) document. */
function reanchor(anchor, docText) {
  if (!anchor || typeof anchor.text !== "string") return null;
  const needle = anchor.text;
  if (needle.length === 0) return null;

  const lo = clamp(anchor.offset - ANCHOR_SEARCH_WINDOW, 0, docText.length);
  const hi = clamp(anchor.offset + ANCHOR_SEARCH_WINDOW + needle.length, 0, docText.length);
  const region = docText.slice(lo, hi);

  let best = -1;
  let bestDistance = Infinity;
  let idx = region.indexOf(needle);
  while (idx !== -1) {
    const absolute = lo + idx;
    const distance = Math.abs(absolute - anchor.offset);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = absolute;
    }
    idx = region.indexOf(needle, idx + 1);
  }
  if (best === -1) return null;

  return {
    from: clamp(best + anchor.relFrom, 0, docText.length),
    to: clamp(best + anchor.relTo, 0, docText.length),
  };
}

/** Translate a document offset through an edit. */
function mapOffset(position, from, to, insertedLength) {
  if (position <= from) return position;
  if (position >= to) return position + insertedLength - (to - from);
  return from + insertedLength;
}

/** The text edit implied by accepting (or rejecting) a tracked change. */
function editForChange(change, action) {
  if (action !== "accept") return null;
  if (change.kind === "insert") {
    return { from: change.from, to: change.from, insert: change.text };
  }
  return { from: change.from, to: change.to, insert: "" };
}

/**
 * Every text edit implied by accepting a change. A multi-position revision
 * yields one edit per live range, sorted farthest-first so that applying them
 * in order never invalidates the remaining (lower) positions.
 */
function editsForChange(change, action) {
  if (action !== "accept") return [];
  const spans =
    Array.isArray(change.ranges) && change.ranges.length > 0
      ? change.ranges
          .filter((range) => !range.lost)
          .map((range) => ({ from: range.from, to: range.to }))
      : [{ from: change.from, to: change.to }];
  const edits = spans.map((span) =>
    change.kind === "insert"
      ? { from: span.from, to: span.from, insert: change.text }
      : { from: span.from, to: span.to, insert: "" }
  );
  return edits.sort((a, b) => b.from - a.from);
}

function applyPlainTextEdit(docText, edit) {
  return docText.slice(0, edit.from) + edit.insert + docText.slice(edit.to);
}

/**
 * Edits implied by accepting / rejecting a stored record.
 *
 * An in-document insertion (the Word-style model: typed text already sits in
 * the note and is only *marked*) needs no edit on accept — the text stays.
 * Rejecting it deletes the marked span. Legacy out-of-document suggestions
 * still have to be written into the note on accept.
 */
function editsForRecord(record, action) {
  if (record.kind === "insert" && record.inDoc) {
    if (action !== "reject") return [];
    const spans = recordRanges(record)
      .filter((range) => !range.lost)
      .map((range) => ({ from: range.from, to: range.to, insert: "" }));
    return spans.sort((a, b) => b.from - a.from);
  }
  return editsForChange(record, action);
}

/** Rebuild offsets and anchors of the records left after an accepted edit. */
function rebaseRecords(records, _beforeText, afterText, edit) {
  const insertedLength = edit.insert.length;
  for (const record of records) {
    if (Array.isArray(record.ranges) && record.ranges.length > 0) {
      // Multi-range comment/revision: every linked position shifts
      // independently. Insertion ranges are zero-width points that are not
      // part of the document text itself.
      const spanInDoc = record.kind !== "insert" || !!record.inDoc;
      for (const range of record.ranges) {
        range.from = mapOffset(range.from, edit.from, edit.to, insertedLength);
        range.to = mapOffset(range.to, edit.from, edit.to, insertedLength);
        if (range.to < range.from) range.to = range.from;
        range.anchor = makeAnchor(afterText, range.from, range.to, spanInDoc);
        range.lost = false;
      }
      const primary = record.ranges[0];
      record.from = primary.from;
      record.to = primary.to;
      record.quote = primary.quote;
      record.lost = record.ranges.every((range) => range.lost);
      continue;
    }
    record.from = mapOffset(record.from, edit.from, edit.to, insertedLength);
    record.to = mapOffset(record.to, edit.from, edit.to, insertedLength);
    if (record.to < record.from) record.to = record.from;
    record.anchor = makeAnchor(afterText, record.from, record.to, record.kind !== "insert" || !!record.inDoc);
    record.lost = false;
  }
}

/**
 * Convert a CodeMirror ChangeSet (duck-typed via iterChanges) into review
 * records. Deletions are anchored at their original span; insertions are
 * anchored after the deleted span so that a replacement reads naturally.
 * A span replaced by the very same text is not a change at all — Obsidian's
 * live preview re-creates markers that way, which used to show up as a
 * pointless "删# / 增#" pair.
 */
function changesFromTransaction(startDocText, changeSet, author, time) {
  const records = [];
  changeSet.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const deleted = fromA < toA ? startDocText.slice(fromA, toA) : "";
    const added = inserted && inserted.length > 0 ? inserted.toString() : "";
    if (deleted.length > 0 && deleted === added) return;
    if (deleted.length > 0) {
      records.push({
        id: uid("d"),
        kind: "delete",
        from: fromA,
        to: toA,
        text: deleted,
        author: author,
        time: time,
        status: "pending",
        anchor: makeAnchor(startDocText, fromA, toA, true),
        lost: false,
      });
    }
    if (added.length > 0) {
      records.push({
        id: uid("i"),
        kind: "insert",
        from: toA,
        to: toA,
        text: added,
        author: author,
        time: time,
        status: "pending",
        anchor: makeAnchor(startDocText, toA, toA, false),
        lost: false,
      });
    }
  });
  return records;
}

/**
 * Coalesce consecutive keystrokes from the same author into one suggestion.
 * Tracked insertions never enter the document, so the caret cannot advance:
 * every keystroke of one run lands on the same anchor. Merging on the position
 * alone (no time window) keeps a sentence in one suggestion instead of
 * shattering it into one record per keystroke whenever the typist pauses.
 */
function mergeInsertInto(changes, candidate, nowMs, docText, options) {
  // Backwards compatible with the 4-argument form (options only).
  if (typeof docText !== "string") {
    options = docText;
    docText = "";
  }
  const last = changes[changes.length - 1];
  if (!last || last.kind !== "insert" || last.status !== "pending") return null;
  // Multi-position records must not absorb single-position keystrokes.
  if (Array.isArray(last.ranges) && last.ranges.length > 1) return null;
  if (Array.isArray(candidate.ranges) && candidate.ranges.length > 1) return null;
  if (last.author !== candidate.author) return null;
  // In-document suggestions cover real text. Two runs that touch or overlap
  // are one suggestion: merge their ranges and re-read the text from the note
  // instead of concatenating it.
  if (last.inDoc && candidate.inDoc) {
    if (candidate.from > last.to || candidate.to < last.from) return null;
    const from = Math.min(last.from, candidate.from);
    const to = Math.max(last.to, candidate.to);
    last.from = from;
    last.to = to;
    last.text = typeof docText === "string" ? docText.slice(from, to) : last.text;
    last.quote = last.text;
    last.time = candidate.time;
    last.anchor = makeAnchor(String(docText || ""), from, to, true);
    return syncPrimaryRange(last);
  }
  if (last.inDoc || candidate.inDoc) return null;
  if (last.from !== candidate.from || last.to !== candidate.to) return null;
  const previous = Date.parse(last.time);
  if (Number.isFinite(previous) && nowMs < previous) return null;
  const gapMs = Number.isFinite(previous) ? nowMs - previous : Infinity;
  const blanks = /^\s+$/.test(candidate.text);
  const lastIsBlank = /^\s+$/.test(last.text);

  // Blanks collected before the first word of a run are noise (space bar hit
  // while an IME had nothing to commit), so the first real text replaces them.
  if (lastIsBlank && !blanks) {
    last.text = candidate.text;
    last.time = candidate.time;
    return syncPrimaryRange(last);
  }
  if (lastIsBlank && blanks) {
    last.text = candidate.text;
    last.time = candidate.time;
    return syncPrimaryRange(last);
  }
  // A whitespace-only keystroke right after existing whitespace is repeat noise.
  if (blanks && /\s$/.test(last.text)) {
    last.time = candidate.time;
    return syncPrimaryRange(last);
  }
  // IME commits: pressing space to pick a candidate can leave a stray space
  // right after a CJK character. Only filter it when it arrives in the same
  // keystroke burst, so deliberately typed spaces survive.
  if (
    blanks &&
    options &&
    options.ignoreImeSpaces &&
    gapMs <= IME_SPACE_WINDOW_MS &&
    CJK_TAIL.test(last.text)
  ) {
    last.time = candidate.time;
    return syncPrimaryRange(last);
  }

  last.text += candidate.text;
  last.time = candidate.time;
  return syncPrimaryRange(last);
}

/**
 * Coalesce consecutive deletions from the same author into one suggestion.
 * Backspace walks right-to-left (last.to === candidate.from); Delete walks
 * left-to-right (candidate.to === last.from). The anchor is rebuilt against
 * the pristine document so the merged range stays locatable.
 *
 * Adjacency is the only requirement: tracked deletions never modify the text,
 * so a run of Backspaces keeps producing neighbours even when the user pauses
 * between them. A time window would split one deletion run into one record (and
 * one badge) per keystroke.
 */
function mergeDeleteInto(changes, candidate, nowMs, docText) {
  const last = changes[changes.length - 1];
  if (!last || last.kind !== "delete" || last.status !== "pending") return null;
  // Multi-position records must not absorb single-position keystrokes.
  if (Array.isArray(last.ranges) && last.ranges.length > 1) return null;
  if (Array.isArray(candidate.ranges) && candidate.ranges.length > 1) return null;
  if (last.lost || candidate.lost) return null;
  if (last.author !== candidate.author) return null;
  const previous = Date.parse(last.time);
  if (Number.isFinite(previous) && nowMs < previous) return null;

  if (last.to === candidate.from) {
    last.to = candidate.to;
    last.text += candidate.text;
  } else if (candidate.to === last.from) {
    last.from = candidate.from;
    last.text = candidate.text + last.text;
  } else if (last.from === candidate.from && last.to === candidate.to) {
    // Tracked deletions do not change the document, so repeated Backspace
    // presses can target the very same span. Keep one suggestion, not N.
    return syncPrimaryRange(last);
  } else {
    return null;
  }

  last.time = candidate.time;
  last.anchor = makeAnchor(docText, last.from, last.to, true);
  return syncPrimaryRange(last);
}

/** Single merge entry point for both insertions and deletions. */
function mergeAdjacentChange(changes, candidate, nowMs, docText, options) {
  if (candidate.kind === "insert") return mergeInsertInto(changes, candidate, nowMs, docText, options);
  if (candidate.kind === "delete") return mergeDeleteInto(changes, candidate, nowMs, docText);
  return null;
}

/**
 * One-off cleanup for revisions created before adjacent-change coalescing
 * existed. Merges neighbouring pending changes of the same author without
 * applying the time window, and drops delete/insert pairs that replaced a
 * span with identical text, leaving every other record untouched.
 */
function compactChanges(changes, docText) {
  const out = [];
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];
    const next = changes[index + 1];
    // "删#" immediately followed by "增#" at the same spot: the editor simply
    // re-created the marker. Older builds recorded these as a real revision.
    if (
      next &&
      change.kind === "delete" &&
      next.kind === "insert" &&
      change.status === "pending" &&
      next.status === "pending" &&
      !change.lost &&
      !next.lost &&
      String(change.text || "") === String(next.text || "") &&
      next.from === change.to &&
      recordRanges(change).length <= 1 &&
      recordRanges(next).length <= 1
    ) {
      index += 1;
      continue;
    }
    const last = out[out.length - 1];
    const eligible =
      last &&
      last.status === "pending" &&
      !last.lost &&
      change.status === "pending" &&
      !change.lost;
    let merged = null;
    if (eligible) {
      const base = Date.parse(last.time);
      const now = Number.isFinite(base) ? base + 1 : Date.now();
      merged = mergeAdjacentChange(out, change, now, docText);
    }
    if (!merged) out.push(change);
  }
  return out;
}

/** Recompute live positions, flagging records whose anchor text disappeared. */
function resolveRecords(records, docText) {
  return records.map((record) => {
    if (Array.isArray(record.ranges) && record.ranges.length > 0) {
      // Multi-range record (comment or revision): resolve every linked
      // position independently and mirror the primary one on top level.
      const ranges = record.ranges.map((range) => {
        const position = reanchor(range.anchor, docText);
        if (!position) return Object.assign({}, range, { lost: true });
        return Object.assign({}, range, { from: position.from, to: position.to, lost: false });
      });
      const primary = ranges[0];
      return Object.assign({}, record, {
        ranges: ranges,
        from: primary.from,
        to: primary.to,
        quote: primary.quote,
        anchor: primary.anchor,
        lost: ranges.every((range) => range.lost),
      });
    }
    const position = reanchor(record.anchor, docText);
    if (!position) return Object.assign({}, record, { lost: true });
    return Object.assign({}, record, { from: position.from, to: position.to, lost: false });
  });
}

/* ---- multi-range comments ---------------------------------------------- */

/**
 * Ensure a stored comment carries a `ranges` array. Legacy comments persisted
 * a single span at the top level; wrap it as the primary range in place.
 */
function normalizeComment(comment) {
  if (Array.isArray(comment.ranges) && comment.ranges.length > 0) return comment;
  comment.ranges = [
    {
      from: comment.from,
      to: comment.to,
      quote: comment.quote,
      anchor: comment.anchor,
      lost: !!comment.lost,
    },
  ];
  return comment;
}

/**
 * Resolve every linked position of a comment against the live document.
 * The primary range (ranges[0]) is mirrored onto from/to/quote/anchor, and
 * the comment counts as lost only when all of its ranges are lost. Legacy
 * single-range comments are normalized (as copies) before resolving.
 */
function resolveComments(comments, docText) {
  return resolveRecords(
    comments.map((comment) =>
      Array.isArray(comment.ranges) && comment.ranges.length > 0
        ? comment
        : Object.assign({}, comment, {
            ranges: [
              {
                from: comment.from,
                to: comment.to,
                quote: comment.quote,
                anchor: comment.anchor,
                lost: !!comment.lost,
              },
            ],
          })
    ),
    docText
  );
}

/** Append a linked position to a stored record (comment or revision). */
function appendCommentRange(record, from, to, docText) {
  normalizeComment(record);
  // In-document insertions (the Word-style model) mark real text already in
  // the note, including every linked position appended through the panel.
  // Only legacy suggestions kept outside the document are zero-width points.
  const spanInDoc = record.kind !== "insert" || !!record.inDoc;
  const a = clamp(Math.min(from, to), 0, docText.length);
  const b = clamp(Math.max(from, to), 0, docText.length);
  const duplicate = record.ranges.some((range) => range.from === a && range.to === b);
  if (!duplicate) {
    record.ranges.push({
      from: a,
      to: b,
      quote: spanInDoc ? docText.slice(a, b) : "",
      anchor: makeAnchor(docText, a, b, spanInDoc),
      lost: false,
    });
  }
  const primary = record.ranges[0];
  record.from = primary.from;
  record.to = primary.to;
  record.quote = primary.quote;
  record.lost = record.ranges.every((range) => range.lost);
  return record;
}

function rangeOverlapsSpan(range, start, end) {
  const a = Math.min(range.from, range.to);
  const b = Math.max(range.from, range.to);
  return end > start ? a < end && b > start : a <= start && b >= start;
}

/**
 * Drop the ranges of a stored comment that overlap [start, end). Returns the
 * number of removed ranges; the caller deletes the comment when none remain.
 */
function pruneCommentRanges(comment, start, end) {
  normalizeComment(comment);
  const before = comment.ranges.length;
  comment.ranges = comment.ranges.filter((range) => !rangeOverlapsSpan(range, start, end));
  const removed = before - comment.ranges.length;
  if (comment.ranges.length === 0) return removed;
  const primary = comment.ranges[0];
  comment.from = primary.from;
  comment.to = primary.to;
  comment.quote = primary.quote;
  comment.lost = comment.ranges.every((range) => range.lost);
  return removed;
}

/* ---- linked live positions --------------------------------------------- */

/** Ranges of a record; legacy single-span records count as one range. */
function recordRanges(record) {
  if (Array.isArray(record.ranges) && record.ranges.length > 0) return record.ranges;
  return [{ from: record.from, to: record.to, quote: record.quote, lost: !!record.lost }];
}

/** How many linked positions are still locatable in the document. */
function liveRangeCount(ranges) {
  let count = 0;
  for (const range of ranges) {
    if (!range.lost) count += 1;
  }
  return count;
}

/**
 * Index of the next live position, walking `ranges` from `from` in `delta`
 * steps (1 = next, -1 = previous) and wrapping around. Lost positions are
 * skipped so navigation never lands on a dead link; -1 means "none".
 */
function nextLiveRangeIndex(ranges, from, delta) {
  const total = ranges.length;
  if (total === 0) return -1;
  const step = delta < 0 ? -1 : 1;
  const start = Number.isInteger(from) ? ((from % total) + total) % total : 0;
  for (let hop = 1; hop <= total; hop += 1) {
    const index = ((start + step * hop) % total + total) % total;
    if (!ranges[index].lost) return index;
  }
  return -1;
}

/**
 * Re-anchor one stored record against `docText` **in place**, mirroring the
 * primary range on the top-level fields. Unlike resolveRecords() this keeps
 * object identity, so decorations, panel cards and caches can keep holding
 * the same record instead of allocating a copy on every render.
 */
function refreshRecord(record, docText) {
  normalizeComment(record);
  let live = 0;
  for (const range of record.ranges) {
    const position = reanchor(range.anchor, docText);
    if (!position) {
      range.lost = true;
      continue;
    }
    range.from = position.from;
    range.to = position.to;
    range.lost = false;
    live += 1;
  }
  const primary = record.ranges[0];
  record.from = primary.from;
  record.to = primary.to;
  record.quote = primary.quote;
  record.lost = live === 0;
  return record;
}

/** refreshRecord() over a list, in place. */
function refreshRecords(records, docText) {
  for (const record of records) refreshRecord(record, docText);
  return records;
}

/** Pick the pending change containing the cursor, else the nearest one. */
function nextPendingChange(changes, position) {
  const pending = changes.filter((change) => change.status === "pending" && !change.lost);
  if (pending.length === 0) return null;
  const containing = pending.filter((change) =>
    Array.isArray(change.ranges)
      ? change.ranges.some((range) => position >= range.from && position <= range.to)
      : position >= change.from && position <= change.to
  );
  const pool = containing.length > 0 ? containing : pending;
  const distance = (change) => Math.max(change.from - position, position - change.to, 0);
  return pool.reduce((best, change) => (distance(change) < distance(best) ? change : best), pool[0]);
}

function formatTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso || "";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

const ReviewCore = {
  ANCHOR_RADIUS,
  clamp,
  uid,
  makeAnchor,
  reanchor,
  mapOffset,
  editForChange,
  editsForChange,
  editsForRecord,
  applyPlainTextEdit,
  rebaseRecords,
  changesFromTransaction,
  mergeInsertInto,
  mergeDeleteInto,
  mergeAdjacentChange,
  compactChanges,
  resolveRecords,
  normalizeComment,
  resolveComments,
  appendCommentRange,
  pruneCommentRanges,
  recordRanges,
  liveRangeCount,
  nextLiveRangeIndex,
  refreshRecord,
  refreshRecords,
  nextPendingChange,
  formatTime,
};
/* ===== REVIEW_CORE_END ===== */

if (typeof module !== "undefined" && module.exports) {
  module.exports = ReviewCore;
}
