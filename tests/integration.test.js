"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("module");
const ReviewCore = require("../src/core.js");

/* ---- minimal Obsidian + DOM stubs ------------------------------------- */

class TextDoc {
  constructor(text) {
    this.text = text;
  }
  toString() {
    return this.text;
  }
  get length() {
    return this.text.length;
  }
  sliceString(from, to) {
    return this.text.slice(from, to);
  }
}

class CMView {
  constructor(text) {
    this.state = {
      doc: new TextDoc(text),
      selection: { main: { head: 0, from: 0, to: 0, empty: true } },
    };
    this.dom = { classList: { toggle() {} } };
    this.hasFocus = true;
    this.scrollDOM = {
      addEventListener() {},
      removeEventListener() {},
    };
  }
  dispatch(spec) {
    if (spec.changes) {
      const { from, to, insert } = spec.changes;
      const doc = this.state.doc;
      doc.text = doc.text.slice(0, from) + insert + doc.text.slice(to);
    }
    if (spec.selection) this.state.selection.main.head = spec.selection.anchor;
  }
  coordsAtPos(pos) {
    return { left: 100, right: 100, top: 40, bottom: 60 };
  }
  focus() {}
}

class FakeStateEffect {
  static define() {
    return new FakeStateEffect();
  }
  of(value) {
    const type = this;
    return {
      is: (other) => other === type,
      value: value,
    };
  }
}

class WidgetType {
  eq() {
    return false;
  }
  toDOM() {
    return null;
  }
  ignoreEvent() {
    return true;
  }
}

const Decoration = {
  none: { ranges: [] },
  widget(value) {
    return { widget: value };
  },
  mark(value) {
    return { mark: value };
  },
  set(ranges) {
    return { ranges: ranges };
  },
};

const obsidianStub = {
  Plugin: class {
    constructor(app) {
      this.app = app;
      this.commands = {};
      this.extensions = [];
      this.events = [];
      this.cleanups = [];
      this._data = null;
    }
    async loadData() {
      return this._data;
    }
    async saveData(data) {
      this._data = JSON.parse(JSON.stringify(data));
    }
    addCommand(command) {
      this.commands[command.id] = command;
    }
    registerEditorExtension(extension) {
      this.extensions.push(extension);
    }
    registerView(type, factory) {
      this.views = this.views || {};
      this.views[type] = factory;
    }
    addStatusBarItem() {
      return {
        setText(text) { this.text = text; },
        classList: { add() {} },
        addEventListener() {},
      };
    }
    registerEvent(event) {
      this.events.push(event);
    }
    register(fn) {
      this.cleanups.push(fn);
    }
  },
  PluginSettingTab: class {},
  Setting: class {
    setName() { return this; }
    setDesc() { return this; }
    addToggle() { return this; }
    addText() { return this; }
    addButton() { return this; }
  },
  Notice: class {
    constructor(message) {
      notices.push(message);
    }
  },
  Menu: class {
    constructor() {
      this.items = [];
      this.shownWith = null;
      menus.push(this);
    }
    addItem(fill) {
      const item = {
        setTitle(title) { this.title = title; return this; },
        setChecked(checked) { this.checked = checked; return this; },
        onClick(handler) { this.handler = handler; return this; },
      };
      fill(item);
      this.items.push(item);
      return this;
    }
    showAtMouseEvent(event) {
      this.shownWith = event;
    }
  },
  Modal: class {
    constructor(app) {
      this.app = app;
      this.contentEl = global.document.createElement("div");
    }
    open() {
      this.onOpen();
    }
    close() {
      this.onClose();
    }
  },
  ItemView: class {},
  MarkdownView: class {},
  EditorState: { transactionFilter: { of: (fn) => fn } },
  EditorView: {
    decorations: { from: (field) => field },
    updateListener: { of: (fn) => ({ update: fn }) },
    scrollIntoView: () => ({}),
  },
  StateField: { define: (spec) => ({ spec }) },
  StateEffect: FakeStateEffect,
  Decoration,
  WidgetType,
  Transaction: { userEvent: { of: (value) => ({ userEvent: value }) } },
};

const notices = [];

/** In-memory Vault adapter used to prove shard I/O and lifecycle behavior. */
class FakeShardStorage {
  constructor() {
    this.files = new Map();
    this.directories = new Set();
    this.reads = [];
    this.writes = [];
    this.renames = [];
    this.removes = [];
    this.failWriteOnce = new Set();
    this.failWrite = new Set();
  }

  normalize(path) {
    return String(path || "").replace(/\\/g, "/").replace(/^\/+/, "");
  }

  async exists(path) {
    return this.files.has(this.normalize(path));
  }

  async read(path) {
    const key = this.normalize(path);
    this.reads.push(key);
    if (!this.files.has(key)) throw new Error("ENOENT: " + key);
    return this.files.get(key);
  }

  async write(path, value) {
    const key = this.normalize(path);
    if (this.failWrite.has(key) || this.failWriteOnce.delete(key)) {
      throw new Error("simulated write failure: " + key);
    }
    this.writes.push(key);
    this.files.set(key, String(value));
    return true;
  }

  async mkdir(path) {
    this.directories.add(this.normalize(path));
    return true;
  }

  async rename(from, to) {
    const oldKey = this.normalize(from);
    const newKey = this.normalize(to);
    if (this.failWrite.has(newKey) || this.failWriteOnce.delete(newKey)) {
      throw new Error("simulated rename failure: " + newKey);
    }
    if (!this.files.has(oldKey)) throw new Error("ENOENT: " + oldKey);
    this.files.set(newKey, this.files.get(oldKey));
    this.files.delete(oldKey);
    this.renames.push([oldKey, newKey]);
    return true;
  }

  async remove(path) {
    const key = this.normalize(path);
    this.removes.push(key);
    this.files.delete(key);
    return true;
  }

  async list(path) {
    const prefix = this.normalize(path).replace(/\/?$/, "/");
    return [...this.files.keys()].filter((key) => key.startsWith(prefix));
  }

  writesFor(path) {
    return this.writes.filter((item) => item === this.normalize(path)).length;
  }
}
const menus = [];

global.document = {
  createElement(tag) {
    const node = {
      tagName: tag,
      className: "",
      textContent: "",
      title: "",
      style: {},
      children: [],
      _listeners: {},
      classList: { add() {}, remove() {}, toggle() {} },
      addClass() {},
      removeClass() {},
      setAttribute(key, value) { node[key] = value; },
      appendChild(child) { node.children.push(child); return child; },
      addEventListener(type, fn) {
        (node._listeners[type] = node._listeners[type] || []).push(fn);
      },
      removeEventListener() {},
      dispatch(type, event) {
        for (const fn of node._listeners[type] || []) fn(event || {});
      },
      focus() {},
      scrollIntoView() {},
      querySelector() { return null; },
      removeChild(child) { node.children = node.children.filter((item) => item !== child); },
      remove() {},
      contains(target) {
        if (!target) return false;
        if (target === node) return true;
        return node.children.some(
          (child) => (typeof child.contains === "function" ? child.contains(target) : child === target)
        );
      },
    };
    Object.defineProperty(node, "firstChild", {
      get() { return node.children[0] || null; },
    });
    return node;
  },
};
global.document.body = global.document.createElement("body");
global.window = { innerWidth: 1400, innerHeight: 900 };

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "obsidian") return obsidianStub;
  return originalLoad.call(this, request, parent, isMain);
};
const ReviewPlugin = require("../main.js");
Module._load = originalLoad;

function makeHarness(initialText) {
  const cm = new CMView(initialText);
  const view = { file: { path: "test.md", basename: "test" }, editor: { cm } };
  const leaf = { view };
  const reviewLeaf = { containerEl: { getClientRects: () => [{}] } };
  const handlers = {};
  const vaultHandlers = {};
  const storage = new FakeShardStorage();
  const app = {
    workspace: {
      getActiveViewOfType: () => view,
      getLeavesOfType: (type) =>
        type === "markdown" ? [leaf] : type === "review-assistant-list" ? [reviewLeaf] : [],
      getLeftLeaf: () => ({ setViewState() {} }),
      getRightLeaf: () => null,
      revealLeaf() {},
      on(name, handler) {
        handlers[name] = handler;
      },
    },
    vault: {
      adapter: storage,
      on(name, handler) {
        vaultHandlers[name] = handler;
      },
    },
    reviewStorage: storage,
  };
  return { cm, view, app, handlers, vaultHandlers, storage, leaf, reviewLeaf };
}

/** Minimal ChangeSet: iterChanges + mapPos for the spans a test produces. */
class FakeChangeSet {
  constructor(spans) {
    this.spans = spans;
  }

  iterChanges(cb) {
    let delta = 0;
    for (const span of this.spans) {
      const fromB = span.fromA + delta;
      const toB = fromB + span.text.length;
      cb(span.fromA, span.toA, fromB, toB, {
        length: span.text.length,
        toString: () => span.text,
      });
      delta += span.text.length - (span.toA - span.fromA);
    }
  }

  mapPos(pos, assoc) {
    let offset = 0;
    for (const span of this.spans) {
      const removed = span.toA - span.fromA;
      const added = span.text.length;
      if (pos < span.fromA) break;
      if (pos > span.toA) {
        offset += added - removed;
        continue;
      }
      if (removed === 0 && pos === span.fromA) {
        return offset + span.fromA + (assoc > 0 ? added : 0);
      }
      if (pos === span.toA) return offset + span.fromA + (assoc > 0 ? added : 0);
      return offset + span.fromA + (assoc < 0 ? 0 : added);
    }
    return pos + offset;
  }
}

/**
 * Runs one user edit through the plugin exactly like CodeMirror would: ask the
 * filter, and when it lets the transaction through, apply it to the fake
 * document and deliver the update to the plugin.
 */
function applyUserEdit(
  plugin,
  cm,
  { from, to = from, text = "", userEvent = "input.type", caret = from }
) {
  const before = cm.state.doc.text;
  const changes = new FakeChangeSet([{ fromA: from, toA: to, text: text }]);
  const transaction = {
    docChanged: true,
    startState: { doc: new TextDoc(before), selection: { main: { head: caret } } },
    changes: changes,
    annotation: (key) => (key === obsidianStub.Transaction.userEvent ? userEvent : undefined),
    isUserEvent: (name) => name === userEvent,
  };
  const result = plugin.filterTransaction(transaction);
  if (result !== transaction) {
    // A filter may cancel the document edit but still move the caret (a
    // tracked Backspace on a line break does exactly that). CodeMirror applies
    // the returned selection-only spec immediately; mirror it here.
    const anchor = result && result.selection && result.selection.anchor;
    if (Number.isInteger(anchor)) {
      cm.state.selection.main = { head: anchor, from: anchor, to: anchor, empty: true };
    }
    return { applied: false, result, caret: cm.state.selection.main.head };
  }

  cm.state.doc.text = before.slice(0, from) + text + before.slice(to);
  const nextCaret = transaction.selection ? transaction.selection.anchor : from + text.length;
  cm.state.selection.main = { head: nextCaret, from: nextCaret, to: nextCaret, empty: true };
  plugin.onEditorUpdate({
    view: cm,
    docChanged: true,
    selectionSet: true,
    focusChanged: false,
    changes: changes,
    startState: transaction.startState,
    state: cm.state,
    transactions: [transaction],
  });
  return { applied: true, result };
}

function canType(plugin, cm, at, inserted) {
  const before = cm.state.doc.text;
  const transaction = {
    docChanged: true,
    startState: { doc: new TextDoc(before), selection: { main: { head: at } } },
    changes: new FakeChangeSet([{ fromA: at, toA: at, text: inserted }]),
    annotation: (key) => (key === obsidianStub.Transaction.userEvent ? "input.type" : undefined),
    isUserEvent: (name) => name === "input.type",
  };
  return plugin.filterTransaction(transaction) === transaction;
}

/** Type at `at`, letting CodeMirror apply the change. */
function typeText(plugin, cm, at, inserted) {
  return applyUserEdit(plugin, cm, { from: at, text: inserted });
}

function typingTransaction(plugin, from, inserted) {
  const before = plugin.activeContext().cm.state.doc.toString();
  return {
    docChanged: true,
    startState: { doc: new TextDoc(before) },
    changes: {
      iterChanges(cb) {
        cb(from, from, from, from, { length: inserted.length, toString: () => inserted });
      },
    },
    annotation: (key) => (key === obsidianStub.Transaction.userEvent ? "input" : undefined),
  };
}

function deletionTransaction(plugin, from, to) {
  const before = plugin.activeContext().cm.state.doc.toString();
  return {
    docChanged: true,
    startState: { doc: new TextDoc(before) },
    changes: {
      iterChanges(cb) {
        cb(from, to, from, to, { length: 0, toString: () => "" });
      },
    },
    annotation: (key) => (key === obsidianStub.Transaction.userEvent ? "delete" : undefined),
  };
}

/**
 * Same as applyUserEdit, but reports the resulting transaction so tests can
 * emulate the transaction a filter substituted for a partially-covered edit.
 */
function applyUserEditExpect(
  plugin,
  cm,
  { from, to = from, text = "", userEvent = "input.type", caret = from }
) {
  const before = cm.state.doc.text;
  const changes = new FakeChangeSet([{ fromA: from, toA: to, text: text }]);
  const transaction = {
    docChanged: true,
    startState: { doc: new TextDoc(before), selection: { main: { head: caret } } },
    changes: changes,
    annotation: (key) => (key === obsidianStub.Transaction.userEvent ? userEvent : undefined),
    isUserEvent: (name) => name === userEvent,
  };
  const result = plugin.filterTransaction(transaction);
  return { applied: result === transaction, result: result === transaction ? transaction : result };
}

function applyResult(plugin, cm, result, spans) {
  if (!result) return;
  const changes = new FakeChangeSet(spans || []);
  const before = cm.state.doc.text;
  let after = before;
  changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    after = after.slice(0, fromB) + inserted.toString() + after.slice(toB);
  });
  cm.state.doc.text = after;
  plugin.onEditorUpdate({
    view: cm,
    docChanged: true,
    selectionSet: true,
    focusChanged: false,
    changes,
    startState: { doc: new TextDoc(before) },
    state: cm.state,
    transactions: [{
      annotation: (key) => (key === obsidianStub.Transaction.userEvent ? "input" : undefined),
    }],
  });
}

function deletionTransactionWithCaret(plugin, from, to, head) {
  const tx = deletionTransaction(plugin, from, to);
  tx.startState.selection = { main: { head: head } };
  return tx;
}

/* ---- production regression matrix: view context, cross-line, undo ----- */

test("tracking filters the view that produced the transaction, not a different active leaf", async () => {
  const { app } = makeHarness("alpha");
  app.workspace.getActiveViewOfType = () => null;
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  const transaction = typingTransaction(plugin, 5, "!");
  transaction.startState.doc = new TextDoc("alpha");
  const result = plugin.filterTransaction(transaction);
  assert.equal(result.docChanged, true, "tracking still works when no sidebar view is active");
});

test("tracking becomes available after the editor view exists", async () => {
  const { app } = makeHarness("alpha");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.supportsTracking = false;
  plugin.ensureTrackingAvailable();
  assert.equal(plugin.supportsTracking, true);
  assert.equal(plugin.trackingProblem, null);
});

test("tracking availability is reflected in the panel and status bar", async () => {
  const { app, leaf } = makeHarness("alpha");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  const originalFilter = obsidianStub.EditorState.transactionFilter;
  try {
    obsidianStub.EditorState.transactionFilter = null;
    plugin.supportsTracking = false;
    const listView = renderListView(plugin, leaf);
    plugin.listView = listView;
    const panelText = nodeText(listView.contentEl);
    assert.ok(panelText.includes("跟踪不可用"), "panel must expose the missing capability");
    assert.ok(!panelText.includes("跟踪中"), "panel must not claim tracking is active");
    plugin.updateStatusBar();
    assert.ok(plugin.statusBarEl.text.includes("跟踪不可用"), "status bar must match the panel");
  } finally {
    obsidianStub.EditorState.transactionFilter = originalFilter;
  }
});

test("consecutive virtual deletions are one undo action", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  plugin.filterTransaction(deletionTransaction(plugin, 10, 11));
  plugin.filterTransaction(deletionTransaction(plugin, 9, 10));
  assert.equal(plugin.store.document("test.md").changes.length, 1);
  assert.equal(plugin.suggestionHistory.length, 1, "one Backspace run is one ledger action");
  const result = plugin.filterTransaction(undoTransaction(cm));
  assert.deepEqual(result, {}, "the whole run is taken back together");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
});

test("virtual deletion undo has a dedicated key handler", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete" });
  assert.equal(plugin.store.document("test.md").changes.length, 1);
  const handled = plugin.handleUndoKey(cm);
  assert.equal(handled, true, "the plugin owns this undo step");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.equal(cm.state.doc.toString(), "hello world");
});

test("native undo recreates an insertion that had been fully removed", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "XYZ");
  applyUserEdit(plugin, cm, { from: 7, to: 8, userEvent: "delete.backward", caret: 8 });
  applyUserEdit(plugin, cm, { from: 6, to: 7, userEvent: "delete.backward", caret: 7 });
  applyUserEdit(plugin, cm, { from: 5, to: 6, userEvent: "delete.backward", caret: 6 });
  assert.equal(cm.state.doc.toString(), "hello world");
  assert.equal(plugin.store.document("test.md").changes.length, 0);

  // The insertion record was necessarily removed when the last character was
  // deleted. Undo must recreate it, not restore unmarked plain text.
  applyUserEdit(plugin, cm, {
    from: 5, to: 5, text: "XYZ", userEvent: "undo", caret: 8,
  });
  assert.equal(cm.state.doc.toString(), "helloXYZ world");
  const inserts = plugin.store.document("test.md").changes.filter((item) => item.kind === "insert");
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].text, "XYZ");
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [{ from: 5, to: 8 }]);
});

test("native undo restores the insertion mark after real removal", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "XYZ");
  applyUserEdit(plugin, cm, { from: 7, to: 8, userEvent: "delete.backward", caret: 8 });
  assert.equal(cm.state.doc.toString(), "helloXY world");
  assert.equal(plugin.store.document("test.md").changes[0].text, "XY");

  // Native undo puts the deleted character back. Since tracking is active it
  // must join the insertion suggestion instead of becoming unmarked text.
  const undone = applyUserEdit(plugin, cm, {
    from: 7, to: 7, text: "Z", userEvent: "undo", caret: 7,
  });
  assert.equal(undone.applied, true);
  assert.equal(cm.state.doc.toString(), "helloXYZ world");
  const inserts = plugin.store.document("test.md").changes.filter((item) => item.kind === "insert");
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].text, "XYZ");
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [{ from: 5, to: 8 }]);
});

test("redo after a virtual-deletion undo never consumes another suggestion", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  plugin.filterTransaction(deletionTransaction(plugin, 6, 11));
  plugin.filterTransaction(deletionTransaction(plugin, 0, 1));
  assert.equal(plugin.suggestionHistory.length, 2);
  assert.deepEqual(plugin.filterTransaction(undoTransaction(cm)), {});
  assert.equal(plugin.store.document("test.md").changes.length, 1);
  const redo = redoTransaction(cm);
  assert.equal(plugin.filterTransaction(redo), redo, "redo must reach CodeMirror");
  assert.equal(plugin.suggestionHistory.length, 1, "redo must not consume the older action");
});

test("typing after a deletion suggestion makes native undo run first", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  plugin.filterTransaction(deletionTransaction(plugin, 6, 11));
  typeText(plugin, cm, 5, "X");
  const result = plugin.filterTransaction(undoTransaction(cm));
  assert.equal(result.docChanged, true, "newer typed text owns the next undo step");
  assert.equal(plugin.store.document("test.md").changes.filter((item) => item.kind === "delete").length, 1);
});

test("cross-line backspace strikes the line break and keeps the caret on the previous line", async () => {
  const { app, cm } = makeHarness("abc\ndef");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 3, "新增");

  const first = applyUserEdit(plugin, cm, {
    from: 5, to: 6, userEvent: "delete.backward", caret: 6,
  });
  assert.equal(first.applied, false, "the line break is kept in the note");
  assert.equal(cm.state.doc.toString(), "abc新增\ndef");
  assert.equal(first.caret, 5, "caret moves to the end of the previous line");
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [{ from: 3, to: 5 }]);
  assert.deepEqual(rangeInfo(plugin, cm).deletes, [{ from: 5, to: 6 }]);
});

test("deleting inserted text after a cross-line deletion leaves the strike on the newline", async () => {
  const { app, cm } = makeHarness("abc\ndef");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 3, "新增");

  applyUserEdit(plugin, cm, { from: 5, to: 6, userEvent: "delete.backward", caret: 6 });
  // The line break is virtual. The next Backspace must really remove the
  // inserted character, not retarget the old deletion onto that character.
  const second = applyUserEdit(plugin, cm, {
    from: 4, to: 5, userEvent: "delete.backward", caret: 5,
  });
  assert.equal(second.applied, true);
  assert.equal(cm.state.doc.toString(), "abc新\ndef");
  const third = applyUserEdit(plugin, cm, {
    from: 3, to: 4, userEvent: "delete.backward", caret: 4,
  });
  assert.equal(third.applied, true);
  assert.equal(cm.state.doc.toString(), "abc\ndef");

  const info = rangeInfo(plugin, cm);
  assert.deepEqual(info.inserts, [], "the whole insertion was really removed");
  assert.deepEqual(info.deletes, [{ from: 3, to: 4 }], "only the newline remains struck");
  const stored = plugin.store.document("test.md").changes;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, "delete");
  assert.equal(stored[0].text, "\n");
});

test("a struck line break has a visible newline widget", async () => {
  const { app, cm } = makeHarness("abc\ndef");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 3, to: 4, userEvent: "delete.backward", caret: 4 });

  const widgets = plugin.buildDecorations(cm, "test.md").ranges
    .map((range) => range.value.widget && range.value.widget.widget)
    .filter(Boolean);
  const marker = widgets.find((widget) => widget.toDOM().className === "rv-delete-newline");
  assert.ok(marker, "a newline deletion is not invisible");
  assert.equal(nodeText(marker.toDOM()), "↵");
});

test("undo does not consume an old deletion after a newer real edit", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "xyz");
  applyUserEdit(plugin, cm, { from: 9, to: 14, userEvent: "delete" });
  assert.equal(plugin.store.document("test.md").changes.filter((item) => item.kind === "delete").length, 1);

  // Remove the last inserted character for real. This is a native undo entry
  // newer than the virtual deletion, but it is not appended to suggestionHistory.
  const realEdit = applyUserEdit(plugin, cm, {
    from: 7, to: 8, userEvent: "delete.backward", caret: 8,
  });
  assert.equal(realEdit.applied, true);
  const result = plugin.filterTransaction(undoTransaction(cm));
  assert.equal(result.docChanged, true, "native undo must run first");
  assert.equal(
    plugin.store.document("test.md").changes.filter((item) => item.kind === "delete").length,
    1,
    "the older deletion suggestion is untouched"
  );
});

test("restoring inserted text with native undo does not shadow an older deletion", async () => {
  const { app, cm } = makeHarness("abc\ndef");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 3, "新增");
  applyUserEdit(plugin, cm, { from: 5, to: 6, userEvent: "delete.backward", caret: 6 });
  applyUserEdit(plugin, cm, { from: 4, to: 5, userEvent: "delete.backward", caret: 5 });
  applyUserEdit(plugin, cm, { from: 3, to: 4, userEvent: "delete.backward", caret: 4 });
  assert.equal(cm.state.doc.toString(), "abc\ndef");

  // Native undo restores the two inserted characters. That restoration is not
  // a new user action, so it must not hide the still-pending line-break undo.
  applyUserEdit(plugin, cm, {
    from: 3, to: 3, text: "新增", userEvent: "undo", caret: 5,
  });
  assert.equal(cm.state.doc.toString(), "abc新增\ndef");
  assert.equal(plugin.suggestionHistory.length, 2, "restoration must not add a new user action");
  assert.equal(plugin.suggestionHistory[plugin.suggestionHistory.length - 1].kind, "delete");
  // The fake editor still has a newer native deletion entry. Once CodeMirror
  // history has stepped back past it, the older virtual deletion is eligible.
  plugin.nativeEditDepth = 0;
  assert.equal(plugin.handleUndoKey(cm), true, "the older virtual deletion must be next");
  assert.deepEqual(plugin.store.document("test.md").changes.map((item) => item.kind), ["insert"]);
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [{ from: 3, to: 5 }]);
});

test("undo without an insertion action never marks baseline text", async () => {
  const { app, cm } = makeHarness("abc\ndef");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  // Obsidian may emit an undo transaction that recreates the whole baseline
  // after the native undo stack is exhausted. It is not a user insertion.
  applyUserEdit(plugin, cm, {
    from: 0, to: cm.state.doc.length, text: "abc\ndef", userEvent: "undo", caret: 0,
  });
  assert.equal(plugin.store.peek("test.md").changes.length, 0);
});
test("deleting a revision also forgets its pending undo action", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 8, to: 9, userEvent: "delete.backward", caret: 8 });
  const change = plugin.store.document("test.md").changes[0];
  assert.ok(change);
  assert.equal(plugin.suggestionHistory.length, 1);
  assert.equal(await plugin.deleteChange("test.md", change.id), true);
  assert.equal(plugin.suggestionHistory.length, 0, "a removed revision must not remain in undo history");
  const nativeUndo = undoTransaction(cm);
  assert.equal(plugin.filterTransaction(nativeUndo), nativeUndo, "undo falls back to native history");
  assert.equal(plugin.store.document("test.md").changes.length, 0, "undo must not resurrect the deleted revision");
  assert.equal(cm.state.doc.toString(), "hello world");
});

test("undo after a deletion suggestion consumes exactly that action", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete" });
  assert.equal(plugin.store.document("test.md").changes.length, 1);
  const result = plugin.filterTransaction(undoTransaction(cm));
  assert.deepEqual(result, {}, "delete suggestion is taken back");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.equal(cm.state.doc.toString(), "hello world");
});

/* ---- integration tests ------------------------------------------------- */

test("plugin loads with commands, extension, status bar and clean defaults", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  assert.equal(plugin.store.settings.enabled, true);
  assert.equal(plugin.store.settings.trackChanges, false);
  assert.equal(plugin.supportsTracking, true);
  assert.ok(!plugin.commands["toggle-review-view"]);
  assert.ok(plugin.commands["add-review-comment"]);
  assert.ok(plugin.commands["remove-review-comments"]);
  assert.ok(plugin.commands["accept-change-at-cursor"]);
  assert.equal(plugin.extensions[0].length, 3);
});

test("review panel is created in the left sidebar with no mode switch", async () => {
  const { app, leaf } = makeHarness("hello world");
  const states = [];
  app.workspace.getLeavesOfType = (type) => (type === "markdown" ? [leaf] : []);
  app.workspace.getLeftLeaf = () => ({ setViewState: (state) => states.push(state) });
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  assert.equal(states.length, 1);
  assert.equal(states[0].type, "review-assistant-list");
  assert.equal(states[0].active, false);
});

test("tracking suppresses typing, leaves note text untouched, and records an insertion", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  const typed = typeText(plugin, cm, 5, "!");
  assert.equal(typed.applied, true, "typing is no longer cancelled");
  // Word model: the text is written into the note and stays marked.
  assert.equal(cm.state.doc.toString(), "hello! world");

  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, "insert");
  assert.equal(changes[0].inDoc, true);
  assert.equal(changes[0].text, "!");
  assert.deepEqual({ from: changes[0].from, to: changes[0].to }, { from: 5, to: 6 });
  assert.equal(changes[0].author, "匿名审阅者");
  assert.ok(!Number.isNaN(Date.parse(changes[0].time)));
});

test("consecutive keystrokes extend one suggestion", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 6, "?");

  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1, "one suggestion for the whole run");
  assert.equal(changes[0].text, "!?");
  assert.deepEqual({ from: changes[0].from, to: changes[0].to }, { from: 5, to: 7 });
  assert.equal(cm.state.doc.toString(), "hello!? world");
});

test("tracking off and disabled setting let edits pass through unchanged", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const transaction = typingTransaction(plugin, 5, "!");
  assert.equal(plugin.filterTransaction(transaction), transaction);
  assert.equal(plugin.store.document("test.md").changes.length, 0);

  plugin.store.settings.trackChanges = true;
  plugin.store.settings.enabled = false;
  assert.equal(plugin.filterTransaction(transaction), transaction);
});

test("buildDecorations emits widgets/marks whenever the plugin is enabled", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");

  const active = plugin.buildDecorations(cm, "test.md");
  // Highlighted text plus its numbered badge, just like a deletion.
  assert.equal(active.ranges.length, 2);
  assert.equal(active.ranges[0].value.mark.class, "rv-insert");
  assert.ok(active.ranges[1].value.widget);

  plugin.store.settings.enabled = false;
  assert.equal(plugin.buildDecorations(cm, "test.md").ranges.length, 0);
});

test("an insertion is marked by a numbered badge instead of a plus", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "新增内容");

  const ranges = plugin.buildDecorations(cm, "test.md").ranges;
  const mark = ranges.find((range) => range.value.mark);
  assert.ok(mark, "suggestion highlighted in the note itself");
  assert.equal(mark.value.mark.class, "rv-insert");
  assert.deepEqual({ from: mark.from, to: mark.to }, { from: 5, to: 9 });

  const badge = ranges
    .filter((range) => range.value.widget)
    .map((range) => range.value.widget.widget)
    .find((widget) => widget.toDOM().className.indexOf("rv-badge-insert") >= 0);
  assert.ok(badge, "insertion carries a badge like a deletion does");
  assert.equal(nodeText(badge.toDOM()), "增1");
});

test("accepting an insertion keeps the text and only clears the marks", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  const id = plugin.store.document("test.md").changes[0].id;

  const applied = await plugin.applyChange("test.md", id, "accept");
  assert.equal(applied, true);
  assert.equal(cm.state.doc.toString(), "hello! world");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
});

test("rejecting an insertion deletes the text from the note", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "新增");

  const id = plugin.store.document("test.md").changes[0].id;
  assert.equal(cm.state.doc.toString(), "hello新增 world");

  const applied = await plugin.applyChange("test.md", id, "reject");
  assert.equal(applied, true);
  assert.equal(cm.state.doc.toString(), "hello world");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
});

test("backspacing inside a suggestion shrinks it instead of deleting the note", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "新增");

  // Backspace the last two characters of the suggestion.
  const first = applyUserEdit(plugin, cm, { from: 6, to: 7, userEvent: "delete" });
  assert.equal(first.applied, true, "editing your own suggestion is allowed");
  const second = applyUserEdit(plugin, cm, { from: 5, to: 6, userEvent: "delete" });
  assert.equal(second.applied, true);

  assert.equal(cm.state.doc.toString(), "hello world");
  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 0, "the whole suggestion went away");
});

test("deleting normal text still becomes a suggestion", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  const result = applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete" });
  assert.equal(result.applied, false, "the edit is cancelled");
  assert.equal(cm.state.doc.toString(), "hello world");
  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, "delete");
  assert.equal(changes[0].text, "world");
});

test("rejecting a deletion leaves the note text intact", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const pluginDoc = plugin.store.document("test.md");
  const anchor = ReviewCore.makeAnchor(cm.state.doc.toString(), 5, 11, true);
  const change = {
    id: "d1",
    kind: "delete",
    from: 5,
    to: 11,
    text: " world",
    author: "Alice",
    time: new Date().toISOString(),
    status: "pending",
    anchor,
    lost: false,
  };
  pluginDoc.changes.push(change);

  const applied = await plugin.applyChange("test.md", "d1", "reject");
  assert.equal(applied, true);
  assert.equal(cm.state.doc.toString(), "hello world");
  assert.equal(pluginDoc.changes.length, 0);
});

test("accepting a deletion removes the original text", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const pluginDoc = plugin.store.document("test.md");
  pluginDoc.changes.push({
    id: "d2",
    kind: "delete",
    from: 5,
    to: 11,
    text: " world",
    author: "Alice",
    time: new Date().toISOString(),
    status: "pending",
    anchor: ReviewCore.makeAnchor(cm.state.doc.toString(), 5, 11, true),
    lost: false,
  });

  await plugin.applyChange("test.md", "d2", "accept");
  assert.equal(cm.state.doc.toString(), "hello");
});

test("comments are stored with author, timestamp and quote", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 6, 11, "这里需要更准确的措辞");
  const comments = plugin.store.document("test.md").comments;
  assert.equal(comments.length, 1);
  assert.equal(comments[0].quote, "world");
  assert.equal(comments[0].text, "这里需要更准确的措辞");
  assert.ok(comments[0].time);
});

test("a revision whose anchor is lost cannot be auto-applied", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.document("test.md").changes.push({
    id: "lost1",
    kind: "insert",
    from: 5,
    to: 5,
    text: "!",
    author: "Alice",
    time: new Date().toISOString(),
    status: "pending",
    anchor: { offset: 0, text: "completely different text", relFrom: 0, relTo: 0 },
    lost: true,
  });

  const applied = await plugin.applyChange("test.md", "lost1", "accept");
  assert.equal(applied, false);
  assert.equal(cm.state.doc.toString(), "hello world");
  assert.equal(plugin.store.document("test.md").changes.length, 1);
});

test("editor context menu offers add and remove comment actions", async () => {
  const { app, handlers, view } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const items = [];
  const menu = {
    addItem(fill) {
      const item = {
        setTitle(value) { this.title = value; return this; },
        setIcon() { return this; },
        onClick(fn) { this.handler = fn; return this; },
      };
      fill(item);
      items.push(item);
    },
  };
  const editor = {
    posToOffset: (pos) => pos,
    getCursor: () => ({ from: 6, to: 11 }),
    getSelection: () => "world",
  };
  handlers["editor-menu"](menu, editor, view);
  assert.deepEqual(items.map((item) => item.title), ["添加批注", "去除批注"]);
  assert.equal(typeof items[0].handler, "function");
  assert.equal(typeof items[1].handler, "function");
});

test("consecutive deletions collapse into one suggestion and accept writes it once", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  plugin.filterTransaction(deletionTransaction(plugin, 10, 11));
  plugin.filterTransaction(deletionTransaction(plugin, 9, 10));
  plugin.filterTransaction(deletionTransaction(plugin, 8, 9));

  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, "delete");
  assert.equal(changes[0].text, "rld");
  assert.deepEqual({ from: changes[0].from, to: changes[0].to }, { from: 8, to: 11 });
  assert.equal(plugin.activeContext().cm.state.doc.toString(), "hello world");

  const applied = await plugin.applyChange("test.md", changes[0].id, "accept");
  assert.equal(applied, true);
  assert.equal(plugin.activeContext().cm.state.doc.toString(), "hello wo");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
});

test("remove comment action deletes overlapping comments only", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 0, 5, "前半句");
  await plugin.commitComment("test.md", 6, 11, "后半句");

  const removed = await plugin.removeCommentsInSelection("test.md", 6, 11);
  assert.equal(removed, 1);
  const comments = plugin.store.document("test.md").comments;
  assert.equal(comments.length, 1);
  assert.equal(comments[0].quote, "hello");
});

test("a stale lost flag does not block a still-locatable revision", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const text = "hello world";
  plugin.store.document("test.md").changes.push({
    id: "stale-1",
    kind: "insert",
    from: text.length,
    to: text.length,
    text: "X",
    author: "Tester",
    time: new Date().toISOString(),
    status: "pending",
    lost: true,
    anchor: ReviewCore.makeAnchor(text, text.length, text.length, false),
  });

  const applied = await plugin.applyChange("test.md", "stale-1", "accept");
  assert.equal(applied, true);
  assert.equal(plugin.activeContext().cm.state.doc.toString(), "hello worldX");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
});

test("repeated backspace extends one run and leaves the caret where it was", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  // The caret stays at the end of the struck run, so every Backspace targets
  // the same character: the plugin must walk the run further left instead of
  // duplicating the record or bouncing the caret around.
  assert.deepEqual(plugin.filterTransaction(deletionTransaction(plugin, 10, 11)), {});
  assert.deepEqual(plugin.filterTransaction(deletionTransaction(plugin, 10, 11)), {});

  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].text, "ld");
  assert.deepEqual({ from: changes[0].from, to: changes[0].to }, { from: 9, to: 11 });
});

test("compact command collapses historical single-character deletions", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const text = "hello world";
  const record = plugin.store.document("test.md");
  [[10, 11], [9, 10], [8, 9]].forEach((pair, i) => {
    record.changes.push({
      id: "old-" + i,
      kind: "delete",
      from: pair[0],
      to: pair[1],
      text: text.slice(pair[0], pair[1]),
      author: "Alice",
      time: new Date(Date.now() + i * 1000).toISOString(),
      status: "pending",
      lost: false,
      anchor: ReviewCore.makeAnchor(text, pair[0], pair[1], true),
    });
  });

  await plugin.commands["compact-revisions"].callback();

  assert.equal(record.changes.length, 1);
  assert.equal(record.changes[0].text, "rld");
  assert.deepEqual({ from: record.changes[0].from, to: record.changes[0].to }, { from: 8, to: 11 });
  assert.equal(plugin.activeContext().cm.state.doc.toString(), "hello world");
});

test("double click on one revision does not consume the next", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 11, "?");
  const id = plugin.store.document("test.md").changes[0].id;

  const [first, second] = await Promise.all([
    plugin.applyChange("test.md", id, "accept"),
    plugin.applyChange("test.md", id, "accept"),
  ]);

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(plugin.store.document("test.md").changes.length, 1);
  assert.equal(cm.state.doc.toString(), "hello! worl?d");
});

test("focus change to the review panel does not rebuild buttons mid-click", async () => {
  const { app, handlers, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  let renders = 0;
  plugin.listView = { contentEl: global.document.createElement("div"), render() { renders += 1; } };

  // Simulates the first mouse click: focus moves to the panel before `click`.
  handlers["active-leaf-change"]();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(renders, 0);
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.equal(cm.state.doc.toString(), "hello world");
});

test("panel re-render is deferred so a click handler completes first", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  let renders = 0;
  plugin.listView = { contentEl: global.document.createElement("div"), render() { renders += 1; } };
  plugin.refreshListView();
  assert.equal(renders, 0);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(renders, 1);
});

test("selection toolbar shows both actions only while the review panel is visible", async () => {
  const { app, cm, reviewLeaf, handlers } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();

  cm.state.selection.main = { head: 11, from: 6, to: 11, empty: false };
  plugin.onEditorUpdate({ view: cm, selectionSet: true, focusChanged: false, docChanged: false });
  assert.equal(plugin.selectionToolbar.visible, true);
  assert.equal(plugin.selectionToolbar.el.style.display, "flex");
  const labels = plugin.selectionToolbar.el.children.map((child) => child.textContent);
  assert.deepEqual(labels, ["添加批注", "去除批注"]);

  reviewLeaf.containerEl.getClientRects = () => [];
  plugin.onEditorUpdate({ view: cm, selectionSet: true, focusChanged: false, docChanged: false });
  assert.equal(plugin.selectionToolbar.visible, false);
  assert.equal(plugin.selectionToolbar.el.style.display, "none");

  reviewLeaf.containerEl.getClientRects = () => [{}];
  cm.state.selection.main = { head: 3, from: 3, to: 3, empty: true };
  plugin.onEditorUpdate({ view: cm, selectionSet: true, focusChanged: false, docChanged: false });
  assert.equal(plugin.selectionToolbar.visible, false);

  cm.hasFocus = false;
  cm.state.selection.main = { head: 11, from: 6, to: 11, empty: false };
  plugin.onEditorUpdate({ view: cm, selectionSet: false, focusChanged: true, docChanged: false });
  assert.equal(plugin.selectionToolbar.visible, false);
});

test("selection toolbar waits until the mouse button or Shift is released", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  cm.state.selection.main = { head: 11, from: 6, to: 11, empty: false };

  // Dragging with the mouse held down: no toolbar yet.
  plugin.pointerDown = true;
  plugin.onEditorUpdate({ view: cm, selectionSet: true, focusChanged: false, docChanged: false });
  assert.equal(plugin.selectionToolbar.visible, false);
  assert.equal(plugin.pendingToolbarView, cm);

  // Mouse released: the toolbar appears for the finished selection.
  plugin.pointerDown = false;
  plugin.flushPendingToolbar();
  assert.equal(plugin.selectionToolbar.visible, true);
  assert.equal(plugin.pendingToolbarView, null);

  // Shift-extended selection: no toolbar while Shift is held.
  plugin.shiftDown = true;
  plugin.onEditorUpdate({ view: cm, selectionSet: true, focusChanged: false, docChanged: false });
  assert.equal(plugin.selectionToolbar.visible, false);
  assert.equal(plugin.pendingToolbarView, cm);

  plugin.shiftDown = false;
  plugin.flushPendingToolbar();
  assert.equal(plugin.selectionToolbar.visible, true);
});

test("flushing a pending selection does not show the toolbar while the review panel is hidden", async () => {
  const { app, cm, reviewLeaf } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  reviewLeaf.containerEl.getClientRects = () => [];
  cm.state.selection.main = { head: 11, from: 6, to: 11, empty: false };

  // A drag is in progress, so onEditorUpdate defers the toolbar until mouseup.
  plugin.pointerDown = true;
  plugin.onEditorUpdate({ view: cm, selectionSet: true, focusChanged: false, docChanged: false });
  assert.equal(plugin.selectionToolbar.visible, false);

  // Mouseup flushes the pending selection without an intervening editor update.
  plugin.pointerDown = false;
  plugin.flushPendingToolbar();
  assert.equal(plugin.selectionToolbar.visible, false);
  assert.equal(plugin.selectionToolbar.el, null, "a hidden panel must not create the toolbar DOM");
});

test("pressing the floating toolbar buttons does not hide or break them", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  cm.state.selection.main = { head: 11, from: 6, to: 11, empty: false };
  plugin.onEditorUpdate({ view: cm, selectionSet: true, focusChanged: false, docChanged: false });
  assert.equal(plugin.selectionToolbar.visible, true);

  // A press on the "添加批注" button itself must not hide the toolbar,
  // otherwise the browser cancels the pending click and the button never fires.
  const buttonEl = plugin.selectionToolbar.el.children[0];
  plugin.onGestureDown({ target: buttonEl });
  assert.equal(plugin.selectionToolbar.visible, true);
  assert.equal(plugin.pointerDown, false);
  plugin.onGestureUp({ target: buttonEl });
  assert.equal(plugin.selectionToolbar.visible, true);

  // A press in the editor still hides it and arms the gesture.
  plugin.onGestureDown({ target: global.document.body });
  assert.equal(plugin.pointerDown, true);
  assert.equal(plugin.selectionToolbar.visible, false);
  plugin.onGestureUp({ target: global.document.body });
  assert.equal(plugin.pointerDown, false);
});

test("committing a comment opens the review panel", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  let opened = 0;
  plugin.openReviewList = async () => {
    opened += 1;
  };
  await plugin.commitComment("test.md", 6, 11, "needs wording");
  assert.equal(opened, 1);
  assert.equal(plugin.store.document("test.md").comments.length, 1);
});

test("selection toolbar buttons use the current selection", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  cm.state.selection.main = { head: 11, from: 6, to: 11, empty: false };
  plugin.onEditorUpdate({ view: cm, selectionSet: true, focusChanged: false, docChanged: false });

  const calls = [];
  plugin.openCommentModal = (...args) => { calls.push(["add", ...args]); };
  plugin.removeCommentsInSelection = async (...args) => { calls.push(["remove", ...args]); return 1; };
  const event = { stopPropagation() {}, preventDefault() {} };
  plugin.selectionToolbar.el.children[0].dispatch("click", event);
  plugin.selectionToolbar.el.children[1].dispatch("click", event);

  assert.deepEqual(calls, [
    ["add", "test.md", 6, 11, "world"],
    ["remove", "test.md", 6, 11],
  ]);
});

function nodeText(node) {
  let out = typeof node.textContent === "string" ? node.textContent : "";
  for (const child of node.children || []) out += nodeText(child);
  return out;
}

function pushTrackedDeleteChange(plugin, docText, from, to, text, id) {
  const anchor = ReviewCore.makeAnchor(docText, from, to, true);
  plugin.store.document("test.md").changes.push({
    id: id,
    kind: "delete",
    num: 1,
    from,
    to,
    text,
    quote: text,
    author: "Alice",
    time: new Date().toISOString(),
    status: "pending",
    lost: false,
    anchor,
    ranges: [{ from, to, quote: text, anchor, lost: false }],
  });
}
function pushDeleteChange(plugin, from, to, text, id) {
  plugin.store.document("test.md").changes.push({
    id: id,
    kind: "delete",
    from: from,
    to: to,
    text: text,
    author: "Alice",
    time: new Date().toISOString(),
    status: "pending",
    lost: false,
    anchor: ReviewCore.makeAnchor("hello world", from, to, true),
  });
}

test("delete revisions and range comments show numbered badges that reveal the panel item", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  pushDeleteChange(plugin, 6, 11, "world", "d1");
  await plugin.commitComment("test.md", 0, 5, "开头写得不错");
  const commentId = plugin.store.document("test.md").comments[0].id;

  const badges = plugin
    .buildDecorations(cm, "test.md")
    .ranges.filter((range) => range.value.widget)
    .map((range) => range.value.widget.widget)
    .filter((widget) => nodeText(widget.toDOM()) && widget.toDOM().className.indexOf("rv-badge") >= 0);

  assert.equal(badges.length, 2);
  const deleteBadge = badges.find((widget) => widget.toDOM().className.indexOf("rv-badge-delete") >= 0);
  const commentBadge = badges.find((widget) => widget.toDOM().className.indexOf("rv-badge-comment") >= 0);
  assert.ok(deleteBadge && commentBadge);
  assert.equal(nodeText(deleteBadge.toDOM()), "删1");
  assert.equal(nodeText(commentBadge.toDOM()), "注1");
  assert.equal(deleteBadge.toDOM()["data-review-id"], "d1");

  const revealed = [];
  plugin.revealReviewItem = (id) => revealed.push(id);
  const event = { preventDefault() {}, stopPropagation() {} };
  deleteBadge.toDOM().dispatch("click", event);
  commentBadge.toDOM().dispatch("click", event);
  assert.deepEqual(revealed, ["d1", commentId]);
});

test("jumpTo reveals the document leaf and moves the caret to the record", async () => {
  const { app, cm, leaf } = makeHarness("hello world");
  const revealed = [];
  app.workspace.revealLeaf = (target) => {
    if (target === leaf) revealed.push(target);
  };
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 6, 11, "这里需要更准确的措辞");
  const id = plugin.store.document("test.md").comments[0].id;

  plugin.jumpTo("test.md", id);
  assert.deepEqual(revealed, [leaf]);
  assert.equal(cm.state.selection.main.head, 6);
  assert.equal(plugin.focusedId, id);
});

test("revealReviewItem opens the panel and highlights the item", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 6, 11, "needs wording");
  const id = plugin.store.document("test.md").comments[0].id;
  let opened = 0;
  plugin.openReviewList = async () => {
    opened += 1;
  };

  await plugin.revealReviewItem(id);
  assert.equal(opened, 1);
  assert.equal(plugin.focusedId, id);
});

test("panel cards show numbers that match the document badges", async () => {
  const { app, leaf } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  pushDeleteChange(plugin, 6, 11, "world", "d1");
  await plugin.commitComment("test.md", 0, 5, "批注内容");

  const listView = plugin.views["review-assistant-list"](leaf);
  listView.contentEl = global.document.createElement("div");
  listView.render();
  const text = nodeText(listView.contentEl);

  assert.ok(text.indexOf("批注 1") >= 0);
  assert.ok(text.indexOf("删除 1") >= 0);
});

/* ---- multi-range comments ---------------------------------------------- */

async function makeTwoPositionComment(plugin) {
  await plugin.commitComment("test.md", 0, 5, "两处关联的批注");
  const stored = plugin.store.document("test.md").comments[0];
  ReviewCore.appendCommentRange(stored, 6, 11, "hello world");
  return stored;
}

test("one comment linked to two positions marks both places with the same badge", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const stored = await makeTwoPositionComment(plugin);

  const ranges = plugin.buildDecorations(cm, "test.md").ranges;
  const marks = ranges.filter(
    (range) => range.value.mark && range.value.mark.class === "rv-comment"
  );
  assert.equal(marks.length, 2);
  marks.forEach((range) =>
    assert.equal(range.value.mark.attributes["data-review-id"], stored.id)
  );

  const badges = ranges
    .filter(
      (range) =>
        range.value.widget &&
        range.value.widget.widget.toDOM().className.indexOf("rv-badge-comment") >= 0
    )
    .map((range) => range.value.widget.widget);
  // Both places carry the same record number plus a "k/n" marker that says
  // how many places share one comment.
  assert.equal(badges.length, 2);
  assert.deepEqual(badges.map((widget) => nodeText(widget.toDOM())), ["注11/2", "注12/2"]);

  // Clicking the marker jumps to the next linked position.
  const marker = badges[0].toDOM().children[1];
  assert.ok(marker.className.indexOf("rv-badge-link") >= 0);
  marker.dispatch("click", { preventDefault() {}, stopPropagation() {} });
  assert.equal(plugin.rangeCursor[stored.id], 1);
  assert.equal(cm.state.selection.main.head, stored.ranges[1].from);
});

test("appendCommentRange stores the linked position and refreshes editors", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 0, 5, "第一处");

  const applied = await plugin.appendCommentRange(
    "test.md",
    plugin.store.document("test.md").comments[0].id,
    6,
    11
  );
  assert.equal(applied, true);
  const stored = plugin.store.document("test.md").comments[0];
  assert.equal(stored.ranges.length, 2);
  assert.equal(stored.ranges[1].quote, "world");

  const marks = plugin
    .buildDecorations(cm, "test.md")
    .ranges.filter((range) => range.value.mark && range.value.mark.class === "rv-comment");
  assert.equal(marks.length, 2);
});

test("removing a selection strips only the covered ranges of a linked comment", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const stored = await makeTwoPositionComment(plugin);

  const removed = await plugin.removeCommentsInSelection("test.md", 6, 11);
  assert.equal(removed, 1);
  const comments = plugin.store.document("test.md").comments;
  assert.equal(comments.length, 1);
  assert.equal(comments[0].id, stored.id);
  assert.equal(comments[0].ranges.length, 1);
  assert.deepEqual({ from: comments[0].ranges[0].from, to: comments[0].ranges[0].to }, { from: 0, to: 5 });

  // Removing the last remaining range deletes the comment entirely.
  const removedAgain = await plugin.removeCommentsInSelection("test.md", 0, 5);
  assert.equal(removedAgain, 1);
  assert.equal(plugin.store.document("test.md").comments.length, 0);
});

test("the comment card lists every linked position", async () => {
  const { app, leaf } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await makeTwoPositionComment(plugin);

  const listView = renderListView(plugin, leaf);
  plugin.listView = listView;
  // The card shows the current position plus how many positions exist…
  const text = nodeText(listView.contentEl);
  assert.ok(text.indexOf("hello") >= 0);
  assert.ok(text.indexOf("1/2") >= 0);

  // …and the picker menu lists every one of them.
  const picker = collectNodes(listView.contentEl).find(
    (node) => node.className && node.className.indexOf("review-range-picker") >= 0
  );
  picker.dispatch("click", { stopPropagation() {}, preventDefault() {} });
  const titles = menus[menus.length - 1].items.map((item) => item.title).join(" | ");
  assert.ok(titles.indexOf("hello") >= 0);
  assert.ok(titles.indexOf("world") >= 0);
});

test("the comment modal offers appending the selection to an existing comment", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const first = await plugin.commitComment("test.md", 0, 5, "第一处");

  plugin.openCommentModal("test.md", 6, 11, "world");
  const modal = plugin.lastCommentModal;
  const text = nodeText(modal.contentEl);
  assert.ok(text.indexOf("追加到已有批注") >= 0);
  assert.ok(text.indexOf("批注 1") >= 0);

  const appended = [];
  plugin.appendCommentRange = async (...args) => {
    appended.push(args);
    return true;
  };
  const appendButton = modal.contentEl.children
    .flatMap((node) => node.children || [])
    .find((node) => node.textContent && node.textContent.indexOf("批注 1") >= 0);
  appendButton.dispatch("click", { stopPropagation() {}, preventDefault() {} });
  assert.deepEqual(appended, [["test.md", first.id, 6, 11]]);
});

/* ---- multi-range revisions + position navigation ------------------------- */

function renderListView(plugin, leaf) {
  const listView = plugin.views["review-assistant-list"](leaf);
  listView.contentEl = global.document.createElement("div");
  listView.render();
  return listView;
}

/** Every descendant node, depth first. */
function collectNodes(root, out = []) {
  for (const child of root.children || []) {
    out.push(child);
    collectNodes(child, out);
  }
  return out;
}

test("a multi-position deletion marks both spans and accepts both", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  pushDeleteChange(plugin, 6, 11, "world", "d1");
  ReviewCore.appendCommentRange(plugin.store.document("test.md").changes[0], 0, 5, "hello world");

  const ranges = plugin.buildDecorations(cm, "test.md").ranges;
  const deleteMarks = ranges.filter(
    (range) => range.value.mark && range.value.mark.class === "rv-delete"
  );
  assert.equal(deleteMarks.length, 2);
  const badges = ranges
    .filter((range) => range.value.widget)
    .map((range) => range.value.widget.widget)
    .filter((widget) => widget.toDOM().className.indexOf("rv-badge-delete") >= 0);
  assert.equal(badges.length, 2);
  assert.deepEqual(
    badges.map((widget) => nodeText(widget.toDOM())).sort(),
    ["删11/2", "删12/2"]
  );

  const applied = await plugin.applyChange("test.md", "d1", "accept");
  assert.equal(applied, true);
  // Only the linked spans are removed; the separating space stays.
  assert.equal(cm.state.doc.toString(), " ");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
});

test("panel cards navigate between linked positions with icons and a position picker", async () => {
  const { app, cm, leaf } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const stored = await makeTwoPositionComment(plugin);

  const listView = renderListView(plugin, leaf);
  plugin.listView = listView;
  const text = nodeText(listView.contentEl);
  // Position state is a compact "1/2" picker, not 上一处/下一处 text.
  assert.ok(text.indexOf("1/2") >= 0);
  assert.ok(text.indexOf("上一处") < 0);
  assert.ok(text.indexOf("下一处") < 0);

  const nodes = collectNodes(listView.contentEl);
  const buttons = nodes.filter(
    (node) => node.className && node.className.indexOf("review-range-button") >= 0
  );
  const next = buttons.find((node) => node.title === "下一处");
  assert.ok(next, "next button rendered");
  next.dispatch("click", { stopPropagation() {}, preventDefault() {} });
  assert.equal(cm.state.selection.main.head, stored.ranges[1].from);
  assert.equal(plugin.rangeCursor[stored.id], 1);

  // The picker jumps straight to a chosen position.
  const picker = nodes.find(
    (node) => node.className && node.className.indexOf("review-range-picker") >= 0
  );
  assert.ok(picker, "position picker rendered");
  picker.dispatch("click", { stopPropagation() {}, preventDefault() {} });
  const menu = menus[menus.length - 1];
  assert.equal(menu.items.length, 2);
  assert.ok(menu.items[0].title.indexOf("1/2") === 0);
  assert.ok(menu.items[1].title.indexOf("2/2") === 0);
  assert.equal(menu.items[1].checked, true, "current position is checked");
  menu.items[0].handler();
  assert.equal(plugin.rangeCursor[stored.id], 0);
  assert.equal(cm.state.selection.main.head, stored.ranges[0].from);
});

test("a revision's linked positions are navigable from its card too", async () => {
  const { app, cm, leaf } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  pushDeleteChange(plugin, 6, 11, "world", "d1");
  ReviewCore.appendCommentRange(plugin.store.document("test.md").changes[0], 0, 5, "hello world");

  const listView = renderListView(plugin, leaf);
  plugin.listView = listView;
  const nodes = collectNodes(listView.contentEl);
  const picker = nodes.find(
    (node) => node.className && node.className.indexOf("review-range-picker") >= 0
  );
  assert.ok(picker, "revisions get the same position picker as comments");
  assert.equal(picker.textContent, "1/2");

  picker.dispatch("click", { stopPropagation() {}, preventDefault() {} });
  const menu = menus[menus.length - 1];
  assert.equal(menu.items.length, 2);
  menu.items[1].handler();
  assert.equal(plugin.rangeCursor["d1"], 1);
  assert.equal(cm.state.selection.main.head, 0);
});

test("appending a fresh delete revision consumes that temporary revision", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  // First revision deletes the r at 8..9.
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 8, to: 9, userEvent: "delete.backward", caret: 8 });
  // Second deletion is not adjacent to the first, so it remains a fresh card.
  applyUserEdit(plugin, cm, { from: 10, to: 11, userEvent: "delete.backward", caret: 10 });
  assert.equal(cm.state.doc.toString(), "hello world");
  assert.equal(plugin.store.document("test.md").changes.length, 2);
  const target = plugin.store.document("test.md").changes[0];
  const temporary = plugin.store.document("test.md").changes[1];
  assert.deepEqual({ from: target.from, to: target.to }, { from: 8, to: 9 });
  assert.deepEqual({ from: temporary.from, to: temporary.to }, { from: 10, to: 11 });

  // The panel selection is the struck temporary span itself. Appending it to
  // the older revision must move the span, not leave a duplicate behind.
  cm.state.selection.main = { head: 11, from: 10, to: 11, empty: false };
  const applied = await plugin.appendSelectionToRecord("test.md", target.id);
  assert.equal(applied, true);
  const changes = plugin.store.document("test.md").changes;
  assert.deepEqual(changes.map((item) => item.id), [target.id], "temporary revision must be consumed");
  assert.deepEqual(changes[0].ranges.map((range) => range.quote), ["r", "d"]);
  assert.deepEqual(rangeInfo(plugin, cm).deletes, [{ from: 8, to: 9 }, { from: 10, to: 11 }]);
  assert.equal(plugin.store.peek("test.md").changes.some((item) => item.id === temporary.id), false);
});
test("mixed revisions: appending with a selection that covers only the insertion keeps both records", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  // Delete "world" (virtual deletion) and type "!!" before it.
  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete", caret: 6 });
  applyUserEdit(plugin, cm, { from: 6, to: 6, text: "!!", userEvent: "input.type", caret: 8 });
  const record = plugin.store.document("test.md");
  assert.deepEqual(record.changes.map((item) => item.kind), ["delete", "insert"]);
  const deletion = record.changes[0];
  const insertion = record.changes[1];
  // Typing before the struck span shifts it: the deletion now lives at 8..13.
  assert.deepEqual(rangeInfo(plugin, cm).deletes, [{ from: 8, to: 13 }]);
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [{ from: 6, to: 8 }]);

  // Select exactly the inserted "!!" and append it to its own insertion card.
  cm.state.selection.main = { head: 8, from: 6, to: 8, empty: false };
  assert.equal(await plugin.appendSelectionToRecord("test.md", insertion.id), true);
  const after = plugin.store.document("test.md");
  assert.deepEqual(after.changes.map((item) => item.id), [deletion.id, insertion.id], "the unrelated deletion card must survive");
  assert.equal(after.changes[1].ranges.length, 1, "re-selecting the revision's own span is a no-op");
  assert.deepEqual(rangeInfo(plugin, cm).deletes, [{ from: 8, to: 13 }]);
  assert.equal(cm.state.doc.toString(), "hello !!world", "appending must not alter note text");
});

test("mixed revisions: selection spanning both a deletion and an insertion only consumes the matching one", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete", caret: 6 });
  applyUserEdit(plugin, cm, { from: 6, to: 6, text: "!!", userEvent: "input.type", caret: 8 });
  const record = plugin.store.document("test.md");
  const deletion = record.changes[0];
  const insertion = record.changes[1];

  // Select the whole "!! wo" region: it crosses the struck deletion. Appending
  // must refuse instead of marking struck text as inserted as well.
  cm.state.selection.main = { head: 11, from: 6, to: 11, empty: false };
  assert.equal(await plugin.appendSelectionToRecord("test.md", insertion.id), false);
  const after = plugin.store.document("test.md");
  assert.deepEqual(after.changes.map((item) => item.id), [deletion.id, insertion.id]);
  assert.deepEqual(after.changes[1].ranges.map((range) => [range.from, range.to]), [[6, 8]]);
  assert.deepEqual(rangeInfo(plugin, cm).deletes, [{ from: 8, to: 13 }], "the struck deletion must keep its mark");
  assert.equal(cm.state.doc.toString(), "hello !!world");
});

test("mixed revisions: deletion card falls back to the remembered selection without touching the insertion", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete", caret: 6 });
  applyUserEdit(plugin, cm, { from: 6, to: 6, text: "!!", userEvent: "input.type", caret: 8 });
  const record = plugin.store.document("test.md");
  const deletion = record.changes[0];
  const insertion = record.changes[1];

  // The remembered "hello" selection does not cross the insertion, so
  // appending it to the deletion card adds a second deletion position only.
  cm.state.selection.main = { head: 0, from: 0, to: 0, empty: true };
  plugin.lastSelection = { path: "test.md", from: 0, to: 5 };
  assert.equal(await plugin.appendSelectionToRecord("test.md", deletion.id), true);
  const after = plugin.store.document("test.md");
  assert.deepEqual(after.changes.map((item) => item.id), [deletion.id, insertion.id]);
  assert.deepEqual(
    after.changes[0].ranges.map((range) => [range.from, range.to]).sort((a, b) => a[0] - b[0]),
    [[0, 5], [8, 13]]
  );
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [{ from: 6, to: 8 }], "the insertion card keeps its single mark");
  assert.equal(cm.state.doc.toString(), "hello !!world");
});

test("mixed revisions: appending the insertion with no selection consumes only the sibling insertion", async () => {
  const { app, cm } = makeHarness("alpha beta gamma");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 6, to: 10, userEvent: "delete", caret: 6 });
  applyUserEdit(plugin, cm, { from: 0, to: 0, text: "X", userEvent: "input.type", caret: 1 });
  applyUserEdit(plugin, cm, { from: 14, to: 14, text: "Y", userEvent: "input.type", caret: 15 });
  const record = plugin.store.document("test.md");
  const deletion = record.changes.find((item) => item.kind === "delete");
  const insertions = record.changes.filter((item) => item.kind === "insert");
  assert.equal(insertions.length, 2, "the fixture must contain two separate insertion cards");

  cm.state.selection.main = { head: 14, from: 14, to: 14, empty: true };
  plugin.lastSelection = null;
  // Clicking the panel collapses the selection. The caret is inside the
  // sibling insertion, so that sibling must be absorbed without treating the
  // target card's own span as a second linked position.
  const noticeStart = notices.length;
  assert.equal(await plugin.appendSelectionToRecord("test.md", insertions[0].id), true);
  const after = plugin.store.document("test.md");
  assert.deepEqual(after.changes.map((item) => item.id), [deletion.id, insertions[0].id]);
  assert.deepEqual(after.changes[1].ranges.map((range) => range.quote), ["X", "Y"]);
  assert.equal(notices.slice(noticeStart).some((message) => message.indexOf("该位置已在此修订中") >= 0), false);
  assert.deepEqual(rangeInfo(plugin, cm).deletes, [{ from: 7, to: 11 }], "the deletion card must survive");
  assert.equal(cm.state.doc.toString(), "Xalpha beta gaYmma");
});test("appending to a revision leaves insertion suggestions and partial deletions alone", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  // Deleting s..d creates one temporary deletion. Typing another marked span
  // ensures an insertion inside the same selection is not mistaken for it.
  applyUserEdit(plugin, cm, { from: 8, to: 11, userEvent: "delete", caret: 8 });
  applyUserEdit(plugin, cm, { from: 8, to: 8, text: "XYZ", userEvent: "input.type", caret: 11 });
  const record = plugin.store.document("test.md");
  assert.deepEqual(record.changes.map((item) => item.kind), ["delete", "insert"]);
  const target = record.changes[0];
  const insertion = record.changes[1];

  // Select the inserted "XYZ" and click 追加 on the deletion card: the
  // selection crosses the insertion revision, so appending must refuse
  // instead of marking inserted text for deletion as well.
  cm.state.selection.main = { head: 11, from: 8, to: 11, empty: false };
  const applied = await plugin.appendSelectionToRecord("test.md", target.id);
  assert.equal(applied, false);
  assert.deepEqual(
    plugin.store.document("test.md").changes.map((item) => item.id),
    [target.id, insertion.id],
    "a refused append must leave every record untouched"
  );
});

test("deleting a revision removes that card from an already-rendered panel", async () => {
  const { app, leaf } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  pushTrackedDeleteChange(plugin, "hello world", 6, 11, "world", "d1");
  const listView = renderListView(plugin, leaf);
  plugin.listView = listView;
  const root = listView.contentEl;
  const queryCard = (id) =>
    collectNodes(root).find((node) => node.className === "review-card is-focused" || (node.className && node.className.startsWith("review-card ") && node["data-review-id"] === id));
  assert.ok(collectNodes(root).some((node) => node["data-review-id"] === "d1"));
  assert.equal(await plugin.deleteChange("test.md", "d1"), true);
  if (root.querySelectorAll) {
    const oldCard = root.querySelectorAll(".review-card").find((node) => node["data-review-id"] === "d1");
    assert.equal(oldCard, undefined, "the removed card must not remain in the rendered panel");
  }
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.equal(plugin.activeContext().cm.state.doc.toString(), "hello world");
});

test("revision cards provide a delete action while preserving the note text", async () => {
  const { app, leaf } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  pushTrackedDeleteChange(plugin, "hello world", 6, 11, "world", "d1");
  const record = plugin.store.document("test.md");
  record.changes.push({
    id: "i1", kind: "insert", num: 1, inDoc: true, from: 0, to: 5, quote: "hello", text: "hello",
    author: "Alice", time: new Date().toISOString(), status: "pending", lost: false,
    ranges: [{ from: 0, to: 5, quote: "hello", anchor: ReviewCore.makeAnchor("hello world", 0, 5, true), lost: false }],
  });
  const listView = renderListView(plugin, leaf);
  plugin.listView = listView;
  const nodes = collectNodes(listView.contentEl);
  const cards = nodes.filter((node) => node["data-review-id"] === "d1" || node["data-review-id"] === "i1");
  assert.equal(cards.length, 2, "both revision cards are rendered");
  for (const card of cards) {
    const deleteButton = card.children[card.children.length - 1].children.find((node) => node.textContent === "删除");
    assert.ok(deleteButton, "each revision card has a delete action");
    assert.equal(deleteButton.title, "删除该修订（保留正文）");
  }
  const deletionButton = cards[0].children[cards[0].children.length - 1].children.find((node) => node.textContent === "删除");
  deletionButton.dispatch("mousedown", { preventDefault() { this.prevented = true; }, stopPropagation() {} });
  deletionButton.dispatch("click", { preventDefault() {}, stopPropagation() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(plugin.store.document("test.md").changes.map((item) => item.id), ["i1"]);
  assert.equal(plugin.activeContext().cm.state.doc.toString(), "hello world");
});

test("revision badge menu offers deleting the revision without applying it", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  pushTrackedDeleteChange(plugin, "hello world", 6, 11, "world", "d1");
  plugin.showBadgeMenu("delete", "test.md", "d1", { clientX: 0, clientY: 0 });
  const menu = menus[menus.length - 1];
  const item = menu.items.find((entry) => entry.title === "删除该修订（保留正文）");
  assert.ok(item, "a revision can be removed from its badge menu");
  item.handler();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.equal(plugin.activeContext().cm.state.doc.toString(), "hello world");
});


test("deleting one insertion revision keeps its text and only removes that review record", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 9, "?");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];
  const sibling = record.changes[1];

  assert.equal(await plugin.deleteChange("test.md", target.id), true);
  assert.deepEqual(record.changes.map((item) => item.id), [sibling.id]);
  assert.equal(cm.state.doc.toString(), "hello! wo?rld", "deleting a revision is metadata-only");
  assert.equal(plugin.focusedId, null, "deleting the focused record clears focus");
  assert.equal(plugin.rangeCursor[target.id], undefined, "deleting a revision clears its linked range cursor");
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [{ from: 9, to: 10 }], "only the remaining insertion stays marked");
  const shardKey = [...app.reviewStorage.files.keys()].find((key) => key.endsWith("reviews/test.md.json"));
  assert.ok(shardKey, "the note shard must be written");
  const stored = JSON.parse(app.reviewStorage.files.get(shardKey));
  assert.deepEqual(stored.changes.map((item) => item.id), [sibling.id], "the deletion is persisted in the shard");
});

test("deleting one deletion revision keeps the struck text and removes only its strike record", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 8, to: 9, userEvent: "delete.backward", caret: 8 });
  applyUserEdit(plugin, cm, { from: 10, to: 11, userEvent: "delete.backward", caret: 10 });
  const record = plugin.store.document("test.md");
  const target = record.changes[0];
  const sibling = record.changes[1];

  assert.equal(await plugin.deleteChange("test.md", target.id), true);
  assert.deepEqual(record.changes.map((item) => item.id), [sibling.id]);
  assert.equal(cm.state.doc.toString(), "hello world", "deleting a deletion revision must not remove its text");
  assert.deepEqual(rangeInfo(plugin, cm).deletes, [{ from: 10, to: 11 }], "only the remaining deletion stays marked");
});

test("deleting one revision leaves mixed revisions and comments untouched", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete", caret: 6 });
  applyUserEdit(plugin, cm, { from: 6, to: 6, text: "!!", userEvent: "input.type", caret: 8 });
  await plugin.commitComment("test.md", 0, 5, "keep this comment");
  const record = plugin.store.document("test.md");
  const deletion = record.changes.find((item) => item.kind === "delete");
  const insertion = record.changes.find((item) => item.kind === "insert");
  const commentId = record.comments[0].id;

  assert.equal(await plugin.deleteChange("test.md", insertion.id), true);
  assert.deepEqual(record.changes.map((item) => item.id), [deletion.id]);
  assert.deepEqual(record.comments.map((item) => item.id), [commentId]);
  assert.equal(cm.state.doc.toString(), "hello !!world");
  assert.deepEqual(rangeInfo(plugin, cm).inserts, []);
  assert.deepEqual(rangeInfo(plugin, cm).deletes, [{ from: 8, to: 13 }]);
});

test("deleting a multi-position revision removes every linked mark without losing text", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 9, "?");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];
  cm.state.selection.main = { head: 10, from: 9, to: 10, empty: false };
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  plugin.rangeCursor[target.id] = 1;

  assert.equal(await plugin.deleteChange("test.md", target.id), true);
  assert.equal(record.changes.length, 0);
  assert.equal(cm.state.doc.toString(), "hello! wo?rld");
  assert.deepEqual(rangeInfo(plugin, cm).inserts, []);
  assert.equal(plugin.rangeCursor[target.id], undefined);
});

test("deleting a missing revision is a safe no-op", async () => {
  const { app } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  assert.equal(await plugin.deleteChange("test.md", "missing"), false);
});


test("appendSelectionToRecord links the current selection to a revision", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  pushDeleteChange(plugin, 6, 11, "world", "d1");
  cm.state.selection.main = { head: 5, from: 0, to: 5, empty: false };

  const applied = await plugin.appendSelectionToRecord("test.md", "d1");
  assert.equal(applied, true);
  const stored = plugin.store.document("test.md").changes[0];
  assert.equal(stored.ranges.length, 2);
  assert.equal(stored.ranges[1].quote, "hello");

  const deleteMarks = plugin
    .buildDecorations(cm, "test.md")
    .ranges.filter((range) => range.value.mark && range.value.mark.class === "rv-delete");
  assert.equal(deleteMarks.length, 2);
});

test("appending a fresh insertion revision consumes that temporary revision", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 9, "?");
  const record = plugin.store.document("test.md");
  assert.equal(record.changes.length, 2);
  const target = record.changes[0];
  const temporary = record.changes[1];
  assert.equal(target.kind, "insert");
  assert.equal(temporary.kind, "insert");
  assert.equal(temporary.text, "?");

  cm.state.selection.main = { head: 10, from: 9, to: 10, empty: false };
  const noticeStart = notices.length;
  const applied = await plugin.appendSelectionToRecord("test.md", target.id);
  assert.equal(applied, true);
  assert.ok(
    notices.slice(noticeStart).some((message) => message.indexOf("已合并临时修订") >= 0),
    "the merge confirmation must describe insertions generically"
  );
  const changes = plugin.store.document("test.md").changes;
  assert.deepEqual(changes.map((item) => item.id), [target.id], "temporary insertion must be consumed");
  assert.deepEqual(changes[0].ranges.map((range) => range.quote), ["!", "?"]);
  assert.equal(changes[0].ranges.length, 2);
  assert.equal(cm.state.doc.toString(), "hello! wo?rld", "appending must not alter note text");
});
test("accepting a merged multi-position insertion keeps both spans", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 9, "?");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];
  cm.state.selection.main = { head: 10, from: 9, to: 10, empty: false };
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.equal(record.changes.length, 1);
  assert.equal(record.changes[0].ranges.length, 2);

  assert.equal(await plugin.applyChange("test.md", target.id, "accept"), true);
  assert.equal(cm.state.doc.toString(), "hello! wo?rld", "accept must keep both inserted characters");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [], "accept must clear both insertion marks");
});

test("rejecting a merged multi-position insertion removes both spans", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 9, "?");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];
  cm.state.selection.main = { head: 10, from: 9, to: 10, empty: false };
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.equal(record.changes.length, 1);
  assert.equal(record.changes[0].ranges.length, 2);

  assert.equal(await plugin.applyChange("test.md", target.id, "reject"), true);
  assert.equal(cm.state.doc.toString(), "hello world", "reject must remove both inserted characters");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [], "reject must clear both insertion marks");
});
test("an insertion card without a selection merges its only sibling insertion", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 9, "?");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];

  // Clicking the review panel can collapse the editor's non-empty selection.
  // There is exactly one pending sibling insertion, so that is the only
  // unambiguous range the user can be appending.
  cm.state.selection.main = { head: 0, from: 0, to: 0, empty: true };
  plugin.lastSelection = null;
  const noticeStart = notices.length;
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  const changes = plugin.store.document("test.md").changes;
  assert.deepEqual(changes.map((item) => item.id), [target.id], "the sibling temporary insertion must be consumed");
  assert.deepEqual(changes[0].ranges.map((range) => range.quote), ["!", "?"]);
  assert.equal(notices.slice(noticeStart).some((message) => message.indexOf("该位置已在此修订中") >= 0), false);
  assert.equal(cm.state.doc.toString(), "hello! wo?rld", "appending must not alter note text");
});

test("a stale remembered selection must not hijack an insertion append", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 9, "?");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];

  // A remembered selection that does not cover the sibling insertion is
  // stale. Absorption may only use the sibling's own span; it must never turn
  // the remembered "hello" span into a newly inserted range.
  cm.state.selection.main = { head: 9, from: 9, to: 9, empty: true };
  plugin.lastSelection = { path: "test.md", from: 0, to: 5 };
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  const changes = plugin.store.document("test.md").changes;
  assert.deepEqual(changes.map((item) => item.id), [target.id], "the sibling insertion is consumed");
  assert.deepEqual(changes[0].ranges.map((range) => range.quote), ["!", "?"]);
  assert.equal(changes[0].ranges.some((range) => range.quote === "hello"), false, "the stale selection must not become a linked position");
  assert.equal(cm.state.doc.toString(), "hello! wo?rld", "appending must not alter note text");
});

test("a lone insertion card without a selection does not report its own span as already present", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];

  cm.state.selection.main = { head: 0, from: 0, to: 0, empty: true };
  plugin.lastSelection = null;
  const noticeStart = notices.length;
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), false);
  assert.equal(notices.slice(noticeStart).some((message) => message.indexOf("该位置已在此修订中") >= 0), false);
  assert.ok(notices.slice(noticeStart).some((message) => message.indexOf("没有可追加") >= 0));
  assert.equal(record.changes.length, 1, "the lone revision survives unchanged");
  assert.deepEqual(record.changes[0].ranges.map((range) => range.quote), ["!"]);
  assert.equal(cm.state.doc.toString(), "hello! world", "appending must not alter note text");
});

test("explicitly selecting an insertion's own span reports it as already present", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];

  cm.state.selection.main = { head: 6, from: 5, to: 6, empty: false };
  const noticeStart = notices.length;
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.ok(notices.slice(noticeStart).some((message) => message.indexOf("该位置已在此修订中") >= 0));
  assert.equal(record.changes.length, 1);
  assert.deepEqual(record.changes[0].ranges.map((range) => range.quote), ["!"]);
});
test("cursor inside one insertion transfers it to another card without a selection", async () => {
  const { app, cm } = makeHarness("alpha beta gamma");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 0, "X");
  typeText(plugin, cm, 14, "Y");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];
  const source = record.changes[1];

  cm.state.selection.main = { head: 14, from: 14, to: 14, empty: true };
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.deepEqual(record.changes.map((item) => item.id), [target.id]);
  assert.deepEqual(record.changes[0].ranges.map((range) => range.quote), ["X", "Y"]);
  assert.equal(record.changes[0].ranges.some((range) => range.quote === "alpha beta gamma"), false);
  assert.equal(canType(plugin, cm, 13, "!"), true, "transferring is a data operation, not a real document edit");
  assert.equal(cm.state.doc.toString(), "Xalpha beta gaYmma");
});

test("cursor inside one deletion transfers it to another deletion card without a selection", async () => {
  const { app, cm } = makeHarness("alpha beta gamma");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 0, to: 1, userEvent: "delete", caret: 0 });
  applyUserEdit(plugin, cm, { from: 9, to: 10, userEvent: "delete", caret: 9 });
  const record = plugin.store.document("test.md");
  assert.equal(record.changes.length, 2);
  const target = record.changes[0];
  const source = record.changes[1];

  cm.state.selection.main = { head: 9, from: 9, to: 9, empty: true };
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.deepEqual(record.changes.map((item) => item.id), [target.id]);
  assert.deepEqual(
    record.changes[0].ranges.map((range) => [range.from, range.to]).sort((a, b) => a[0] - b[0]),
    [[0, 1], [9, 10]]
  );
  assert.equal(cm.state.doc.toString(), "alpha beta gamma", "transferring must not alter note text");
});

test("cursor immediately beside an insertion transfers it without a selection", async () => {
  const { app, cm } = makeHarness("alpha beta gamma");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 0, "X");
  typeText(plugin, cm, 14, "Y");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];

  cm.state.selection.main = { head: 13, from: 13, to: 13, empty: true };
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.deepEqual(record.changes.map((item) => item.ranges.map((range) => range.quote)), [["X", "Y"]]);
});

test("cursor far from every revision does not guess which source to append", async () => {
  const { app, cm } = makeHarness("alpha beta gamma");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 0, "X");
  typeText(plugin, cm, 14, "Y");
  typeText(plugin, cm, 16, "Z");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];
  assert.equal(record.changes.length, 3, "the far-cursor case must have multiple possible sources");

  cm.state.selection.main = { head: 7, from: 7, to: 7, empty: true };
  plugin.lastSelection = null;
  const noticeStart = notices.length;
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), false);
  assert.equal(record.changes.length, 3);
  assert.equal(record.changes[0].ranges.length, 1);
  assert.equal(notices.slice(noticeStart).some((message) => message.indexOf("该位置已在此修订中") >= 0), false);
  assert.ok(notices.slice(noticeStart).some((message) => message.indexOf("没有可追加") >= 0));
});

test("cursor on the target card reports it as already present instead of creating a ghost insertion", async () => {
  const { app, cm } = makeHarness("alpha beta gamma");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 0, "X");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];

  cm.state.selection.main = { head: 0, from: 0, to: 0, empty: true };
  plugin.lastSelection = null;
  const noticeStart = notices.length;
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.ok(notices.slice(noticeStart).some((message) => message.indexOf("该位置已在此修订中") >= 0));
  assert.equal(record.changes.length, 1);
  assert.deepEqual(record.changes[0].ranges.map((range) => range.quote), ["X"]);
  assert.equal(cm.state.doc.toString(), "Xalpha beta gamma");
});

test("cursor immediately outside a deletion transfers it without a selection", async () => {
  const { app, cm } = makeHarness("alpha beta gamma");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 0, to: 1, userEvent: "delete", caret: 0 });
  applyUserEdit(plugin, cm, { from: 9, to: 10, userEvent: "delete", caret: 9 });
  const record = plugin.store.document("test.md");
  const target = record.changes[0];

  cm.state.selection.main = { head: 8, from: 8, to: 8, empty: true };
  plugin.lastSelection = null;
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.deepEqual(record.changes.map((item) => item.id), [target.id]);
  assert.deepEqual(
    record.changes[0].ranges.map((range) => [range.from, range.to]).sort((a, b) => a[0] - b[0]),
    [[0, 1], [9, 10]]
  );
  assert.equal(cm.state.doc.toString(), "alpha beta gamma");
});

test("explicit non-empty selections still take precedence over cursor proximity", async () => {
  const { app, cm } = makeHarness("alpha beta gamma");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 0, "X");
  typeText(plugin, cm, 14, "Y");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];

  cm.state.selection.main = { head: 11, from: 6, to: 11, empty: false };
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.equal(record.changes.length, 2, "the non-overlapping sibling insertion must survive");
  assert.deepEqual(record.changes[0].ranges.map((range) => range.quote), ["X", " beta"]);
  assert.deepEqual(record.changes[1].ranges.map((range) => range.quote), ["Y"]);
  assert.equal(cm.state.doc.toString(), "Xalpha beta gaYmma");
});

test("undo after appending insertions removes only the linked position", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "!");
  typeText(plugin, cm, 9, "?");
  const record = plugin.store.document("test.md");
  const target = record.changes[0];
  cm.state.selection.main = { head: 10, from: 9, to: 10, empty: false };
  assert.equal(await plugin.appendSelectionToRecord("test.md", target.id), true);
  assert.equal(record.changes.length, 1);
  assert.equal(record.changes[0].ranges.length, 2);

  // Native undo removes the second inserted character. The first linked
  // insertion must remain pending, and the vanished second position must not
  // leave a zero-width badge behind.
  applyUserEdit(plugin, cm, { from: 9, to: 10, userEvent: "undo", caret: 9 });
  assert.equal(cm.state.doc.toString(), "hello! world");
  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1, "the surviving insertion keeps its card");
  assert.equal(changes[0].ranges.length, 1, "only the undone linked position is removed");
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [{ from: 5, to: 6 }]);
  const marks = plugin
    .buildDecorations(cm, "test.md")
    .ranges.filter((range) => range.value.mark && range.value.mark.class === "rv-insert");
  assert.equal(marks.length, 1, "no ghost insertion mark remains");
});
test("appendSelectionToRecord falls back to the last selection after blur", async () => {
  const { app, cm, reviewLeaf } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  pushDeleteChange(plugin, 6, 11, "world", "d1");

  // A selection is made while the panel is visible…
  cm.state.selection.main = { head: 5, from: 0, to: 5, empty: false };
  plugin.onEditorUpdate({ view: cm, selectionSet: true, focusChanged: false, docChanged: false });
  assert.equal(plugin.lastSelection.path, "test.md");
  assert.deepEqual({ from: plugin.lastSelection.from, to: plugin.lastSelection.to }, { from: 0, to: 5 });

  // …then the user clicks the panel button: the editor collapses its selection.
  cm.hasFocus = false;
  cm.state.selection.main = { head: 0, from: 0, to: 0, empty: true };

  const applied = await plugin.appendSelectionToRecord("test.md", "d1");
  assert.equal(applied, true);
  const stored = plugin.store.document("test.md").changes[0];
  assert.equal(stored.ranges.length, 2);
  assert.equal(stored.ranges[1].quote, "hello");

  // No recorded selection or caret at all: the action refuses with a notice.
  plugin.lastSelection = null;
  plugin.lastCursor = null;
  const refused = await plugin.appendSelectionToRecord("test.md", "d1");
  assert.equal(refused, false);
});

/* ---- performance / memory --------------------------------------------- */

test("reading a note without review data neither creates nor saves a record", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();

  assert.deepEqual(plugin.store.peek("other.md").comments, []);
  assert.equal(plugin.store.data.documents["other.md"], undefined);
  assert.equal(plugin.buildDecorations(cm, "other.md").ranges.length, 0);
  assert.equal(plugin.store.data.documents["other.md"], undefined);

  // Empty records left behind by an aborted action are pruned on save.
  plugin.store.document("scratch.md");
  await plugin.store.save();
  assert.equal(plugin.store.data.documents["scratch.md"], undefined);
});

test("resolution is cached per document revision", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 0, 5, "缓存测试");

  const first = plugin.resolveDocument("test.md", cm);
  const again = plugin.resolveDocument("test.md", cm);
  assert.equal(again, first, "unchanged document reuses the cached resolution");

  cm.state.doc.text = "hello there";
  const afterEdit = plugin.resolveDocument("test.md", cm);
  assert.notEqual(afterEdit, first, "a document edit invalidates the cache");
});

test("resolved records keep their identity instead of being copied per render", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 0, 5, "同一对象");
  const stored = plugin.store.document("test.md").comments[0];

  plugin.buildDecorations(cm, "test.md");
  assert.equal(plugin.store.document("test.md").comments[0], stored);
  assert.equal(plugin.resolveDocument("test.md", cm).comments[0], stored);
});

test("an identical panel state is not re-rendered", async () => {
  const { app, leaf } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 0, 5, "内容");

  const listView = renderListView(plugin, leaf);
  const header = listView.contentEl.children[0];
  listView.render();
  assert.equal(listView.contentEl.children[0], header, "unchanged content keeps the DOM");
});

test("a legacy out-of-document suggestion re-renders as its text grows", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const doc = "hello world";
  const stored = {
    id: "legacy-1",
    kind: "insert",
    from: 5,
    to: 5,
    text: "新",
    author: "Alice",
    time: new Date().toISOString(),
    status: "pending",
    lost: false,
    ranges: [
      { from: 5, to: 5, quote: "", anchor: ReviewCore.makeAnchor(doc, 5, 5, false), lost: false },
    ],
  };
  plugin.store.document("test.md").changes.push(stored);

  const first = plugin.buildDecorations(cm, "test.md").ranges[0].value.widget.widget;
  assert.equal(nodeText(first.toDOM()), "新");

  stored.text = "新内容";
  const second = plugin.buildDecorations(cm, "test.md").ranges[0].value.widget.widget;
  assert.equal(nodeText(second.toDOM()), "新内容");
  // CodeMirror only rebuilds a widget when eq() is false; comparing the live
  // record (mutated in place) would always freeze the DOM.
  assert.equal(second.eq(first), false);
});

test("an in-document suggestion is plain text plus a clickable badge", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  typeText(plugin, cm, 5, "新增");

  const ranges = plugin.buildDecorations(cm, "test.md").ranges;
  // The suggestion is marked text, not a widget: clicking it behaves exactly
  // like clicking any other text (caret placement, selection, editing).
  assert.equal(ranges[0].value.widget, undefined);
  assert.equal(ranges[0].value.mark.class, "rv-insert");

  const badge = ranges
    .filter((range) => range.value.widget)
    .map((range) => range.value.widget.widget)
    .find((widget) => widget.toDOM().className.indexOf("rv-badge-insert") >= 0);
  const revealed = [];
  plugin.revealReviewItem = (id) => revealed.push(id);
  badge.toDOM().dispatch("click", { preventDefault() {}, stopPropagation() {} });
  assert.equal(revealed.length, 1, "the badge reveals the card");
});

test("a legacy suggestion widget still lets the editor place the caret", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  const doc = "hello world";
  plugin.store.document("test.md").changes.push({
    id: "legacy-2",
    kind: "insert",
    from: 5,
    to: 5,
    text: "新",
    author: "Alice",
    time: new Date().toISOString(),
    status: "pending",
    lost: false,
    ranges: [
      { from: 5, to: 5, quote: "", anchor: ReviewCore.makeAnchor(doc, 5, 5, false), lost: false },
    ],
  });

  const widgets = plugin
    .buildDecorations(cm, "test.md")
    .ranges.map((range) => range.value.widget && range.value.widget.widget)
    .filter(Boolean);
  const insert = widgets.find((widget) => widget.toDOM().className === "rv-insert");
  const badge = widgets.find(
    (widget) => widget.toDOM().className.indexOf("rv-badge-insert") >= 0
  );
  assert.equal(insert.ignoreEvent(), false);
  assert.equal(badge.ignoreEvent(), true);
});

/* ---- fixed numbers, undo, badge menu ---------------------------------- */

function undoTransaction(cm) {
  const before = cm.state.doc.toString();
  return {
    docChanged: true,
    startState: { doc: new TextDoc(before) },
    changes: new FakeChangeSet([]),
    annotation: (key) => (key === obsidianStub.Transaction.userEvent ? "undo" : undefined),
    isUserEvent: () => false,
  };
}

function redoTransaction(cm) {
  const before = cm.state.doc.toString();
  return {
    docChanged: true,
    startState: { doc: new TextDoc(before) },
    changes: new FakeChangeSet([]),
    annotation: (key) => (key === obsidianStub.Transaction.userEvent ? "redo" : undefined),
    isUserEvent: () => false,
  };
}

test("record numbers stay fixed when another record is deleted", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 0, 5, "第一条");
  await plugin.commitComment("test.md", 6, 11, "第二条");
  await plugin.commitComment("test.md", 0, 1, "第三条");

  const before = plugin.store.document("test.md").comments;
  assert.deepEqual(before.map((item) => item.num), [1, 2, 3]);

  await plugin.deleteComment("test.md", before[1].id);
  plugin.invalidate("test.md");
  const after = plugin.store.document("test.md").comments;
  assert.deepEqual(after.map((item) => item.num), [1, 3], "numbers are not re-assigned");

  await plugin.commitComment("test.md", 2, 3, "第四条");
  assert.deepEqual(
    plugin.store.document("test.md").comments.map((item) => item.num),
    [1, 3, 4],
    "a new record takes the next number, not the free slot"
  );

  const badges = plugin
    .buildDecorations(cm, "test.md")
    .ranges.map((range) => range.value.widget && range.value.widget.widget)
    .filter((widget) => widget && widget.toDOM().className.indexOf("rv-badge-comment") >= 0)
    .map((widget) => nodeText(widget.toDOM()));
  assert.deepEqual(badges.sort(), ["注1", "注3", "注4"]);
});

test("deletion suggestions are numbered independently of comments", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  await plugin.commitComment("test.md", 0, 5, "批注");
  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete" });

  const record = plugin.store.document("test.md");
  assert.equal(record.comments[0].num, 1);
  assert.equal(record.changes[0].num, 1, "each kind has its own counter");
});

test("Ctrl+Z takes back a deletion suggestion instead of a random edit", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete" });
  assert.equal(plugin.store.document("test.md").changes.length, 1);

  const result = plugin.filterTransaction(undoTransaction(cm));
  assert.deepEqual(result, {}, "the undo is consumed by the plugin");
  assert.equal(plugin.store.document("test.md").changes.length, 0, "suggestion removed");
  assert.equal(cm.state.doc.toString(), "hello world", "text was never removed");
});

test("right-clicking a comment badge deletes that comment from the document", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 0, 5, "要删掉的批注");

  const badge = plugin
    .buildDecorations(cm, "test.md")
    .ranges.map((range) => range.value.widget && range.value.widget.widget)
    .find((widget) => widget && widget.toDOM().className.indexOf("rv-badge-comment") >= 0);
  assert.ok(badge);

  badge.toDOM().dispatch("contextmenu", {
    preventDefault() {},
    stopPropagation() {},
    clientX: 10,
    clientY: 20,
  });
  const menu = menus[menus.length - 1];
  const titles = menu.items.map((item) => item.title);
  assert.ok(titles.includes("删除该批注"), "menu offers deleting the comment");

  menu.items.find((item) => item.title === "删除该批注").handler();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(plugin.store.document("test.md").comments.length, 0);

  const remaining = plugin
    .buildDecorations(cm, "test.md")
    .ranges.filter((range) => range.value.mark && range.value.mark.class === "rv-comment");
  assert.equal(remaining.length, 0, "the highlight disappears too");
});

/* ---- scenario matrix: realistic editing sequences ---------------------- */

function rangeInfo(plugin, cm) {
  const ranges = plugin.buildDecorations(cm, "test.md").ranges;
  const collect = (predicate) =>
    ranges
      .filter(predicate)
      .map((range) => ({ from: range.from, to: range.to }))
      .sort((a, b) => a.from - b.from);
  return {
    deletes: collect((range) => range.value.mark && range.value.mark.class === "rv-delete"),
    inserts: collect((range) => range.value.mark && range.value.mark.class === "rv-insert"),
    comments: collect((range) => range.value.mark && range.value.mark.class === "rv-comment"),
  };
}

test("scenario: delete text, then type right after it, keeps the two apart", async () => {
  const { app, cm } = makeHarness("修改server.xml");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  // Delete "server.xml" (Delete key: the caret stays at the right edge).
  const deleted = applyUserEdit(plugin, cm, { from: 2, to: 12, userEvent: "delete" });
  assert.equal(deleted.applied, false);
  const info = rangeInfo(plugin, cm);
  assert.deepEqual(info.deletes, [{ from: 2, to: 12 }]);

  // Type the replacement text at that right edge.
  typeText(plugin, cm, 12, "添加新内容");
  assert.equal(cm.state.doc.toString(), "修改server.xml添加新内容");

  const after = rangeInfo(plugin, cm);
  assert.deepEqual(after.deletes, [{ from: 2, to: 12 }], "deleted span must not grow");
  assert.deepEqual(after.inserts, [{ from: 12, to: 17 }], "typed text is its own suggestion");

  const changes = plugin.store.document("test.md").changes;
  assert.deepEqual(changes.map((item) => item.kind).sort(), ["delete", "insert"]);
  assert.equal(changes.find((item) => item.kind === "delete").text, "server.xml");
  assert.equal(changes.find((item) => item.kind === "insert").text, "添加新内容");
});

test("scenario: type before a deleted span keeps it out of the deletion", async () => {
  const { app, cm } = makeHarness("修改server.xml");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 2, to: 12, userEvent: "delete" });

  typeText(plugin, cm, 2, "前缀");
  const info = rangeInfo(plugin, cm);
  assert.deepEqual(info.inserts, [{ from: 2, to: 4 }]);
  assert.deepEqual(info.deletes, [{ from: 4, to: 14 }], "deletion shifted right, not stretched");
});

test("scenario: delete then accept leaves the note without the text, comment unaffected", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  await plugin.commitComment("test.md", 0, 5, "开头");
  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete" });

  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1, "deletion recorded, typing did not happen");
  const applied = await plugin.applyChange("test.md", changes[0].id, "accept");
  assert.equal(applied, true);
  assert.equal(cm.state.doc.toString(), "hello ");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.equal(plugin.store.document("test.md").comments.length, 1, "comment kept");
});

test("scenario: reject a deletion keeps the text and only drops the suggestion", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;
  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete" });

  const id = plugin.store.document("test.md").changes[0].id;
  await plugin.applyChange("test.md", id, "reject");
  assert.equal(cm.state.doc.toString(), "hello world");
  assert.equal(rangeInfo(plugin, cm).deletes.length, 0);
});

test("scenario: type, delete part of it, then accept the rest", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 5, "abc");
  assert.equal(cm.state.doc.toString(), "helloabc world");
  // Remove "c" and "b" again (inside the suggestion ⇒ allowed).
  applyUserEdit(plugin, cm, { from: 7, to: 8, userEvent: "delete" });
  applyUserEdit(plugin, cm, { from: 6, to: 7, userEvent: "delete" });
  assert.equal(cm.state.doc.toString(), "helloa world");

  const record = plugin.store.document("test.md").changes[0];
  assert.equal(record.text, "a");
  await plugin.applyChange("test.md", record.id, "accept");
  assert.equal(cm.state.doc.toString(), "helloa world");
  assert.equal(rangeInfo(plugin, cm).inserts.length, 0);
});

test("scenario: two separated typing runs stay two suggestions", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 5, "AAA");
  typeText(plugin, cm, 14, "BBB");
  const inserts = rangeInfo(plugin, cm).inserts;
  assert.equal(inserts.length, 2);
  assert.deepEqual(inserts[0], { from: 5, to: 8 });
  assert.deepEqual(inserts[1], { from: 14, to: 17 });
  assert.deepEqual(
    plugin.store.document("test.md").changes.map((item) => item.num),
    [1, 2]
  );
});

test("scenario: pasting a multi-line block is one suggestion", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 5, "\n第一行\n第二行\n");
  const record = plugin.store.document("test.md").changes[0];
  assert.equal(cm.state.doc.toString(), "hello\n第一行\n第二行\n world");
  assert.equal(record.text, "\n第一行\n第二行\n");
  assert.equal(rangeInfo(plugin, cm).inserts.length, 1);
});

test("scenario: deleting a whole suggestion removes it, deleting part keeps the rest", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 5, "ab");
  typeText(plugin, cm, 7, "c");
  // Backspace "c" then "b" then "a".
  applyUserEdit(plugin, cm, { from: 7, to: 8, userEvent: "delete" });
  let record = plugin.store.document("test.md").changes[0];
  assert.equal(record.text, "ab");
  applyUserEdit(plugin, cm, { from: 6, to: 7, userEvent: "delete" });
  record = plugin.store.document("test.md").changes[0];
  assert.equal(record.text, "a");
  applyUserEdit(plugin, cm, { from: 5, to: 6, userEvent: "delete" });
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.equal(cm.state.doc.toString(), "hello world");
});

test("scenario: undo removes a typed suggestion but keeps a prior comment", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 0, 5, "开头");
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 5, "XY");
  assert.equal(plugin.store.document("test.md").changes.length, 1);

  // CodeMirror undo: the inserted text goes away again.
  applyUserEdit(plugin, cm, { from: 5, to: 7, userEvent: "undo" });
  assert.equal(cm.state.doc.toString(), "hello world");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  assert.equal(plugin.store.document("test.md").comments.length, 1);
});

test("scenario: typing at a comment boundary does not extend the comment", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  await plugin.commitComment("test.md", 0, 5, "开头五个字母");
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 5, "-");
  let info = rangeInfo(plugin, cm);
  assert.deepEqual(info.comments, [{ from: 0, to: 5 }], "comment stays on its own text");
  assert.deepEqual(info.inserts, [{ from: 5, to: 6 }]);

  typeText(plugin, cm, 0, "*");
  info = rangeInfo(plugin, cm);
  assert.deepEqual(info.comments, [{ from: 1, to: 6 }], "comment shifts, does not swallow");
});

test("scenario: accept all leaves the note with only its real text", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 5, "新增");
  // Delete "ld" (indices 11..13 in "hello新增 world").
  applyUserEdit(plugin, cm, { from: 11, to: 13, userEvent: "delete" });
  assert.equal(cm.state.doc.toString(), "hello新增 world");

  await plugin.applyAll("accept");
  assert.equal(cm.state.doc.toString(), "hello新增 wor");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
  const info = rangeInfo(plugin, cm);
  assert.equal(info.inserts.length + info.deletes.length, 0);
});

test("scenario: reject all restores the original note", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 5, "新增");
  applyUserEdit(plugin, cm, { from: 11, to: 13, userEvent: "delete" });

  await plugin.applyAll("reject");
  assert.equal(cm.state.doc.toString(), "hello world", "typed text removed, deletion kept");
  assert.equal(plugin.store.document("test.md").changes.length, 0);
});

test("scenario: after backspacing a run, typed text lands after the struck text", async () => {
  const { app, cm } = makeHarness("修改server.xml");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  // Four Backspaces at the right edge; the caret does not move, so every
  // transaction targets the same character and the run must grow leftwards.
  for (let i = 0; i < 4; i += 1) {
    // Backspace: the caret sits after the character it removes.
    applyUserEdit(plugin, cm, { from: 11, to: 12, userEvent: "delete", caret: 12 });
  }
  assert.equal(cm.state.doc.toString(), "修改server.xml", "text is only struck, not removed");
  let info = rangeInfo(plugin, cm);
  assert.deepEqual(info.deletes, [{ from: 8, to: 12 }], "one run for .xml");

  // Typing continues after the struck text: delete first, insertion after.
  typeText(plugin, cm, 12, "这是");
  assert.equal(cm.state.doc.toString(), "修改server.xml这是");
  info = rangeInfo(plugin, cm);
  assert.deepEqual(info.deletes, [{ from: 8, to: 12 }]);
  assert.deepEqual(info.inserts, [{ from: 12, to: 14 }]);

  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.filter((item) => item.kind === "delete").length, 1);
  assert.equal(changes.filter((item) => item.kind === "insert").length, 1);
});

test("scenario: typing at the left edge of a suggestion joins the same record", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  typeText(plugin, cm, 5, "新增内容");
  const firstNum = plugin.store.document("test.md").changes[0].num;
  // Typed in front of the existing suggestion, at the very same spot.
  typeText(plugin, cm, 5, "这是");

  assert.equal(cm.state.doc.toString(), "hello这是新增内容 world");
  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1, "same position stays one suggestion");
  assert.equal(changes[0].text, "这是新增内容");
  assert.equal(changes[0].num, firstNum, "the number of the run is kept");
  assert.deepEqual(rangeInfo(plugin, cm).inserts, [{ from: 5, to: 11 }]);
});

test("scenario: forward delete walks the run to the right", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  applyUserEdit(plugin, cm, { from: 6, to: 7, userEvent: "delete", caret: 6 });
  applyUserEdit(plugin, cm, { from: 6, to: 7, userEvent: "delete", caret: 6 });
  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].text, "wo");
  assert.deepEqual({ from: changes[0].from, to: changes[0].to }, { from: 6, to: 8 });
});

test("scenario: typing over struck text replaces it instead of swallowing the input", async () => {
  const { app, cm } = makeHarness("hello world");
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  plugin.store.settings.trackChanges = true;

  applyUserEdit(plugin, cm, { from: 6, to: 11, userEvent: "delete", caret: 11 });
  assert.equal(plugin.store.document("test.md").changes.length, 1);

  const replaced = applyUserEdit(plugin, cm, { from: 6, to: 11, text: "地球", caret: 11 });
  assert.equal(replaced.applied, true, "the replacement is not cancelled");
  assert.equal(cm.state.doc.toString(), "hello 地球");

  const changes = plugin.store.document("test.md").changes;
  assert.equal(changes.length, 1, "the struck span is gone, only the new text remains");
  assert.equal(changes[0].kind, "insert");
  assert.equal(changes[0].text, "地球");
  assert.deepEqual(rangeInfo(plugin, cm).deletes, []);
});


/* ---- sharded review storage ------------------------------------------- */

function setStoredData(plugin, data) {
  plugin._data = JSON.parse(JSON.stringify(data));
}

function legacyData(documents) {
  return {
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents,
  };
}

function shardData(path, changes = [], comments = [], counters = {}) {
  return JSON.stringify({
    version: 2,
    path,
    changes,
    comments,
    counters,
  });
}

test("startup reads only shards for notes that are already open", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "other.md": { changes: 1, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/other.md.json", shardData("other.md", [{ id: "d1" }]));

  await plugin.onload();

  assert.deepEqual(storage.reads, ["reviews/test.md.json"], "only the open note is hydrated");
  assert.equal(plugin.store.peek("other.md").changes.length, 0, "unopened notes stay unloaded");
});

test("opening a note loads only that note's shard", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "需求/审阅测试.md": { changes: 0, comments: 1, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/需求/审阅测试.md.json", shardData("需求/审阅测试.md", [], [{ id: "c1", text: "note" }], { comment: 1 }));

  await plugin.onload();
  assert.deepEqual(storage.reads, ["reviews/test.md.json"]);
  const record = await plugin.store.documentAsync("需求/审阅测试.md");

  assert.equal(record.comments.length, 1);
  assert.deepEqual(storage.reads, ["reviews/test.md.json", "reviews/需求/审阅测试.md.json"]);
});

test("legacy review data migrates into verified shards and a compact index", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, legacyData({
    "旧笔记.md": {
      changes: [{ id: "d1", kind: "delete", from: 0, to: 1, text: "x", status: "pending" }],
      comments: [],
      counters: { insert: 0, delete: 1, comment: 0 },
    },
  }));

  await plugin.onload();

  assert.ok(storage.files.has("reviews/旧笔记.md.json"));
  const shard = JSON.parse(storage.files.get("reviews/旧笔记.md.json"));
  assert.equal(shard.changes.length, 1);
  assert.equal(shard.comments.length, 0);
  assert.equal(plugin.store.data.version, 2);
  assert.equal(plugin.store.data.documents["旧笔记.md"].changes, 1);
  assert.equal(plugin.store.data.documents["旧笔记.md"].comments, 0);
  assert.equal(Array.isArray(plugin.store.data.documents["旧笔记.md"].changes), false);
  assert.ok([...storage.files.keys()].some((key) => /^data\.json\.v1-/.test(key)));
});

test("a failed migration never publishes the compact index and can be retried", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const legacy = legacyData({
    "a.md": { changes: [{ id: "a1" }], comments: [], counters: { delete: 1 } },
    "b.md": { changes: [{ id: "b1" }], comments: [], counters: { delete: 1 } },
  });
  const first = new ReviewPlugin(app);
  setStoredData(first, legacy);
  storage.failWriteOnce.add("reviews/b.md.json");

  await first.onload();
  assert.ok(first.store.migrationError, "migration should report the failed shard write");
  assert.equal(first.store.data.version, undefined, "legacy index must remain unchanged");
  assert.equal(first.store.data.documents["a.md"].changes.length, 1);

  storage.files.delete("reviews/a.md.json");
  storage.failWriteOnce.clear();
  const second = new ReviewPlugin(app);
  setStoredData(second, legacy);
  await second.onload();
  assert.equal(second.store.migrationError, null);
  assert.equal(second.store.data.version, 2);
  assert.equal(second.store.data.documents["a.md"].changes, 1);
});

test("saving one note does not rewrite unrelated shards", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "a.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "b.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/a.md.json", shardData("a.md"));
  storage.files.set("reviews/b.md.json", shardData("b.md"));
  await plugin.onload();
  await plugin.store.documentAsync("a.md");
  await plugin.store.documentAsync("b.md");

  const a = plugin.store.document("a.md");
  a.comments.push({ id: "c-a", text: "A", ranges: [] });
  plugin.store.touch("a.md");
  const bWritesBefore = storage.writesFor("reviews/b.md.json");
  await plugin.store.save();

  assert.equal(storage.writesFor("reviews/a.md.json"), 1);
  assert.equal(storage.writesFor("reviews/b.md.json"), bWritesBefore, "b must not be rewritten");
  assert.equal(plugin.store.data.documents["a.md"].comments, 1);
});

test("saving an empty document removes its shard and index entry", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  await plugin.onload();
  await plugin.store.documentAsync("scratch.md");
  plugin.store.touch("scratch.md");

  await plugin.store.save();

  assert.equal(storage.files.has("reviews/scratch.md.json"), false);
  assert.equal(plugin.store.data.documents["scratch.md"], undefined);
});

test("renaming a note keeps its review data", async () => {
  const { app, storage, vaultHandlers } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "需求/旧名.md": { changes: 1, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/需求/旧名.md.json", shardData("需求/旧名.md", [{ id: "d1", kind: "delete", text: "x" }]));
  await plugin.onload();

  await vaultHandlers.rename({ path: "需求/新名.md" }, "需求/旧名.md");

  assert.equal(storage.files.has("reviews/需求/旧名.md.json"), false);
  const moved = JSON.parse(storage.files.get("reviews/需求/新名.md.json"));
  assert.equal(moved.path, "需求/新名.md");
  assert.equal(moved.changes[0].id, "d1");
  assert.equal(plugin.store.data.documents["需求/旧名.md"], undefined);
  assert.equal(plugin.store.data.documents["需求/新名.md"].changes, 1);
  assert.equal((await plugin.store.documentAsync("需求/新名.md")).changes[0].id, "d1");
});

test("moving a note to another folder keeps its review data", async () => {
  const { app, storage, vaultHandlers } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "需求/旧名.md": { changes: 0, comments: 1, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/需求/旧名.md.json", shardData("需求/旧名.md", [], [{ id: "c1", text: "keep" }]));
  await plugin.onload();

  await vaultHandlers.rename({ path: "归档/2026/新名.md" }, "需求/旧名.md");

  const moved = JSON.parse(storage.files.get("reviews/归档/2026/新名.md.json"));
  assert.equal(moved.comments[0].id, "c1");
  assert.equal(plugin.store.data.documents["需求/旧名.md"], undefined);
  assert.equal(plugin.store.data.documents["归档/2026/新名.md"].comments, 1);
});

test("a failed shard move leaves the old review data recoverable", async () => {
  const { app, storage, vaultHandlers } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "需求/旧名.md": { changes: 1, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/需求/旧名.md.json", shardData("需求/旧名.md", [{ id: "d1" }]));
  await plugin.onload();
  storage.failWrite.add("reviews/归档/新名.md.json");

  await assert.rejects(() => vaultHandlers.rename({ path: "归档/新名.md" }, "需求/旧名.md"));

  assert.ok(storage.files.has("reviews/需求/旧名.md.json"), "old shard must remain");
  assert.equal(plugin.store.data.documents["需求/旧名.md"].changes, 1);
  assert.equal(plugin.store.data.documents["归档/新名.md"], undefined);
});

test("an existing shard parent directory does not fail the save", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  await plugin.onload();
  storage.mkdir = async (path) => {
    throw new Error("EEXIST: " + path);
  };

  await plugin.store.documentAsync("test.md");
  const record = plugin.store.document("test.md");
  record.comments.push({ id: "c1", text: "kept", ranges: [] });
  plugin.store.touch("test.md");
  await plugin.store.save();

  assert.equal(storage.files.has("reviews/test.md.json"), true);
});
test("a malformed shard with indexed records is never treated as empty", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "a.md": { changes: 1, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/a.md.json", "{not valid json");

  await plugin.onload();

  await assert.rejects(
    () => plugin.store.documentAsync("a.md"),
    /分片格式损坏|审阅分片/
  );
  assert.equal(plugin.store.records.has("a.md"), false, "failed reads must not create an empty record");
  await plugin.store.save();
  assert.equal(storage.files.get("reviews/a.md.json"), "{not valid json", "corrupt data must remain recoverable");
  assert.equal(plugin.store.data.documents["a.md"].changes, 1, "index must not be rewritten as empty");
});
test("rapid rename events are serialized instead of dropping the second move", async () => {
  const { app, storage, vaultHandlers } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "需求/旧名.md": { changes: 1, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/需求/旧名.md.json", shardData("需求/旧名.md", [{ id: "d1" }]));
  await plugin.onload();

  const first = vaultHandlers.rename({ path: "需求/中间名.md" }, "需求/旧名.md");
  const second = vaultHandlers.rename({ path: "归档/2026/最终名.md" }, "需求/中间名.md");
  await Promise.all([first, second]);

  assert.equal(plugin.store.data.documents["需求/旧名.md"], undefined);
  assert.equal(plugin.store.data.documents["需求/中间名.md"], undefined);
  assert.equal(plugin.store.data.documents["归档/2026/最终名.md"].changes, 1);
  assert.equal(storage.files.has("reviews/归档/2026/最终名.md.json"), true);
  assert.equal(storage.files.has("reviews/需求/旧名.md.json"), false);
});
test("hydrating an existing shard does not queue it for rewrite", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));

  await plugin.onload();
  assert.equal(plugin.store.dirty.size, 0, "startup hydration is read-only");

  const writesBefore = storage.writesFor("reviews/test.md.json");
  await plugin.store.save();
  assert.equal(storage.writesFor("reviews/test.md.json"), writesBefore);
});

test("a failed index publish during rename leaves the old shard recoverable", async () => {
  const { app, storage, vaultHandlers } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "需求/旧名.md": { changes: 1, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/需求/旧名.md.json", shardData("需求/旧名.md", [{ id: "d1" }]));
  await plugin.onload();

  const realSaveData = plugin.saveData.bind(plugin);
  let failPublish = true;
  plugin.saveData = async (data) => {
    if (failPublish) throw new Error("simulated index publish failure");
    return realSaveData(data);
  };

  await assert.rejects(() => vaultHandlers.rename({ path: "归档/新名.md" }, "需求/旧名.md"));
  assert.ok(storage.files.has("reviews/需求/旧名.md.json"), "old shard must survive a failed index publish");
  assert.equal(plugin.store.data.documents["需求/旧名.md"].changes, 1);
  assert.equal(plugin.store.data.documents["归档/新名.md"], undefined);

  failPublish = false;
  await vaultHandlers.rename({ path: "归档/新名.md" }, "需求/旧名.md");
  assert.equal(storage.files.has("reviews/需求/旧名.md.json"), false);
  assert.equal(plugin.store.data.documents["归档/新名.md"].changes, 1);
});
test("shards and migration backups stay inside the plugin data directory", async () => {
  const { app, storage } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  plugin.manifest = { dir: ".obsidian/plugins/review-assistant" };
  setStoredData(plugin, legacyData({
    "需求/旧笔记.md": {
      changes: [{ id: "d1", kind: "delete", from: 0, to: 1, text: "x", status: "pending" }],
      comments: [],
      counters: { insert: 0, delete: 1, comment: 0 },
    },
  }));

  await plugin.onload();

  const prefix = ".obsidian/plugins/review-assistant/";
  assert.ok(storage.files.has(prefix + "reviews/需求/旧笔记.md.json"));
  assert.ok([...storage.files.keys()].some((key) => key.startsWith(prefix + "data.json.v1-")));
  assert.equal([...storage.files.keys()].some((key) => key === "reviews/需求/旧笔记.md.json"), false);
});
test("deleting a note removes its shard and index entry", async () => {
  const { app, storage, vaultHandlers } = makeHarness("hello world");
  app.reviewStorage = storage;
  const plugin = new ReviewPlugin(app);
  setStoredData(plugin, {
    version: 2,
    settings: { enabled: true, reviewerName: "", trackChanges: false, ignoreImeSpaces: true },
    documents: {
      "test.md": { changes: 0, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
      "需求/待删除.md": { changes: 1, comments: 0, updatedAt: "2026-12-03T00:00:00.000Z" },
    },
  });
  storage.files.set("reviews/test.md.json", shardData("test.md"));
  storage.files.set("reviews/需求/待删除.md.json", shardData("需求/待删除.md", [{ id: "d1" }]));
  await plugin.onload();

  await vaultHandlers.delete({ path: "需求/待删除.md" });

  assert.equal(storage.files.has("reviews/需求/待删除.md.json"), false);
  assert.equal(plugin.store.data.documents["需求/待删除.md"], undefined);
});
