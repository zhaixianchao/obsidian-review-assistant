"use strict";

/* =========================================================================
 * Obsidian Review Assistant — runtime
 * ReviewCore (above) is inlined here by build.js.
 * ========================================================================= */

const obsidianModule = require("obsidian");

// Obsidian 1.15 no longer re-exports CodeMirror classes from "obsidian",
// but its plugin loader can resolve the bundled @codemirror packages directly.
// Older versions exported them from "obsidian", so support both.
let cmState = {};
let cmView = {};
try {
  cmState = require("@codemirror/state");
} catch (_error) {
  // Older Obsidian: fall back to the obsidian module below.
}
let cmCommands = {};
try {
  cmCommands = require("@codemirror/commands");
} catch (_error) {
  // Older Obsidian: the ledger depth fallback below is used instead.
}
try {
  cmView = require("@codemirror/view");
} catch (_error) {
  // Older Obsidian: fall back to the obsidian module below.
}

const {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  Modal,
  ItemView,
  MarkdownView,
} = obsidianModule;

const EditorState = obsidianModule.EditorState || cmState.EditorState;
const Prec = obsidianModule.Prec || cmState.Prec;
const EditorView = obsidianModule.EditorView || cmView.EditorView;
const StateField = obsidianModule.StateField || cmState.StateField;
const StateEffect = obsidianModule.StateEffect || cmState.StateEffect;
const Transaction = obsidianModule.Transaction || cmState.Transaction;
const Decoration = obsidianModule.Decoration || cmView.Decoration;
const WidgetType = obsidianModule.WidgetType || cmView.WidgetType;

const REQUIRED_API = [
  "Plugin", "PluginSettingTab", "Setting", "Notice", "Modal", "ItemView", "MarkdownView",
  "EditorState", "EditorView", "StateField", "StateEffect", "Decoration", "WidgetType", "Transaction",
];
const apiValues = {
  Plugin, PluginSettingTab, Setting, Notice, Modal, ItemView, MarkdownView,
  EditorState, EditorView, StateField, StateEffect, Decoration, WidgetType, Transaction,
};
const missingApi = REQUIRED_API.filter((name) => typeof apiValues[name] === "undefined");
if (missingApi.length > 0) {
  console.error("[Review Assistant] 当前 Obsidian 缺少 API: " + missingApi.join(", "));
}

const INTERNAL_EVENT = "review-plugin.apply";
const VIEW_TYPE_REVIEW = "review-assistant-list";

const DEFAULT_SETTINGS = {
  enabled: true,
  reviewerName: "",
  trackChanges: false,
  // Chinese IMEs can leave a stray space when a candidate is picked with the
  // space bar; dropping it keeps suggestions clean. Can be turned off.
  ignoreImeSpaces: true,
};

function clearElement(element) {
  while (element.firstChild) element.removeChild(element.firstChild);
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function button(label, className, onClick) {
  const node = makeEl("button", className, label);
  node.type = "button";
  node.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick(event);
  });
  return node;
}

/**
 * Theme button with a short label ("接受" / "拒绝" / "删除" / "‹" / "›").
 * Styling is left to the theme — the plugin only makes it a little smaller —
 * because custom colours/backgrounds look foreign next to native buttons and
 * because an icon-only control renders as an empty box on some themes.
 */
function actionButton(label, title, onClick, extraClass) {
  const node = makeEl("button", "review-action-button" + (extraClass ? " " + extraClass : ""), label);
  node.type = "button";
  node.title = title;
  node.setAttribute("aria-label", title);
  // These controls act on a selection made in the editor. Prevent the button
  // from taking focus on mouse down; otherwise CodeMirror blurs and collapses
  // the selection before the click handler can read it.
  node.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  node.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick(event);
  });
  return node;
}

function truncate(text, max) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
}

function authorLabel(author, time) {
  return (author || "匿名审阅者") + " · " + ReviewCore.formatTime(time);
}

/** Text that describes one linked position ("hello", "world", "插入点"). */
function rangeLabelText(range, record) {
  if (!range) return "";
  if (range.lost) return "位置失效";
  if (range.quote) return range.quote;
  // Deletions/insertions store their span in `text`, not in `quote`.
  if (record && record.text && range.from !== range.to) return record.text;
  if (record && record.kind === "insert") return "（插入点）";
  return "";
}

/** Attribute reader that works with both real DOM nodes and light stubs. */
function attr(node, name) {
  if (!node) return null;
  if (typeof node.getAttribute === "function") {
    const value = node.getAttribute(name);
    if (value !== null && value !== undefined) return value;
  }
  const camel = name.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
  const datasetKey = camel.replace(/^data/, "").replace(/^[A-Z]/, (c) => c.toLowerCase());
  if (node.dataset && node.dataset[datasetKey] !== undefined) return node.dataset[datasetKey];
  return node[name] === undefined ? null : node[name];
}

/** Obsidian exposes the CodeMirror view on the editor wrapper; keep fallbacks. */
function getCMView(view) {
  if (!view || !view.editor) return null;
  const editor = view.editor;
  return editor.cm || editor.cmEditor || view.cmEditor || null;
}

/* ---------------------------------------------------------------- store -- */

const REVIEW_DATA_VERSION = 2;
const REVIEW_DIR = "reviews";
const REVIEW_BACKUP_PREFIX = "data.json.v1-";

// Shared read-only placeholder for notes without review data. Returning it
// keeps read paths from creating (and persisting) empty records for every note
// the user merely opens.
const EMPTY_DOCUMENT = Object.freeze({ changes: Object.freeze([]), comments: Object.freeze([]) });

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function safeReviewPath(path) {
  const value = String(path == null ? "" : path).replace(/\\/g, "/");
  if (!value || value.startsWith("/") || /^[A-Za-z]:/.test(value)) return null;
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return segments.join("/");
}

/** Vault-adapter wrapper; all persistence goes through Obsidian, never Node fs. */
class ReviewShardStorage {
  constructor(plugin) {
    this.plugin = plugin;
    const app = plugin && plugin.app;
    this.adapter = (app && (app.reviewStorage || (app.vault && app.vault.adapter))) || null;
    if (!this.adapter) throw new Error("当前 Obsidian 没有可用的 Vault 适配器");
  }

  async exists(path) {
    if (typeof this.adapter.exists === "function") return this.adapter.exists(path);
    try {
      await this.adapter.read(path);
      return true;
    } catch (_error) {
      return false;
    }
  }

  async read(path) {
    return this.adapter.read(path);
  }

  async write(path, value) {
    return this.adapter.write(path, String(value));
  }

  async rename(from, to) {
    if (typeof this.adapter.rename === "function") return this.adapter.rename(from, to);
    const value = await this.adapter.read(from);
    await this.adapter.write(to, value);
    return this.adapter.remove(from);
  }

  async remove(path) {
    if (typeof this.adapter.remove === "function") return this.adapter.remove(path);
    if (typeof this.adapter.delete === "function") return this.adapter.delete(path);
    throw new Error("Vault 适配器不支持删除：" + path);
  }

  async mkdir(path) {
    if (typeof this.adapter.mkdir !== "function") return true;
    return this.adapter.mkdir(path);
  }

  async ensureParent(path) {
    const normalized = String(path).replace(/\\/g, "/");
    const index = normalized.lastIndexOf("/");
    if (index <= 0) return;
    const directory = normalized.slice(0, index);
    const parts = directory.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? current + "/" + part : part;
      try {
        await this.mkdir(current);
      } catch (error) {
        // Vault adapters differ on mkdir(existing). The verified write below
        // is the authoritative check, so only ignore directory-creation noise.
      }
    }
  }

  async writeVerified(path, value) {
    const text = String(value);
    await this.ensureParent(path);
    await this.write(path, text);
    const readBack = await this.read(path);
    if (String(readBack) !== text) throw new Error("分片回读校验失败：" + path);
    return true;
  }
}

class ReviewStore {
  constructor(plugin) {
    this.plugin = plugin;
    this.storage = new ReviewShardStorage(plugin);
    // vault.adapter paths are vault-relative. data.json is managed by Obsidian
    // inside the plugin directory, so shards and backups must live there too.
    const manifestDir = plugin && plugin.manifest && plugin.manifest.dir
      ? String(plugin.manifest.dir).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
      : "";
    this.dataDir = manifestDir ? manifestDir + "/" : "";
    this.data = { version: REVIEW_DATA_VERSION, settings: {}, documents: {} };
    // Full review records loaded for this session, keyed by vault-relative path.
    this.records = new Map();
    this.loaded = new Set();
    this.dirty = new Set();
    this.loading = new Map();
    this.versions = new Map();
    // Documents whose legacy single-range records were already converted.
    this.normalized = new WeakSet();
    this.migrationError = null;
    this.legacyBackupPath = null;
    // All persistence mutations share one queue. Obsidian may emit rename,
    // delete and autosave events before the previous async write completes.
    this.writeChain = Promise.resolve();
  }

  async load() {
    const raw = await this.plugin.loadData();
    this.data = isPlainObject(raw) ? raw : {};
    if (!this.data.settings || typeof this.data.settings !== "object") this.data.settings = {};
    this.data.settings = Object.assign({}, DEFAULT_SETTINGS, this.data.settings);
    delete this.data.settings.reviewViewByDefault;
    delete this.data.settings.trackChangesOnOpen;

    if (!this.data.documents || typeof this.data.documents !== "object") this.data.documents = {};
    if (this.data.version !== REVIEW_DATA_VERSION || this.hasLegacyDocuments()) {
      await this.migrateLegacy();
      return;
    }

    // Version 2 startup intentionally does not scan or load shard files.
    for (const [path, entry] of Object.entries(this.data.documents)) {
      if (!safeReviewPath(path) || !isPlainObject(entry)) {
        delete this.data.documents[path];
        continue;
      }
      this.normalizeIndexEntry(entry);
    }
  }

  hasLegacyDocuments() {
    return Object.values(this.data.documents || {}).some(
      (entry) => isPlainObject(entry) && (Array.isArray(entry.changes) || Array.isArray(entry.comments))
    );
  }

  normalizeIndexEntry(entry) {
    const changes = Number(entry.changes);
    const comments = Number(entry.comments);
    entry.changes = Number.isFinite(changes) && changes > 0 ? Math.floor(changes) : 0;
    entry.comments = Number.isFinite(comments) && comments > 0 ? Math.floor(comments) : 0;
    if (!entry.updatedAt || typeof entry.updatedAt !== "string") entry.updatedAt = new Date(0).toISOString();
    return entry;
  }

  shardPath(path) {
    const safePath = safeReviewPath(path);
    if (!safePath) throw new Error("不安全的笔记路径：" + String(path));
    return this.dataDir + REVIEW_DIR + "/" + safePath + ".json";
  }

  backupPath() {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return this.dataDir + REVIEW_BACKUP_PREFIX + stamp + ".json";
  }

  makeIndexEntry(record) {
    return {
      changes: Array.isArray(record.changes) ? record.changes.length : 0,
      comments: Array.isArray(record.comments) ? record.comments.length : 0,
      updatedAt: new Date().toISOString(),
    };
  }

  makeShard(path, record) {
    return {
      version: REVIEW_DATA_VERSION,
      path: path,
      changes: record.changes,
      comments: record.comments,
      counters: record.counters || {},
    };
  }

  parseShard(path, text) {
    let parsed;
    try {
      parsed = JSON.parse(String(text));
    } catch (error) {
      throw new Error("审阅分片格式损坏：" + path + " (" + error.message + ")");
    }
    if (!isPlainObject(parsed) || parsed.version !== REVIEW_DATA_VERSION) {
      throw new Error("审阅分片版本不支持：" + path);
    }
    if (parsed.path !== undefined && parsed.path !== path) {
      throw new Error("审阅分片路径不匹配：" + path);
    }
    if (!Array.isArray(parsed.changes) || !Array.isArray(parsed.comments)) {
      throw new Error("审阅分片缺少修订或批注数组：" + path);
    }
    return {
      changes: parsed.changes,
      comments: parsed.comments,
      counters: isPlainObject(parsed.counters) ? parsed.counters : {},
    };
  }

  async hydrate(path) {
    const safePath = safeReviewPath(path);
    if (!safePath) return EMPTY_DOCUMENT;
    if (this.records.has(safePath)) return this.records.get(safePath);
    if (this.loading.has(safePath)) return this.loading.get(safePath);
    const promise = this.loadShard(safePath);
    this.loading.set(safePath, promise);
    try {
      return await promise;
    } finally {
      this.loading.delete(safePath);
    }
  }

  async loadShard(path) {
    const shardPath = this.shardPath(path);
    const entry = this.data.documents[path];
    let text;
    try {
      text = await this.storage.read(shardPath);
    } catch (error) {
      if (entry && (entry.changes > 0 || entry.comments > 0)) {
        throw new Error(
          "审阅分片无法读取，已保留索引等待恢复：" + shardPath +
          " (" + (error && error.message ? error.message : String(error)) + ")"
        );
      }
      const empty = { changes: [], comments: [], counters: {} };
      this.records.set(path, empty);
      this.loaded.add(path);
      return empty;
    }
    const record = this.parseShard(path, text);
    this.normalizeDocument(record);
    this.records.set(path, record);
    this.loaded.add(path);
    return record;
  }

  async documentAsync(path) {
    const safePath = safeReviewPath(path);
    if (!safePath) return EMPTY_DOCUMENT;
    if (this.records.has(safePath)) return this.records.get(safePath);
    const indexEntry = this.data.documents[safePath];
    if (!indexEntry) {
      const empty = { changes: [], comments: [], counters: {} };
      this.records.set(safePath, empty);
      this.loaded.add(safePath);
      return empty;
    }
    return this.hydrate(safePath);
  }

  get settings() {
    return this.data.settings;
  }

  /** Migrate legacy single-range records once per stored document. */
  normalizeDocument(record) {
    if (!record || typeof record !== "object") return;
    if (!Array.isArray(record.changes)) record.changes = [];
    if (!Array.isArray(record.comments)) record.comments = [];
    if (this.normalized.has(record)) return;
    for (const item of record.comments) {
      if (item && typeof item === "object") ReviewCore.normalizeComment(item);
    }
    for (const item of record.changes) {
      if (item && typeof item === "object") ReviewCore.normalizeComment(item);
    }
    this.ensureNumbers(record);
    this.normalized.add(record);
  }

  ensureNumbers(record) {
    if (!record.counters || typeof record.counters !== "object") {
      record.counters = {};
    }
    const groups = [
      ["insert", record.changes.filter((item) => item.kind === "insert")],
      ["delete", record.changes.filter((item) => item.kind !== "insert")],
      ["comment", record.comments],
    ];
    for (const [kind, items] of groups) {
      let max = Number.isInteger(record.counters[kind]) ? record.counters[kind] : 0;
      for (const item of items) {
        if (item && Number.isInteger(item.num) && item.num > max) max = item.num;
      }
      for (const item of items) {
        if (!item) continue;
        if (!Number.isInteger(item.num) || item.num <= 0) {
          max += 1;
          item.num = max;
        }
      }
      record.counters[kind] = max;
    }
    return record;
  }

  nextNumber(record, kind) {
    this.ensureNumbers(record);
    record.counters[kind] = (record.counters[kind] || 0) + 1;
    return record.counters[kind];
  }

  /** Stored record without side effects (never allocates a storage entry). */
  peek(path) {
    const safePath = safeReviewPath(path);
    if (!safePath) return EMPTY_DOCUMENT;
    const record = this.records.get(safePath);
    if (!record) return EMPTY_DOCUMENT;
    this.normalizeDocument(record);
    return record;
  }

  /** Stored record for writing; creates the entry on first write. */
  document(path) {
    const safePath = safeReviewPath(path);
    if (!safePath) throw new Error("不安全的笔记路径：" + String(path));
    let record = this.records.get(safePath);
    if (!record) {
      record = { changes: [], comments: [], counters: {} };
      this.records.set(safePath, record);
      this.loaded.add(safePath);
    }
    this.normalizeDocument(record);
    if (!this.data.documents[safePath] && (record.changes.length > 0 || record.comments.length > 0)) {
      this.data.documents[safePath] = this.makeIndexEntry(record);
      this.dirty.add(safePath);
    }
    return record;
  }

  version(path) {
    return this.versions.get(path) || 0;
  }

  touch(path) {
    const next = this.version(path) + 1;
    this.versions.set(path, next);
    const safePath = safeReviewPath(path);
    if (safePath) this.dirty.add(safePath);
    return next;
  }

  hasData(path) {
    const record = this.records.get(path);
    return !!record && (record.changes.length > 0 || record.comments.length > 0);
  }

  isEmptyRecord(record) {
    return (
      !record ||
      typeof record !== "object" ||
      ((!Array.isArray(record.changes) || record.changes.length === 0) &&
        (!Array.isArray(record.comments) || record.comments.length === 0))
    );
  }

  async writeDirtyShards() {
    const paths = Array.from(this.dirty).filter((path) => safeReviewPath(path));
    for (const path of paths) {
      const record = this.records.get(path);
      const shardPath = this.shardPath(path);
      if (this.isEmptyRecord(record)) {
        if (await this.storage.exists(shardPath)) await this.storage.remove(shardPath);
        delete this.data.documents[path];
        this.records.delete(path);
        this.loaded.delete(path);
        this.dirty.delete(path);
        continue;
      }
      this.normalizeDocument(record);
      const text = JSON.stringify(this.makeShard(path, record), null, 2);
      await this.storage.writeVerified(shardPath, text);
      this.data.documents[path] = this.makeIndexEntry(record);
    }
  }

  /** Queue every write/mutation so save cannot race rename or delete. */
  enqueueWrite(operation) {
    const run = this.writeChain.then(operation);
    this.writeChain = run.catch(() => {});
    return run;
  }

  /** Write dirty shards first, then publish the compact index. */
  async saveNow() {
    await this.writeDirtyShards();
    await this.plugin.saveData(this.data);
    this.dirty.clear();
    if (this.plugin && typeof this.plugin.invalidateResolved === "function") {
      this.plugin.invalidateResolved();
    }
  }

  async save() {
    return this.enqueueWrite(() => this.saveNow());
  }

  async clear(path) {
    return this.enqueueWrite(async () => {
      const safePath = safeReviewPath(path);
      if (!safePath) return;
      const shardPath = this.shardPath(safePath);
      if (await this.storage.exists(shardPath)) await this.storage.remove(shardPath);
      this.records.delete(safePath);
      this.loaded.delete(safePath);
      this.dirty.delete(safePath);
      delete this.data.documents[safePath];
      this.touch(safePath);
      await this.saveNow();
    });
  }

  async migrateLegacy() {
    this.migrationError = null;
    const legacy = cloneJson(this.data);
    const legacyDocuments = isPlainObject(legacy.documents) ? legacy.documents : {};
    this.legacyBackupPath = this.backupPath();
    try {
      const backupText = JSON.stringify(legacy, null, 2);
      await this.storage.writeVerified(this.legacyBackupPath, backupText);

      const migratedDocuments = {};
      for (const [path, legacyRecord] of Object.entries(legacyDocuments)) {
        if (!safeReviewPath(path) || !isPlainObject(legacyRecord)) continue;
        const record = {
          changes: Array.isArray(legacyRecord.changes) ? legacyRecord.changes : [],
          comments: Array.isArray(legacyRecord.comments) ? legacyRecord.comments : [],
          counters: isPlainObject(legacyRecord.counters) ? legacyRecord.counters : {},
        };
        this.normalizeDocument(record);
        if (this.isEmptyRecord(record)) continue;
        const shardPath = this.shardPath(path);
        const text = JSON.stringify(this.makeShard(path, record), null, 2);
        await this.storage.writeVerified(shardPath, text);
        const verified = this.parseShard(path, await this.storage.read(shardPath));
        if (
          verified.changes.length !== record.changes.length ||
          verified.comments.length !== record.comments.length
        ) {
          throw new Error("分片记录数校验失败：" + shardPath);
        }
        migratedDocuments[path] = this.makeIndexEntry(record);
        this.records.set(path, record);
        this.loaded.add(path);
      }

      this.data.version = REVIEW_DATA_VERSION;
      this.data.documents = migratedDocuments;
      await this.plugin.saveData(this.data);
      this.dirty.clear();
    } catch (error) {
      this.migrationError = error;
      this.data = legacy;
      this.records.clear();
      this.loaded.clear();
      this.dirty.clear();
      console.error("[Review Assistant] 审阅数据迁移失败，保留旧格式以便重试:", error);
    }
  }

  async ensureShardForMove(path) {
    const record = await this.documentAsync(path);
    const shardPath = this.shardPath(path);
    if (this.isEmptyRecord(record)) return false;
    if (this.dirty.has(path) || !(await this.storage.exists(shardPath))) {
      const text = JSON.stringify(this.makeShard(path, record), null, 2);
      await this.storage.writeVerified(shardPath, text);
      this.data.documents[path] = this.makeIndexEntry(record);
    }
    return true;
  }

  async renameDocument(oldPath, newPath) {
    return this.enqueueWrite(() => this.renameDocumentNow(oldPath, newPath));
  }

  async renameDocumentNow(oldPath, newPath) {
    const oldSafe = safeReviewPath(oldPath);
    const newSafe = safeReviewPath(newPath);
    if (!oldSafe || !newSafe || oldSafe === newSafe) return;
    const oldShard = this.shardPath(oldSafe);
    const newShard = this.shardPath(newSafe);
    const hasOldIndex = !!this.data.documents[oldSafe];
    const hasOldShard = await this.storage.exists(oldShard);
    if (!hasOldIndex && !hasOldShard && !this.records.has(oldSafe)) return;

    const record = await this.documentAsync(oldSafe);
    if (this.isEmptyRecord(record)) {
      if (hasOldShard) await this.storage.remove(oldShard);
      this.records.delete(oldSafe);
      this.loaded.delete(oldSafe);
      this.dirty.delete(oldSafe);
      delete this.data.documents[oldSafe];
      await this.saveNow();
      return;
    }

    await this.ensureShardForMove(oldSafe);
    const oldIndexEntry = this.data.documents[oldSafe];
    const oldRecord = this.records.get(oldSafe);
    const oldWasLoaded = this.loaded.has(oldSafe);

    // Write the destination before touching the source. If the index cannot
    // be published, remove only the new copy and leave all old state intact.
    record.path = newSafe;
    const text = JSON.stringify(this.makeShard(newSafe, record), null, 2);
    await this.storage.writeVerified(newShard, text);
    this.data.documents[newSafe] = this.makeIndexEntry(record);
    delete this.data.documents[oldSafe];
    try {
      await this.plugin.saveData(this.data);
    } catch (error) {
      if (await this.storage.exists(newShard)) await this.storage.remove(newShard);
      if (oldIndexEntry) this.data.documents[oldSafe] = oldIndexEntry;
      else delete this.data.documents[oldSafe];
      delete this.data.documents[newSafe];
      record.path = oldSafe;
      this.records.delete(newSafe);
      if (oldRecord) this.records.set(oldSafe, oldRecord);
      if (oldWasLoaded) this.loaded.add(oldSafe);
      throw error;
    }

    if (oldShard !== newShard && await this.storage.exists(oldShard)) {
      await this.storage.remove(oldShard);
    }
    this.records.delete(oldSafe);
    this.records.set(newSafe, record);
    this.loaded.delete(oldSafe);
    this.loaded.add(newSafe);
    this.dirty.delete(oldSafe);
  }

  async removeDocument(path) {
    return this.enqueueWrite(async () => {
      const safePath = safeReviewPath(path);
      if (!safePath) return;
      const shardPath = this.shardPath(safePath);
      if (await this.storage.exists(shardPath)) await this.storage.remove(shardPath);
      this.records.delete(safePath);
      this.loaded.delete(safePath);
      this.dirty.delete(safePath);
      delete this.data.documents[safePath];
      await this.saveNow();
    });
  }
}

/* ------------------------------------------------------------- widgets -- */

/**
 * Widget equality must be based on a snapshot taken when the widget is built.
 * Stored records are refreshed in place, so comparing `this.change.text` with
 * the (same) live record would always match and CodeMirror would keep the old
 * DOM — a suggestion that keeps growing would stay frozen at its first render.
 */
class InsertWidget extends WidgetType {
  constructor(change, plugin) {
    super();
    this.change = change;
    this.plugin = plugin;
    this.recordId = change.id;
    this.text = change.text == null ? "" : String(change.text);
    this.author = authorLabel(change.author, change.time);
  }

  eq(other) {
    return (
      other.recordId === this.recordId &&
      other.text === this.text &&
      other.author === this.author
    );
  }

  toDOM() {
    const node = makeEl("span", "rv-insert");
    // No "+" prefix: like deletions, the suggestion is marked by the numbered
    // badge that follows it ("增1"), and the text itself stays highlighted.
    // The text is deliberately not clickable — only the badge jumps to the
    // panel, exactly like deletions and comments.
    const text = this.text.length > 0
      ? this.text.replace(/\r/g, "").replace(/\n/g, "↵")
      : "（空建议）";
    node.appendChild(makeEl("span", "rv-insert-text", text));
    node.setAttribute("data-review-id", this.recordId);
    node.title = "新增建议 · " + this.author;
    return node;
  }

  /**
   * Let CodeMirror handle clicks: the suggestion is a zero-width widget, so a
   * click cannot land "inside" the text, but ignoring the event would leave
   * the editor without a caret at all. Passing it through puts the caret on
   * the insertion point, next to the suggested text.
   */
  ignoreEvent() {
    return false;
  }
}

class CommentWidget extends WidgetType {
  constructor(comment, plugin) {
    super();
    this.comment = comment;
    this.plugin = plugin;
    this.recordId = comment.id;
    this.text = comment.text == null ? "" : String(comment.text);
    this.author = authorLabel(comment.author, comment.time);
  }

  eq(other) {
    return (
      other.recordId === this.recordId &&
      other.text === this.text &&
      other.author === this.author
    );
  }

  toDOM() {
    const node = makeEl("span", "rv-comment-pin", "〔批注〕");
    node.setAttribute("data-review-id", this.recordId);
    node.title = truncate(this.text, 160) + " · " + this.author;
    node.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.plugin.revealReviewItem(this.recordId);
    });
    return node;
  }

  ignoreEvent() {
    return true;
  }
}

/**
 * Numbered superscript badge ("注1" / "删1" / "增1") shown right after a
 * commented, deleted or inserted range. The number matches the card order in
 * the review panel, and clicking the badge reveals that card.
 *
 * Multi-position records additionally get a linked-position marker after the
 * badge ("1/3": this is position 1 of 3 places that share one record). The
 * marker appears on *every* live position — revisions and comments behave the
 * same way — and clicking it jumps to the next position in the document.
 */
class BadgeWidget extends WidgetType {
  constructor(record, kind, index, plugin, path, rangeIndex, rangeTotal) {
    super();
    this.record = record;
    this.kind = kind;
    this.index = index;
    this.plugin = plugin;
    this.path = path;
    this.rangeIndex = rangeIndex || 0;
    this.rangeTotal = rangeTotal || 1;
    // Fixed per-record number: deleting another record must not renumber this.
    this.num = Number.isInteger(record.num) ? record.num : index + 1;
    // Snapshot of everything the DOM renders (see the note on InsertWidget).
    this.recordId = record.id;
    this.text = record.text == null ? "" : String(record.text);
    this.author = authorLabel(record.author, record.time);
    this.rangeCount = Array.isArray(record.ranges) ? record.ranges.length : 1;
  }

  eq(other) {
    return (
      other.kind === this.kind &&
      other.index === this.index &&
      other.num === this.num &&
      other.recordId === this.recordId &&
      other.text === this.text &&
      other.author === this.author &&
      other.rangeIndex === this.rangeIndex &&
      other.rangeTotal === this.rangeTotal &&
      other.rangeCount === this.rangeCount
    );
  }

  toDOM() {
    const labels = { comment: "注", delete: "删", insert: "增" };
    const titles = { comment: "批注", delete: "删除建议", insert: "新增建议" };
    const total = this.rangeTotal;
    const node = makeEl("span", "rv-badge rv-badge-" + this.kind);
    node.appendChild(makeEl("span", "rv-badge-num", labels[this.kind] + this.num));

    if (total > 1) {
      const marker = makeEl(
        "span",
        "rv-badge-link",
        this.rangeIndex + 1 + "/" + total
      );
      marker.title =
        "同一" + titles[this.kind] + "共 " + total + " 处 · 当前第 " + (this.rangeIndex + 1) +
        " 处 · 点击跳到下一处";
      marker.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.plugin.stepRange(this.path, this.recordId, 1);
      });
      node.appendChild(marker);
    }

    node.setAttribute("data-review-id", this.recordId);
    node.title =
      titles[this.kind] +
      (total > 1 ? " · 共 " + total + " 处关联位置（第 " + (this.rangeIndex + 1) + " 处）" : "") +
      " · 点击在审阅面板中定位 · " +
      (this.kind === "comment"
        ? truncate(this.text, 120)
        : truncate(this.text, 120) + " · " + this.author);
    node.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.plugin.revealReviewItem(this.recordId);
    });
    // Right-click works directly on the badge: accept / reject a revision, or
    // delete a comment without opening the panel.
    node.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.plugin.showBadgeMenu(this.kind, this.path, this.recordId, event);
    });
    return node;
  }

  ignoreEvent() {
    return true;
  }
}

/** A visible paragraph-mark marker for a tracked line-break deletion. */
class NewlineDeleteWidget extends WidgetType {
  constructor(change, plugin) {
    super();
    this.change = change;
    this.plugin = plugin;
    this.recordId = change.id;
    this.author = authorLabel(change.author, change.time);
  }

  eq(other) {
    return other.recordId === this.recordId && other.author === this.author;
  }

  toDOM() {
    const node = makeEl("span", "rv-delete-newline", "↵");
    node.setAttribute("data-review-id", this.recordId);
    node.title = "删除换行 · " + this.author;
    node.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.plugin.revealReviewItem(this.recordId);
    });
    return node;
  }

  ignoreEvent() {
    return true;
  }
}

/* ------------------------------------------------------ selection bar -- */

/**
 * Floating "add / remove comment" actions shown while the review panel is
 * visible and the user has a non-empty selection in a markdown editor.
 * mousedown is prevented so clicking a button never collapses the selection.
 */
class SelectionToolbar {
  constructor(plugin) {
    this.plugin = plugin;
    this.el = null;
    this.visible = false;
  }

  ensure() {
    if (this.el) return this.el;
    const el = makeEl("div", "review-selection-toolbar");
    el.appendChild(
      button("添加批注", "review-selection-button", () => this.plugin.addCommentFromSelection())
    );
    el.appendChild(
      button("去除批注", "review-selection-button", () => this.plugin.removeCommentFromSelection())
    );
    el.addEventListener("mousedown", (event) => event.preventDefault());
    if (typeof document !== "undefined" && document.body) document.body.appendChild(el);
    this.el = el;
    this.hide();
    return el;
  }

  show(left, top) {
    // The review panel is the only context in which selection annotations are
    // available. Check at the display boundary too, so gesture/keyboard paths
    // cannot briefly create or reveal the toolbar after the panel was hidden.
    if (!this.plugin.isReviewPanelVisible()) {
      this.hide();
      return false;
    }
    const el = this.ensure();
    el.style.display = "flex";
    el.style.left = Math.round(left) + "px";
    el.style.top = Math.round(top) + "px";
    this.visible = true;
    return true;
  }

  hide() {
    if (this.el) this.el.style.display = "none";
    this.visible = false;
  }

  destroy() {
    if (!this.el) return;
    if (typeof this.el.remove === "function") this.el.remove();
    else if (this.el.parentNode && typeof this.el.parentNode.removeChild === "function") {
      this.el.parentNode.removeChild(this.el);
    }
    this.el = null;
    this.visible = false;
  }
}

/* -------------------------------------------------------------- modals -- */

class CommentModal extends Modal {
  constructor(app, onSubmit, onAppend) {
    super(app);
    this.onSubmit = onSubmit;
    this.onAppend = onAppend;
    this.existingComments = [];
  }

  onOpen() {
    const content = this.contentEl;
    content.addClass("review-modal");
    content.appendChild(makeEl("h2", null, "添加批注"));

    if (this.quote) {
      const quoted = makeEl("blockquote", "review-quote", truncate(this.quote, 200) || "（光标位置）");
      content.appendChild(quoted);
    }

    const input = makeEl("textarea", "review-comment-input");
    input.placeholder = "写下你的批注…";
    input.rows = 5;
    content.appendChild(input);

    const actions = makeEl("div", "review-modal-actions");
    actions.appendChild(button("取消", null, () => this.close()));
    actions.appendChild(
      button("添加批注", "mod-cta", () => {
        const value = input.value.trim();
        if (!value) {
          new Notice("批注内容不能为空");
          return;
        }
        this.onSubmit(value);
        this.close();
      })
    );
    content.appendChild(actions);

    // Multi-position comments: attach the current selection to an existing
    // comment instead of creating a new one.
    if (this.existingComments.length > 0 && this.onAppend) {
      const linked = makeEl("div", "review-modal-linked");
      linked.appendChild(
        makeEl("h3", null, "追加到已有批注（同一批注关联多个位置）")
      );
      for (const item of this.existingComments) {
        const label = item.quote
          ? item.label + " · " + truncate(item.quote, 40)
          : item.label;
        linked.appendChild(
          button(label, "review-linked-button", () => {
            this.onAppend(item.id);
            this.close();
          })
        );
      }
      content.appendChild(linked);
    }

    input.focus();
  }

  onClose() {
    clearElement(this.contentEl);
  }
}

class ConfirmModal extends Modal {
  constructor(app, message, onConfirm) {
    super(app);
    this.message = message;
    this.onConfirm = onConfirm;
  }

  onOpen() {
    const content = this.contentEl;
    content.appendChild(makeEl("h2", null, "确认操作"));
    content.appendChild(makeEl("p", null, this.message));
    const actions = makeEl("div", "review-modal-actions");
    actions.appendChild(button("取消", null, () => this.close()));
    actions.appendChild(
      button("确认", "mod-warning", () => {
        this.onConfirm();
        this.close();
      })
    );
    content.appendChild(actions);
  }

  onClose() {
    clearElement(this.contentEl);
  }
}

/* ----------------------------------------------------------- list view -- */

class ReviewListView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.focusedId = null;
  }

  getViewType() {
    return VIEW_TYPE_REVIEW;
  }

  getDisplayText() {
    return "审阅";
  }

  getIcon() {
    return "message-square";
  }

  async onOpen() {
    this.plugin.listView = this;
    // A badge/widget click may request focus before the panel finishes
    // opening; apply the pending highlight here.
    if (this.plugin.focusedId) this.focusedId = this.plugin.focusedId;
    this.render();
  }

  async onClose() {
    if (this.plugin.listView === this) this.plugin.listView = null;
    if (!this.plugin.unloading) setTimeout(() => this.plugin.ensureReviewLeaf(false), 50);
  }

  render() {
    const root = this.contentEl;
    if (!root) return;

    const settings = this.plugin.store.settings;
    const context = this.plugin.activeContext();
    const trackingActive = !!settings.trackChanges && !!this.plugin.supportsTracking;
    const trackingLabel = this.plugin.supportsTracking
      ? trackingActive
        ? "跟踪中"
        : "跟踪"
      : "跟踪不可用";
    const trackingTitle = this.plugin.supportsTracking
      ? trackingActive
        ? "停止修订跟踪"
        : "开始修订跟踪"
      : this.plugin.trackingProblem || "当前环境无法跟踪修订";
    const path = context ? context.path : null;
    const resolved = context ? this.plugin.resolveDocument(path, context.cm) : null;
    const changes = resolved ? resolved.changes : [];
    const comments = resolved ? resolved.comments : [];
    const openComments = comments.filter((comment) => !comment.resolved).length;
    const pendingChanges = changes.filter((change) => change.status === "pending" && !change.lost).length;

    // Rebuilding every card on each keystroke is the panel's biggest cost and
    // the sidebar is narrow, so identical content is never re-rendered.
    const signature = [
      path,
      settings.enabled,
      settings.trackChanges,
      this.plugin.supportsTracking,
      this.plugin.trackingProblem || "",
      this.plugin.store.version(path || ""),
      changes.length,
      comments.length,
      pendingChanges,
      openComments,
      this.focusedId,
    ].join("|");
    if (this.lastSignature === signature && root.firstChild) return;
    this.lastSignature = signature;

    const scrollTop = typeof root.scrollTop === "number" ? root.scrollTop : 0;
    clearElement(root);
    root.addClass("review-list");

    const header = makeEl("div", "review-list-header");
    header.appendChild(
      makeEl("strong", "review-list-title", context ? context.file.basename : "未打开笔记")
    );
    root.appendChild(header);

    const actions = makeEl("div", "review-list-actions");
    actions.appendChild(
      actionButton(
        trackingLabel,
        trackingTitle,
        () => this.plugin.toggleTracking(),
        trackingActive ? "is-active" : undefined
      )
    );
    actions.appendChild(
      actionButton("合并", "合并相邻修订", () => this.plugin.compactRevisions())
    );
    actions.appendChild(
      actionButton("全接受", "接受全部修订", () => this.plugin.applyAll("accept"), "mod-cta")
    );
    actions.appendChild(
      actionButton("全拒绝", "拒绝全部修订", () => this.plugin.applyAll("reject"))
    );
    root.appendChild(actions);

    if (!context) {
      root.appendChild(makeEl("p", "review-empty", "打开一篇笔记后即可查看批注与修订。"));
      return;
    }

    const commentSection = makeEl("section", "review-section");
    commentSection.appendChild(this.renderSectionHead("批注", comments.length));
    if (comments.length === 0) {
      commentSection.appendChild(makeEl("p", "review-empty", "暂无批注。选中文本后运行“添加批注”命令。"));
    } else {
      comments.forEach((comment, index) =>
        commentSection.appendChild(this.renderComment(path, comment, index))
      );
    }
    root.appendChild(commentSection);

    const changeSection = makeEl("section", "review-section");
    changeSection.appendChild(this.renderSectionHead("修订", changes.length));
    if (changes.length === 0) {
      changeSection.appendChild(
        makeEl("p", "review-empty", "暂无修订。进入审阅视图并开启跟踪后，编辑即会留痕。")
      );
    } else {
      changes.forEach((change, index) =>
        changeSection.appendChild(this.renderChange(path, change, index))
      );
    }
    root.appendChild(changeSection);

    if (scrollTop && typeof root.scrollTop === "number") root.scrollTop = scrollTop;
  }

  renderSectionHead(title, count) {
    const head = makeEl("h3", "review-section-title");
    head.appendChild(makeEl("span", null, title));
    head.appendChild(makeEl("span", "review-count", String(count)));
    return head;
  }

  /** Fixed record number, falling back to the position for legacy data. */
  numberOf(record, index) {
    return Number.isInteger(record.num) ? record.num : index + 1;
  }

  /**
   * Compact navigator for linked positions: ‹ / "k/n" picker / ›.
   * Plain text arrows keep every theme readable (SVG icons render as empty
   * boxes on some themes) and the picker opens a menu that jumps straight to
   * a specific position.
   */
  renderRangeNav(path, id, ranges, record) {
    const cursor = this.plugin.rangeCursor[id] || 0;
    const nav = makeEl("div", "review-range-nav");
    nav.appendChild(
      actionButton("‹", "上一处", () => this.plugin.stepRange(path, id, -1), "review-range-button")
    );

    const picker = actionButton(
      cursor + 1 + "/" + ranges.length,
      "跳转到指定位置",
      (event) => {
        const Menu = obsidianModule.Menu;
        if (typeof Menu !== "function") {
          // No menu API available: stepping is still a valid jump.
          this.plugin.stepRange(path, id, 1);
          return;
        }
        const live = this.plugin.rangeCursor[id];
        const active = Number.isInteger(live) ? live : cursor;
        const menu = new Menu();
        ranges.forEach((range, index) => {
          menu.addItem((item) => {
            item.setTitle(
              index + 1 + "/" + ranges.length + " · " +
                (truncate(rangeLabelText(range, record), 30) || "插入点")
            );
            item.setChecked(index === active);
            item.onClick(() => this.plugin.jumpToRange(path, id, index));
          });
        });
        menu.showAtMouseEvent(event);
      },
      "review-range-picker"
    );
    picker.setAttribute("data-review-id", id);
    nav.appendChild(picker);

    nav.appendChild(
      actionButton("›", "下一处", () => this.plugin.stepRange(path, id, 1), "review-range-button")
    );
    return nav;
  }

  /** Text of the position the card currently points at. */
  renderQuoteRow(id, ranges, cursor, record, emptyLabel) {
    const range = ranges[cursor] || ranges[0];
    const text = truncate(rangeLabelText(range, record), 120) || emptyLabel;
    const row = makeEl("div", "review-quote", text);
    row.setAttribute("data-review-quote", id);
    return row;
  }

  /**
   * One compact line: the current position's text on the left and, for
   * multi-position records, the ‹ 1/N ▾ › navigator on the right.
   */
  renderPositionBar(path, record, ranges, cursor, emptyLabel) {
    const bar = makeEl("div", "review-position-bar");
    bar.appendChild(this.renderQuoteRow(record.id, ranges, cursor, record, emptyLabel));
    if (ranges.length > 1) bar.appendChild(this.renderRangeNav(path, record.id, ranges, record));
    return bar;
  }

  /** Shared meta row: tag, author and position state. */
  renderMeta(record, tagText, tagClass, ranges) {
    const meta = makeEl("div", "review-meta");
    meta.appendChild(makeEl("span", "review-tag " + tagClass, tagText));
    meta.appendChild(makeEl("span", "review-author", authorLabel(record.author, record.time)));
    if (record.lost) meta.appendChild(makeEl("span", "review-lost", "位置失效"));
    else if (ranges.some((range) => range.lost)) {
      meta.appendChild(makeEl("span", "review-lost", "部分失效"));
    }
    return meta;
  }

  renderComment(path, comment, index) {
    const cardClass =
      "review-card" +
      (comment.resolved ? " is-resolved" : "") +
      (this.focusedId === comment.id ? " is-focused" : "");
    const card = makeEl("div", cardClass);
    card.setAttribute("data-review-id", comment.id);
    card.addEventListener("click", () => this.plugin.jumpTo(path, comment.id));

    const ranges = ReviewCore.recordRanges(comment);
    const cursor = this.plugin.rangeCursor[comment.id] || 0;
    card.appendChild(
      this.renderMeta(comment, "批注 " + this.numberOf(comment, index), "review-tag-comment", ranges)
    );
    card.appendChild(this.renderPositionBar(path, comment, ranges, cursor, "（光标位置）"));
    card.appendChild(makeEl("div", "review-body", comment.text));

    const actions = makeEl("div", "review-card-actions");
    actions.appendChild(
      actionButton(
        comment.resolved ? "重开" : "解决",
        comment.resolved ? "重新打开该批注" : "标记该批注为已解决",
        () => this.plugin.toggleComment(path, comment.id)
      )
    );
    actions.appendChild(
      actionButton("追加", "把当前选区追加到该批注", () =>
        this.plugin.appendSelectionToRecord(path, comment.id)
      )
    );
    actions.appendChild(
      actionButton("删除", "删除该批注", () => this.plugin.deleteComment(path, comment.id))
    );
    card.appendChild(actions);
    return card;
  }

  renderChange(path, change, index) {
    const cardClass =
      "review-card" +
      (this.focusedId === change.id ? " is-focused" : "");
    const card = makeEl("div", cardClass);
    card.setAttribute("data-review-id", change.id);
    card.addEventListener("click", () => this.plugin.jumpTo(path, change.id));

    const ranges = ReviewCore.recordRanges(change);
    const cursor = this.plugin.rangeCursor[change.id] || 0;
    const insert = change.kind === "insert";
    card.appendChild(
      this.renderMeta(
        change,
        (insert ? "新增 " : "删除 ") + this.numberOf(change, index),
        insert ? "review-tag-insert" : "review-tag-delete",
        ranges
      )
    );
    // Single-position revisions already show their text in the body; the
    // extra position line is only worth its height for linked positions.
    if (ranges.length > 1) {
      card.appendChild(this.renderPositionBar(path, change, ranges, cursor, "（插入点）"));
    }

    card.appendChild(makeEl("div", "review-body review-diff", truncate(change.text, 300)));

    const actions = makeEl("div", "review-card-actions");
    actions.appendChild(
      actionButton("接受", "接受该修订", () => this.plugin.applyChange(path, change.id, "accept"), "mod-cta")
    );
    actions.appendChild(
      actionButton("拒绝", "拒绝该修订", () => this.plugin.applyChange(path, change.id, "reject"))
    );
    actions.appendChild(
      actionButton("追加", "把当前选区追加到该修订", () =>
        this.plugin.appendSelectionToRecord(path, change.id)
      )
    );
    actions.appendChild(
      actionButton("删除", "删除该修订（保留正文）", () =>
        this.plugin.deleteChange(path, change.id), "mod-warning"
      )
    );
    card.appendChild(actions);
    return card;
  }
}

/* ------------------------------------------------------------- settings -- */

class ReviewSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const container = this.containerEl;
    clearElement(container);
    container.appendChild(makeEl("h2", null, "审阅助手设置"));

    new Setting(container)
      .setName("启用审阅功能")
      .setDesc("关闭后，所有笔记按普通方式编辑，不显示任何审阅标记。")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.store.settings.enabled).onChange(async (value) => {
          this.plugin.store.settings.enabled = value;
          await this.plugin.store.save();
          this.plugin.refreshEditors();
        })
      );

    new Setting(container)
      .setName("审阅者姓名")
      .setDesc("记录在新批注和修订上的作者名，留空则显示为“匿名审阅者”。")
      .addText((text) =>
        text
          .setPlaceholder("匿名审阅者")
          .setValue(this.plugin.store.settings.reviewerName)
          .onChange(async (value) => {
            this.plugin.store.settings.reviewerName = value.trim();
            await this.plugin.store.save();
          })
      );

    this.plugin.ensureTrackingAvailable();
    const trackingReady = !!this.plugin.supportsTracking;
    new Setting(container)
      .setName("修订跟踪")
      .setDesc(
        trackingReady
          ? "开启后，输入的文字会写入正文并标记为新增建议（拒绝时删除）；删除的文字保留在正文中并标记为删除建议。关闭时编辑照常写入正文。批注与已有修订标记始终可见。"
          : "当前 Obsidian 加载的 CodeMirror 缺少事务过滤器，修订跟踪不可用。" +
            (this.plugin.trackingProblem ? " " + this.plugin.trackingProblem : "")
      )
      .addToggle((toggle) => {
        if (typeof toggle.setDisabled === "function") toggle.setDisabled(!trackingReady);
        toggle.setValue(trackingReady && this.plugin.store.settings.trackChanges).onChange(async (value) => {
          if (!this.plugin.supportsTracking) {
            new Notice(this.plugin.trackingProblem || "当前 Obsidian 版本不支持修订跟踪");
            return;
          }
          this.plugin.store.settings.trackChanges = value;
          await this.plugin.store.save();
          this.plugin.refreshEditors();
        });
      });

    new Setting(container)
      .setName("忽略输入法提交的空格")
      .setDesc(
        "中文输入法用空格选词时，偶尔会在建议里留下一个多余空格。开启后，紧跟在中文字符后的连续空格不计入新增建议；若你需要保留这些空格，可关闭此项。"
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.store.settings.ignoreImeSpaces).onChange(async (value) => {
          this.plugin.store.settings.ignoreImeSpaces = value;
          await this.plugin.store.save();
        })
      );

    new Setting(container)
      .setName("清除当前笔记的审阅数据")
      .setDesc("只删除本笔记的批注与修订记录，不修改笔记正文。")
      .addButton((item) =>
        item.setButtonText("清除").setWarning().onClick(() => {
          const context = this.plugin.activeContext();
          if (!context) {
            new Notice("请先打开一篇笔记");
            return;
          }
          new ConfirmModal(
            this.app,
            "确定清除《" + context.file.basename + "》的全部审阅数据吗？此操作不可撤销。",
            async () => {
              await this.plugin.store.clear(context.path);
              this.plugin.refreshEditors(context.path);
              new Notice("已清除该笔记的审阅数据");
            }
          ).open();
        })
      );
  }
}

/* -------------------------------------------------------------- plugin -- */

class ReviewPlugin extends Plugin {
  async onload() {
    try {
      await this.internalOnload();
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      console.error("[Review Assistant] 加载失败:", error);
      new Notice("审阅助手加载失败：" + message, 12000);
      throw error;
    }
  }

  async internalOnload() {
    this.store = new ReviewStore(this);
    await this.store.load();

    this.unloading = false;
    this.listView = null;
    this.saveTimer = null;
    this.refreshTimer = null;
    this.pendingPaths = new Set();
    this.focusedId = null;
    this.rangeCursor = {};
    this.applyingIds = new Set();
    this.applyingAll = false;
    this.listViewRenderTimer = null;
    this.selectionToolbar = new SelectionToolbar(this);
    this.pointerDown = false;
    this.shiftDown = false;
    this.pendingToolbarView = null;
    // Last non-empty selection per document: clicking a panel button blurs
    // the editor and collapses its selection, so "追加选区" falls back to it.
    this.lastSelection = null;
    // Last real caret position. Panel interaction can blur the editor and
    // report a synthetic caret at the document start, so cursor-based append
    // must prefer the position the user actually worked at.
    this.lastCursor = null;
    // Resolved records per path, keyed by document text + store version. The
    // panel, the status bar and the decorations all share one resolution pass.
    this.resolvedCache = new Map();
    this.statusBarText = null;
    // Set by filterTransaction when typed text became an in-document suggestion.
    this.pendingTrackedEdit = null;
    // Set only when an insertion suggestion is really deleted from the note.
    // A matching native undo may then reconstruct its visual suggestion.
    this.pendingInsertionRestore = null;
    // IME commit window: composition text is about to be replaced.
    this.compositionUntil = 0;
    // Paths whose record positions were just mapped through an edit.
    this.freshPositions = new Set();
    // Suggestion actions available to Ctrl+Z (deletions have no history entry).
    this.suggestionHistory = [];
    // Conservative native-history depth for builds without @codemirror/commands.
    this.nativeEditDepth = 0;
    this.trackingFilterRegistered = false;

    this.decorationEffect = StateEffect.define();
    const effect = this.decorationEffect;
    this.decorationField = StateField.define({
      create: () => Decoration.none,
      update: (value, transaction) => {
        let next = value.map(transaction.changes);
        for (const item of transaction.effects) {
          if (item.is(effect)) next = item.value;
        }
        return next;
      },
      provide:
        EditorView.decorations && typeof EditorView.decorations.from === "function"
          ? (field) => EditorView.decorations.from(field)
          : undefined,
    });

    this.supportsTracking =
      !!EditorState.transactionFilter && typeof EditorState.transactionFilter.of === "function";
    this.trackingProblem = this.supportsTracking
      ? null
      : "当前 Obsidian 没有可用的 CodeMirror 事务过滤器";
    this.trackingFilterRegistered = false;

    const extensions = [this.decorationField];
    if (this.supportsTracking) {
      extensions.push(this.makeTrackingFilterExtension());
      this.trackingFilterRegistered = true;
    }
    if (EditorView.updateListener && typeof EditorView.updateListener.of === "function") {
      extensions.push(EditorView.updateListener.of((update) => this.onEditorUpdate(update)));
    }
    const keymapExtension = this.makeTrackingKeymapExtension();
    if (keymapExtension) extensions.push(keymapExtension);
    this.registerEditorExtension(extensions);
    this.ensureTrackingAvailable();

    this.registerView(VIEW_TYPE_REVIEW, (leaf) => new ReviewListView(leaf, this));
    const ensureLeaf = (attempt) => {
      if (!this.ensureReviewLeaf(false) && attempt < 10) {
        setTimeout(() => ensureLeaf(attempt + 1), 300);
      }
    };
    ensureLeaf(0);

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.classList.add("review-status");
    this.statusBarEl.addEventListener("click", () => this.openReviewList());
    this.registerSelectionGestureListeners();

    this.addCommand({
      id: "toggle-track-changes",
      name: "开启 / 关闭修订跟踪",
      callback: () => this.toggleTracking(),
    });
    this.addCommand({
      id: "add-review-comment",
      name: "添加批注",
      editorCallback: (editor) => {
        const context = this.activeContext();
        if (!context) return;
        const from = editor.posToOffset(editor.getCursor("from"));
        const to = editor.posToOffset(editor.getCursor("to"));
        this.openCommentModal(context.path, from, to, editor.getSelection());
      },
    });
    this.addCommand({
      id: "remove-review-comments",
      name: "去除所选批注",
      editorCallback: (editor) => {
        const context = this.activeContext();
        if (!context) return;
        const from = editor.posToOffset(editor.getCursor("from"));
        const to = editor.posToOffset(editor.getCursor("to"));
        this.removeCommentsInSelection(context.path, from, to);
      },
    });
    this.addCommand({
      id: "accept-change-at-cursor",
      name: "接受光标处的修订",
      callback: () => this.applyAtCursor("accept"),
    });
    this.addCommand({
      id: "reject-change-at-cursor",
      name: "拒绝光标处的修订",
      callback: () => this.applyAtCursor("reject"),
    });
    this.addCommand({
      id: "compact-revisions",
      name: "合并当前笔记的相邻修订",
      callback: () => this.compactRevisions(),
    });
    this.addCommand({
      id: "accept-all-changes",
      name: "接受当前笔记的全部修订",
      callback: () => this.applyAll("accept"),
    });
    this.addCommand({
      id: "reject-all-changes",
      name: "拒绝当前笔记的全部修订",
      callback: () => this.applyAll("reject"),
    });
    this.addCommand({
      id: "open-review-list",
      name: "打开审阅列表面板",
      callback: () => this.openReviewList(),
    });

    // Shards are loaded on demand. The active document is the only one read
    // during startup; opening another note hydrates exactly that shard.
    const initialContext = this.activeContext();
    this.lastActivePath = initialContext ? initialContext.path : null;
    await this.hydratePath(this.lastActivePath);
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        // A first click on a panel button moves focus to the panel. Rebuilding
        // the panel here would remove the button before its `click` event fires.
        const context = this.activeContext();
        const path = context ? context.path : null;
        const changed = path !== this.lastActivePath;
        this.lastActivePath = path;
        this.hydratePath(path)
          .then(() => {
            if (changed) this.refreshEditors();
            this.updateStatusBar();
          })
          .catch((error) => this.reportStorageError(error));
      })
    );
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        const path = file && file.path ? file.path : (this.activeContext() || {}).path;
        this.hydratePath(path)
          .then(() => {
            this.refreshEditors();
            this.updateStatusBar();
          })
          .catch((error) => this.reportStorageError(error));
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        const path = file && file.path ? file.path : null;
        if (!path || !oldPath) return Promise.resolve();
        return this.store.renameDocument(oldPath, path).catch((error) => {
          this.reportStorageError(error);
          throw error;
        });
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!file || !file.path) return Promise.resolve();
        return this.store.removeDocument(file.path).catch((error) => {
          this.reportStorageError(error);
          throw error;
        });
      })
    );
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, view) => {
        if (!view || !view.file || !this.store.settings.enabled) return;
        const path = view.file.path;
        menu.addItem((item) => {
          item.setTitle("添加批注").setIcon("message-square").onClick(() => {
            const from = editor.posToOffset(editor.getCursor("from"));
            const to = editor.posToOffset(editor.getCursor("to"));
            this.openCommentModal(path, from, to, editor.getSelection());
          });
        });
        menu.addItem((item) => {
          item.setTitle("去除批注").setIcon("trash").onClick(() => {
            const from = editor.posToOffset(editor.getCursor("from"));
            const to = editor.posToOffset(editor.getCursor("to"));
            this.removeCommentsInSelection(path, from, to);
          });
        });
      })
    );

    this.register(() => {
      if (this.saveTimer) clearTimeout(this.saveTimer);
      if (this.refreshTimer) clearTimeout(this.refreshTimer);
      if (this.listViewRenderTimer) clearTimeout(this.listViewRenderTimer);
      if (this.selectionToolbar) this.selectionToolbar.destroy();
      this.resolvedCache.clear();
    });

    this.updateStatusBar();
  }

  onunload() {
    this.unloading = true;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_REVIEW)) leaf.detach();
  }

  ensureReviewLeaf(reveal) {
    const workspace = this.app.workspace;
    if (!workspace || typeof workspace.getLeftLeaf !== "function") return null;
    try {
      let leaf = (workspace.getLeavesOfType(VIEW_TYPE_REVIEW) || [])[0];
      if (!leaf) {
        leaf = workspace.getLeftLeaf(false);
        if (!leaf) return null;
        leaf.setViewState({ type: VIEW_TYPE_REVIEW, active: false });
      }
      if (reveal && workspace.revealLeaf) workspace.revealLeaf(leaf);
      return leaf;
    } catch (error) {
      // Workspace splits may not be ready during early plugin load.
      console.warn("[Review Assistant] 面板尚未就绪，稍后重试", error);
      return null;
    }
  }

  /* -- shard hydration -------------------------------------------------- */

  async hydratePath(path) {
    if (!path || !this.store || typeof this.store.documentAsync !== "function") return;
    if (this.store.records.has(path)) return this.store.peek(path);
    const record = await this.store.documentAsync(path);
    // Loading is not an edit. Re-anchoring may refresh records in memory, so
    // drop only the resolved cache; never queue a shard write or bump version.
    this.resolvedCache.delete(path);
    return record;
  }

  reportStorageError(error) {
    const message = error && error.message ? error.message : String(error);
    console.error("[Review Assistant] 审阅数据读写失败:", error);
    new Notice("审阅数据读写失败：" + message, 8000);
  }

  /* -- editor plumbing ------------------------------------------------- */

  activeContext() {
    // The editor package can become ready after the plugin starts. Retry here
    // instead of leaving the UI permanently stuck at "tracking" without a
    // registered transaction filter.
    this.ensureTrackingAvailable();
    const workspace = this.app.workspace;
    const usable = (view) => !!(view && view.file && view.editor && getCMView(view));
    let view = workspace.getActiveViewOfType(MarkdownView);
    if (!usable(view)) {
      const leaves = workspace.getLeavesOfType("markdown") || [];
      const leaf = leaves.find((item) => usable(item && item.view));
      view = leaf ? leaf.view : null;
    }
    if (!usable(view)) return null;
    const cm = getCMView(view);
    return { view: view, file: view.file, path: view.file.path, cm: cm };
  }

  getContextByPath(path) {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!view || !view.file || view.file.path !== path || !view.editor || !getCMView(view)) continue;
      return { view: view, file: view.file, path: path, cm: getCMView(view), leaf: leaf };
    }
    return null;
  }

  /* -- resolution cache -------------------------------------------------- */

  /**
   * Re-anchor the records of `path` once per document revision and share the
   * result between the decorations, the panel and the status bar. Records are
   * refreshed in place, so no record/range objects are allocated per render.
   */
  resolveDocument(path, cm) {
    let editor = cm;
    if (!editor) {
      const context = this.getContextByPath(path);
      editor = context ? context.cm : null;
    }
    if (!editor || !editor.state || !editor.state.doc) return null;

    const text = editor.state.doc.toString();
    const record = this.store.peek(path);
    const version = this.store.version(path);
    const cache = this.resolvedCache.get(path);
    if (
      cache &&
      cache.text === text &&
      cache.version === version &&
      cache.changes === record.changes &&
      cache.comments === record.comments &&
      cache.changeCount === record.changes.length &&
      cache.commentCount === record.comments.length
    ) {
      return cache;
    }

    // Positions are mapped eagerly on every edit; re-anchoring by content is
    // only needed when the cache was dropped for another reason (load, panel
    // refresh after a save).
    if (this.freshPositions.delete(path) === false) {
      ReviewCore.refreshRecords(record.changes, text);
      ReviewCore.refreshRecords(record.comments, text);
    }
    const entry = {
      path: path,
      text: text,
      version: version,
      changes: record.changes,
      comments: record.comments,
      changeCount: record.changes.length,
      commentCount: record.comments.length,
    };
    this.resolvedCache.set(path, entry);
    // Keep the cache bounded: only the notes being reviewed are interesting.
    if (this.resolvedCache.size > 8) {
      for (const key of this.resolvedCache.keys()) {
        if (key !== path) {
          this.resolvedCache.delete(key);
          break;
        }
      }
    }
    return entry;
  }

  /** Records changed: bump the revision and drop the cached resolution. */
  invalidate(path) {
    if (path) {
      this.store.touch(path);
      this.resolvedCache.delete(path);
      return;
    }
    this.resolvedCache.clear();
  }

  invalidateResolved() {
    this.resolvedCache.clear();
  }

  isInternal(transaction) {
    return (
      !!Transaction.userEvent &&
      transaction &&
      typeof transaction.annotation === "function" &&
      transaction.annotation(Transaction.userEvent) === INTERNAL_EVENT
    );
  }

  /**
   * Whether a document edit can be represented as a tracked change.
   *
   * A deletion is only cancelled (kept in the note with a strike-through) when
   * it lies wholly in *original* text. If the selection starts or ends inside
   * text the reviewer just inserted, applying the edit would delete real
   * suggestion characters while leaving stale record ranges behind. Such a
   * partial edit is passed through so the normal record-mapping step can shrink
   * or remove the suggestion.
   */
  canTrackDeletion(stored, from, to) {
    if (!(from < to)) return true;
    for (const item of stored.changes) {
      if (
        item.kind !== "insert" ||
        !item.inDoc ||
        item.status !== "pending" ||
        item.lost
      ) {
        continue;
      }
      for (const range of ReviewCore.recordRanges(item)) {
        if (range.lost) continue;
        // Touching either edge from outside is safe (the record stays intact),
        // but crossing into the inserted span means the edit changes it.
        if (from < range.to && to > range.from) return false;
      }
    }
    return true;
  }

  /** Suppress user edits while tracking, and record them as suggestions. */
  filterTransaction(transaction) {
    if (!this.store.settings.enabled) return transaction;
    if (!transaction || !transaction.docChanged) return transaction;
    if (this.isInternal(transaction)) return transaction;

    const userEvent =
      typeof transaction.annotation === "function"
        ? transaction.annotation(Transaction.userEvent) || ""
        : "";
    if (userEvent === "undo") {
      // A tracked deletion was cancelled by the filter, so CodeMirror has no
      // history entry for it. Take back only that explicit action; inserted
      // text is real document text and stays on CodeMirror's own undo stack.
      if (this.store.settings.trackChanges && this.undoSuggestion(transaction)) return {};
      return transaction;
    }
    if (userEvent === "redo") return transaction;
    // IME composition updates carry no usable inserted text at filter time.
    // Intercepting them desynchronizes the browser composition state, so let
    // them reach the document.
    if (
      userEvent.indexOf("composition") >= 0 ||
      (typeof transaction.isUserEvent === "function" &&
        transaction.isUserEvent("input.composition"))
    ) {
      this.compositionUntil = Date.now() + 800;
      return transaction;
    }

    if (!this.store.settings.trackChanges) return transaction;
    const context =
      this.contextForTransaction(transaction) || this.activeContext();
    if (!context) return transaction;

    const spans = [];
    let insertsText = false;
    transaction.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      if (inserted && inserted.length > 0) insertsText = true;
      spans.push({ fromA, toA });
    });

    // IME commit: the composition placeholder is swapped for the chosen text.
    if (this.compositionUntil && Date.now() < this.compositionUntil) {
      this.compositionUntil = 0;
      this.pendingTrackedEdit = context.path;
      return transaction;
    }

    // Typing (or pasting) writes the text into the note and marks it as a
    // suggestion. Rejecting deletes it again, so it remains editable normally.
    if (spans.length > 0 && spans.every((span) => span.fromA === span.toA)) {
      this.pendingTrackedEdit = context.path;
      return transaction;
    }

    // Deleting text that belongs entirely to an inserted suggestion removes it
    // for real. Crossing into/out of an insertion is handled by the same path;
    // only entirely original text becomes a virtual deletion.
    const stored = this.store.peek(context.path);
    const touchesInsertion = spans.some(
      (span) => !this.canTrackDeletion(stored, span.fromA, span.toA)
    );
    if (touchesInsertion) {
      this.rememberInsertionRestore(context.path, stored, spans);
      return transaction;
    }

    // Typing over an existing virtual deletion replaces that suggestion.
    const replacesStruck =
      insertsText &&
      spans.every(
        (span) => span.fromA === span.toA || this.coveredByDeletion(stored, span)
      );
    if (spans.length > 0 && replacesStruck) {
      this.pendingTrackedEdit = context.path;
      return transaction;
    }

    // Anything else stays a suggestion: the edit is cancelled and recorded.
    const before = transaction.startState.doc.toString();
    const author = this.store.settings.reviewerName || "匿名审阅者";
    const time = new Date().toISOString();
    const records = ReviewCore.changesFromTransaction(before, transaction.changes, author, time);
    if (records.length === 0) return {};

    // A second Backspace/Delete on an already struck span must continue the run
    // outside it, never produce a duplicate record.
    const head =
      transaction.startState && transaction.startState.selection
        ? transaction.startState.selection.main.head
        : null;
    const adjusted = [];
    for (const record of records) {
      if (record.kind !== "delete") {
        adjusted.push(record);
        continue;
      }
      const retargeted = this.retargetDeletion(record, stored, before, head);
      if (retargeted) adjusted.push(retargeted);
    }
    if (adjusted.length === 0) return {};

    // A cancelled line-break deletion must still move the caret across the
    // virtual boundary. Otherwise the next Backspace targets the same newline
    // again and can retarget the old suggestion onto newly inserted text.
    const deletedLineBreak = records.find(
      (record) => record.kind === "delete" && /\r?\n/.test(record.text)
    );
    const caretAnchor = deletedLineBreak ? deletedLineBreak.from : null;

    const document = this.store.document(context.path);
    const mergeOptions = { ignoreImeSpaces: !!this.store.settings.ignoreImeSpaces };
    const touched = [];
    const crossedInsertions = [];
    for (const item of stored.changes) {
      if (item.kind !== "insert" || !item.inDoc || item.status !== "pending" || item.lost) continue;
      for (const range of ReviewCore.recordRanges(item)) {
        if (range.lost || range.from >= range.to) continue;
        if (adjusted.some((change) => change.from < range.to && change.to > range.from)) {
          crossedInsertions.push({ from: range.from, to: range.to, text: item.text || before.slice(range.from, range.to) });
        }
      }
    }
    for (const record of adjusted) {
      const merged = ReviewCore.mergeAdjacentChange(document.changes, record, Date.now(), before, mergeOptions);
      if (merged) {
        touched.push(merged.id);
        continue;
      }
      record.num = this.store.nextNumber(
        document,
        record.kind === "insert" ? "insert" : "delete"
      );
      ReviewCore.normalizeComment(record);
      document.changes.push(record);
      touched.push(record.id);
    }
    this.rememberSuggestion(
      context.path,
      "delete",
      touched,
      this.undoDepth(transaction.startState),
      { before, crossedInsertions }
    );
    this.invalidate(context.path);

    this.scheduleSave();
    this.scheduleRefresh(context.path);
    return Number.isInteger(caretAnchor)
      ? { selection: { anchor: caretAnchor }, scrollIntoView: false }
      : {};
  }

  makeTrackingFilterExtension() {
    return EditorState.transactionFilter.of((transaction) => this.filterTransaction(transaction));
  }

  /**
   * Own Mod-z only while a virtual deletion is the next action. Returning false
   * otherwise lets CodeMirror's native undo run unchanged. A transaction filter
   * cannot make a cancelled undo transaction reliable on its own, so this
   * command boundary is deliberate.
   */
  makeTrackingKeymapExtension() {
    const keymap = cmView && cmView.keymap;
    if (!keymap || typeof keymap.of !== "function") return null;
    const binding = {
      key: "Mod-z",
      run: (view) => this.handleUndoKey(view),
    };
    const extension = keymap.of([binding]);
    return Prec && typeof Prec.highest === "function"
      ? Prec.highest(extension)
      : extension;

  }

  /**
   * Handle only undo actions that belong to the plugin's virtual-deletion
   * ledger. Editing, native deletion, typing and redo remain CodeMirror's job.
   */
  handleUndoKey(cm) {
    if (!cm || !this.store || !this.store.settings.enabled || !this.store.settings.trackChanges) {
      return false;
    }
    const context = this.contextForCM(cm) || this.activeContext();
    if (!context || context.cm !== cm) return false;
    const history = this.suggestionHistory || [];
    const last = history[history.length - 1];
    if (!last || last.kind !== "delete" || last.path !== context.path) return false;
    const currentDepth = this.undoDepth(cm.state);
    if (currentDepth > (last.nativeDepth || 0)) return false;
    return this.undoSuggestion({ startState: cm.state });
  }

  /** Resolve the editor context by a CM view rather than active-leaf state. */
  contextForCM(cm) {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown") || []) {
      const view = leaf && leaf.view;
      if (!view || !view.file || !view.editor) continue;
      if (getCMView(view) === cm) {
        return { view, file: view.file, path: view.file.path, cm, leaf };
      }
    }
    return null;
  }

  /** Register the transaction filter exactly once, retrying when the API is late. */
  ensureTrackingAvailable() {
    const available =
      !!EditorState.transactionFilter &&
      typeof EditorState.transactionFilter.of === "function";
    if (!available) {
      this.supportsTracking = false;
      this.trackingProblem = "当前 Obsidian 没有可用的 CodeMirror 事务过滤器";
      return false;
    }
    if (this.supportsTracking && this.trackingFilterRegistered) {
      this.trackingProblem = null;
      return true;
    }
    try {
      this.registerEditorExtension(this.makeTrackingFilterExtension());
      this.trackingFilterRegistered = true;
      this.supportsTracking = true;
      this.trackingProblem = null;
      return true;
    } catch (error) {
      this.supportsTracking = false;
      this.trackingProblem =
        "无法注册修订跟踪扩展：" + (error && error.message ? error.message : String(error));
      console.error("[Review Assistant] 修订跟踪扩展注册失败:", error);
      return false;
    }
  }

  /** Actual CodeMirror undo depth when available; ledger depth otherwise. */
  undoDepth(state) {
    if (typeof cmCommands.undoDepth === "function") {
      try {
        const depth = cmCommands.undoDepth(state);
        if (Number.isInteger(depth)) return depth;
      } catch (_error) {
        // Fall through to the conservative ledger.
      }
    }
    return this.nativeEditDepth || 0;
  }

  /** Resolve the markdown leaf that owns a transaction's editor view. */
  contextForTransaction(transaction) {
    const workspace = this.app && this.app.workspace;
    if (!workspace) return null;
    const startState = transaction.startState;
    const leaves = workspace.getLeavesOfType("markdown") || [];
    // The transaction has no view back-reference; the active editor is the
    // only reliable match by state in Obsidian's public API. Unknown states
    // fall back to activeContext, never to an unrelated document.
    for (const leaf of leaves) {
      const view = leaf && leaf.view;
      if (!view || !view.file || !view.editor) continue;
      const cm = getCMView(view);
      if (cm && cm.state === startState) {
        return { view, file: view.file, path: view.file.path, cm, leaf };
      }
    }
    return null;
  }

  /**
   * Move a cancelled deletion outside the struck run it landed in: Backspace
   * (target at the run's right edge) walks further left, Delete (left edge)
   * walks further right. Returns null when there is nothing left to strike.
   */
  retargetDeletion(record, stored, docText, caretHead) {
    const owner = stored.changes.find(
      (item) =>
        item.kind !== "insert" &&
        item.status === "pending" &&
        !item.lost &&
        ReviewCore.recordRanges(item).some(
          (range) => range.from <= record.from && range.to >= record.to
        )
    );
    if (!owner) return record;
    const ownerRanges = ReviewCore.recordRanges(owner);
    if (ownerRanges.length > 1) return null;
    const length = Math.max(1, record.to - record.from);
    // The caret tells the direction apart even for a one-character run:/n    // Backspace sits after the target, Delete sits before it.
    const forward = Number.isInteger(caretHead) && caretHead <= record.from;
    const backward = Number.isInteger(caretHead) && caretHead >= record.to;
    const atRightEdge = backward || (!forward && record.to >= owner.to);
    const atLeftEdge = forward || (!backward && record.from <= owner.from);
    let from;
    let to;
    if (atRightEdge) {
      from = owner.from - length;
      to = owner.from;
    } else if (atLeftEdge) {
      from = owner.to;
      to = owner.to + length;
    } else {
      // Somewhere inside the run: those characters are already struck.
      return null;
    }
    if (from < 0 || to > docText.length) return null;
    const text = docText.slice(from, to);
    if (!text) return null;
    record.from = from;
    record.to = to;
    record.text = text;
    record.anchor = ReviewCore.makeAnchor(docText, from, to, true);
    return record;
  }

  /** True when [fromA, toA) is enclosed by a pending struck-through span. */
  coveredByDeletion(record, span) {
    return record.changes.some(
      (item) =>
        item.kind !== "insert" &&
        item.status === "pending" &&
        !item.lost &&
        ReviewCore.recordRanges(item).some(
          (range) => !range.lost && range.from <= span.fromA && range.to >= span.toA
        )
    );
  }

  /**
   * Remember one suggestion-making action so Ctrl+Z can take it back.
   *
   * The entry is an ordered, compact action ledger: it lets a cancelled
   * deletion be undone without creating a parallel CodeMirror history. Each
   * entry is consumed exactly once.
   */
  rememberSuggestion(path, kind, ids, nativeDepth, contextInfo) {
    const now = Date.now();
    const depth = Number.isInteger(nativeDepth) ? nativeDepth : this.nativeEditDepth || 0;
    const nextIds = ids ? ids.slice() : [];
    this.suggestionHistory = this.suggestionHistory || [];
    const last = this.suggestionHistory[this.suggestionHistory.length - 1];
    const overlapsLast = nextIds.some((id) => (last && last.ids ? last.ids.includes(id) : false));
    if (
      last &&
      last.kind === kind &&
      last.path === path &&
      last.nativeDepth === depth &&
      ((kind === "delete" && overlapsLast) ||
        (kind === "insert" && now - last.time < 800))
    ) {
      last.time = now;
      if (nextIds.length) {
        last.ids = Array.from(new Set((last.ids || []).concat(nextIds)));
      }
      if (contextInfo && typeof contextInfo === "object") {
        if (typeof contextInfo.before === "string") last.before = contextInfo.before;
        if (Array.isArray(contextInfo.crossedInsertions)) {
          const known = new Set((last.crossedInsertions || []).map((span) => span.from + ":" + span.to + ":" + span.text));
          last.crossedInsertions = (last.crossedInsertions || []).slice();
          for (const span of contextInfo.crossedInsertions) {
            const key = span.from + ":" + span.to + ":" + span.text;
            if (known.has(key)) continue;
            known.add(key);
            last.crossedInsertions.push({ from: span.from, to: span.to, text: span.text });
          }
        }
      }
      return;
    }
    const entry = {
      kind: kind,
      path: path,
      ids: nextIds,
      nativeDepth: depth,
      time: now,
    };
    if (contextInfo && typeof contextInfo === "object") {
      if (typeof contextInfo.before === "string") entry.before = contextInfo.before;
      if (Array.isArray(contextInfo.crossedInsertions)) {
        entry.crossedInsertions = contextInfo.crossedInsertions.map((span) => ({
          from: span.from,
          to: span.to,
          text: span.text,
        }));
      }
    }
    this.suggestionHistory.push(entry);
    if (this.suggestionHistory.length > 50) this.suggestionHistory.shift();
  }

  /**
   * A tracked deletion's transaction was cancelled, so CodeMirror has no
   * history for it. Revert only the most recent such action. Never consume a
   * deletion action when the current path differs, and never mutate inserted
   * document text from here.
   */
  undoSuggestion(transaction) {
    const context = transaction
      ? this.contextForTransaction(transaction) || this.activeContext()
      : this.activeContext();
    if (!context) return false;
    const history = this.suggestionHistory || [];
    const index = history.length - 1;
    const last = history[index];
    if (!last || last.kind !== "delete" || last.path !== context.path) return false;
    // A real edit since the cancellation owns the next native undo step. The
    // ledger is only eligible once CodeMirror's history is back at that depth.
    const currentDepth = this.undoDepth(
      transaction && transaction.startState ? transaction.startState : context.cm.state
    );
    if (currentDepth > (last.nativeDepth || 0)) return false;
    const record = this.store.peek(last.path);
    let removed = 0;
    for (const id of last.ids || []) {
      const at = record.changes.findIndex((item) => item.id === id);
      if (at === -1) continue;
      record.changes.splice(at, 1);
      delete this.rangeCursor[id];
      removed += 1;
    }
    history.splice(index, 1);
    if (removed === 0) return false;
    this.invalidate(last.path);
    this.scheduleSave();
    this.scheduleRefresh(last.path);
    new Notice("已撤销 " + removed + " 条删除建议", 1200);
    return true;
  }

  /** True when [fromA, toA) is enclosed by a pending in-document suggestion. */
  coveredBySuggestion(record, span) {
    return record.changes.some(
      (item) =>
        item.kind === "insert" &&
        item.inDoc &&
        item.status === "pending" &&
        !item.lost &&
        item.ranges.some(
          (range) => !range.lost && range.from <= span.fromA && range.to >= span.toA
        )
    );
  }

  /* -- keeping records in step with the text ----------------------------- */

  /**
   * Shift every stored position through one document change and re-sync the
   * mirrored text/anchor. In-document suggestions live in the note, so their
   * ranges must follow the text instead of being re-located by content.
   */
  mapRecordPositions(record, changeSet, afterText) {
    if (typeof changeSet.mapPos !== "function") return false;
    const items = record.changes.concat(record.comments);
    if (items.length === 0) return false;
    for (const item of items) {
      if (!Array.isArray(item.ranges) || item.ranges.length === 0) {
        ReviewCore.normalizeComment(item);
      }
      const spanInDoc = item.kind !== "insert" || !!item.inDoc;
      // An in-document suggestion grows at its right edge (that is how a typing
      // run stays one suggestion). Everything else keeps its edges closed, so
      // text typed right before/after a deleted span or a comment stays out of
      // it — otherwise the new text is swallowed by the deletion mark.
      const grows = item.kind === "insert" && item.inDoc;
      for (const range of item.ranges) {
        const collapsed = range.from === range.to;
        range.from = changeSet.mapPos(range.from, collapsed ? -1 : 1);
        range.to = changeSet.mapPos(range.to, grows ? 1 : -1);
        if (range.to < range.from) range.to = range.from;
        if (item.inDoc) range.quote = afterText.slice(range.from, range.to);
        range.anchor = ReviewCore.makeAnchor(afterText, range.from, range.to, spanInDoc);
        range.lost = false;
      }
      // Native undo can empty one linked insertion while another linked
      // insertion remains. Drop only the emptied position instead of leaving a
      // zero-width ghost badge; a record with no positions is pruned below.
      if (item.kind === "insert" && item.inDoc && item.ranges.length > 1) {
        item.ranges = item.ranges.filter((range) => range.from !== range.to);
      }
      if (item.ranges.length === 0) continue;
      const primary = item.ranges[0];
      item.from = primary.from;
      item.to = primary.to;
      item.quote = primary.quote;
      if (item.inDoc) item.text = afterText.slice(item.from, item.to);
      item.lost = item.ranges.every((range) => range.lost);
    }
    // A suggestion whose text no longer exists is gone: an in-document
    // insertion that lost its characters, or a deletion whose span was
    // replaced/removed by another edit.
    const isEmpty = (item) =>
      item.kind === "insert"
        ? !!item.inDoc && item.from === item.to
        : item.from === item.to;
    const emptied = record.changes.filter(isEmpty);
    if (emptied.length > 0) {
      for (const item of emptied) delete this.rangeCursor[item.id];
      record.changes = record.changes.filter((item) => !isEmpty(item));
    }
    return true;
  }

  /** Turn the insertions of one applied transaction into suggestions. */
  collectInsertionSuggestions(path, update, afterText, recordAction = true, restoreContext = null) {
    const spans = [];
    update.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      const added = inserted && inserted.length > 0 ? inserted.toString() : "";
      if (added.length === 0) return;
      if (restoreContext && Array.isArray(restoreContext.crossedInsertions)) {
        const restored = restoreContext.crossedInsertions.some((span) => {
          if (fromB < span.from || toB > span.to) return false;
          const start = fromB - span.from;
          const end = start + added.length;
          return span.text.slice(start, end) === added;
        });
        if (!restored) return;
      } else if (restoreContext) {
        return;
      }
      spans.push({ from: fromB, to: toB });
    });
    if (spans.length === 0) return false;

    const record = this.store.document(path);
    const author = this.store.settings.reviewerName || "匿名审阅者";
    const time = new Date().toISOString();
    let created = false;
    for (const span of spans) {
      // Text typed inside — or right next to — an existing suggestion belongs
      // to the same place, so it joins that record instead of starting a second
      // one (same position must not produce 增5 + 增6).
      const owner = record.changes.find(
        (item) =>
          item.kind === "insert" &&
          item.inDoc &&
          item.status === "pending" &&
          !item.lost &&
          ReviewCore.recordRanges(item).length <= 1 &&
          item.from <= span.to &&
          item.to >= span.from
      );
      if (owner) {
        owner.from = Math.min(owner.from, span.from);
        owner.to = Math.max(owner.to, span.to);
        owner.text = afterText.slice(owner.from, owner.to);
        owner.time = time;
        for (const range of owner.ranges) {
          range.from = owner.from;
          range.to = owner.to;
          range.quote = afterText.slice(range.from, range.to);
          range.anchor = ReviewCore.makeAnchor(afterText, range.from, range.to, true);
        }
        const primary = owner.ranges[0];
        owner.quote = primary.quote;
        continue;
      }
      const anchor = ReviewCore.makeAnchor(afterText, span.from, span.to, true);
      const text = afterText.slice(span.from, span.to);
      record.changes.push({
        id: ReviewCore.uid("i"),
        kind: "insert",
        num: this.store.nextNumber(record, "insert"),
        inDoc: true,
        from: span.from,
        to: span.to,
        quote: text,
        text: text,
        ranges: [{ from: span.from, to: span.to, quote: text, anchor: anchor, lost: false }],
        author: author,
        time: time,
        status: "pending",
        lost: false,
      });
      created = true;
    }
    // Native undo/redo only reconstructs the visual suggestion. It is not a
    // new user action and must not hide an older pending deletion in the
    // undo ledger.
    if (recordAction) {
      this.rememberSuggestion(path, "insert", [], this.nativeEditDepth || 0);
    }
    return created || spans.length > 0;
  }

  /**
   * Register the only insertion text that a subsequent native undo may
   * reconstruct as a suggestion. Copies are needed because the record itself
   * is removed/shrunk by the real deletion that follows this filter call.
   */
  rememberInsertionRestore(path, record, spans) {
    const previous = this.pendingInsertionRestore;
    const pending = previous && previous.path === path && Array.isArray(previous.spans)
      ? previous.spans.map((span) => Object.assign({}, span))
      : [];
    for (const item of record.changes) {
      if (item.kind !== "insert" || !item.inDoc || item.status !== "pending" || item.lost) continue;
      for (const range of ReviewCore.recordRanges(item)) {
        if (range.lost || range.from >= range.to) continue;
        if (!spans.some((span) => span.fromA < range.to && span.toA > range.from)) continue;
        if (pending.some((span) => span.id === item.id)) continue;
        pending.push({
          id: item.id,
          from: range.from,
          to: range.to,
          text: String(item.text || ""),
        });
      }
    }
    if (pending.length > 0) {
      this.pendingInsertionRestore = { path: path, spans: pending };
    }
  }
  /** Only undo/redo restoring a previously real-deleted insertion may be marked. */
  insertionRestoreContext(path) {
    const pending = this.pendingInsertionRestore;
    if (!pending || pending.path !== path || !Array.isArray(pending.spans) || pending.spans.length === 0) {
      return null;
    }
    return { crossedInsertions: pending.spans };
  }
  /** Called from the editor update listener for every document change. */
  onDocumentChanged(update) {
    const path = this.pathForCMView(update.view);
    if (!path) return;
    const transactions = update.transactions || [];
    const internal = transactions.some((transaction) => this.isInternal(transaction));
    this.updateNativeEditDepth(transactions);
    const pending = this.pendingTrackedEdit;
    this.pendingTrackedEdit = null;
    const isUndoRedo = transactions.some((transaction) => {
      if (!transaction || typeof transaction.annotation !== "function") return false;
      const event = transaction.annotation(Transaction.userEvent) || "";
      return event === "undo" || event === "redo" || event.indexOf("undo") === 0 || event.indexOf("redo") === 0;
    });
    // Internal edits (accept / reject) rebase the remaining records themselves.
    if (internal) return;

    const record = this.store.peek(path);
    const afterText = update.state.doc.toString();
    const beforeText = (transactions[0] && transactions[0].startState && transactions[0].startState.doc)
      ? transactions[0].startState.doc.toString()
      : afterText;
    const mapped = this.mapRecordPositions(record, update.changes, afterText);
    if ((pending === path || isUndoRedo) && this.store.settings.trackChanges) {
      const restoreContext = isUndoRedo ? this.insertionRestoreContext(path) : null;
      if (isUndoRedo) this.pendingInsertionRestore = null;
      if (!isUndoRedo || restoreContext) {
        this.collectInsertionSuggestions(path, update, afterText, !isUndoRedo, restoreContext);
      }
    }
    if (!mapped && pending !== path) return;
    // Positions are up to date for this revision; the resolver can skip
    // re-anchoring by content once.
    this.freshPositions.add(path);

    this.invalidate(path);
    this.scheduleSave();
    this.scheduleRefresh(path);
  }

  /** Conservative fallback used only when @codemirror/commands is unavailable. */
  updateNativeEditDepth(transactions) {
    if (typeof cmCommands.undoDepth === "function") return;
    for (const transaction of transactions || []) {
      const event =
        transaction && typeof transaction.annotation === "function"
          ? transaction.annotation(Transaction.userEvent) || ""
          : "";
      if (event === "undo") {
        this.nativeEditDepth = Math.max(0, (this.nativeEditDepth || 0) - 1);
      } else {
        this.nativeEditDepth = (this.nativeEditDepth || 0) + 1;
      }
    }
  }

  scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.store.save();
    }, 250);
  }

  scheduleRefresh(path) {
    this.pendingPaths.add(path);
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      const paths = Array.from(this.pendingPaths);
      this.pendingPaths.clear();
      for (const item of paths) this.refreshEditors(item);
    }, 16);
  }

  buildDecorations(cm, path) {
    if (!this.store.settings.enabled) return Decoration.none;

    const resolved = this.resolveDocument(path, cm);
    if (!resolved) return Decoration.none;
    const ranges = [];

    resolved.changes.forEach((change, index) => {
      if (change.lost || change.status !== "pending") return;
      const spans = ReviewCore.recordRanges(change);
      const total = spans.length;
      // Every live position is highlighted and carries the numbered badge, so
      // a linked record is recognisable at each of its places. Multi-position
      // records also get the "k/n" marker after the badge.
      spans.forEach((range, rangeIndex) => {
        if (range.lost) return;
        if (change.kind === "insert") {
          // In-document suggestion: the text is part of the note, so it is
          // highlighted like any other review mark. Legacy records whose text
          // never entered the note are still rendered as a widget.
          if (change.inDoc) {
            ranges.push({
              from: range.from,
              to: range.to,
              value: Decoration.mark({
                class: "rv-insert",
                attributes: {
                  "data-review-id": change.id,
                  title: "新增建议 · " + authorLabel(change.author, change.time),
                },
              }),
            });
            ranges.push({
              from: range.to,
              to: range.to,
              value: Decoration.widget({
                widget: new BadgeWidget(change, "insert", index, this, path, rangeIndex, total),
                side: 1,
              }),
            });
            return;
          }
          ranges.push({
            from: range.from,
            to: range.from,
            value: Decoration.widget({ widget: new InsertWidget(change, this), side: 1 }),
          });
          ranges.push({
            from: range.from,
            to: range.from,
            value: Decoration.widget({
              widget: new BadgeWidget(change, "insert", index, this, path, rangeIndex, total),
              side: 1,
            }),
          });
          return;
        }
        ranges.push({
          from: range.from,
          to: range.to,
          value: Decoration.mark({
            class: "rv-delete",
            attributes: {
              "data-review-id": change.id,
              title: "删除建议 · " + authorLabel(change.author, change.time),
            },
          }),
        });
        if (/\r?\n/.test(change.text || "")) {
          ranges.push({
            from: range.from,
            to: range.from,
            value: Decoration.widget({
              widget: new NewlineDeleteWidget(change, this),
              side: -1,
            }),
          });
        }
        ranges.push({
          from: range.to,
          to: range.to,
          value: Decoration.widget({
            widget: new BadgeWidget(change, "delete", index, this, path, rangeIndex, total),
            side: 1,
          }),
        });
      });
    });

    resolved.comments.forEach((comment, index) => {
      if (comment.resolved) return;
      const spans = ReviewCore.recordRanges(comment);
      const total = spans.length;
      const title =
        truncate(comment.text, 160) + " · " + authorLabel(comment.author, comment.time);
      spans.forEach((range, rangeIndex) => {
        if (range.lost) return;
        // Zero-width comments read as a pin; wider ones are highlighted text.
        const caret = range.from === range.to;
        if (caret) {
          ranges.push({
            from: range.from,
            to: range.from,
            value: Decoration.widget({ widget: new CommentWidget(comment, this), side: -1 }),
          });
        } else {
          ranges.push({
            from: range.from,
            to: range.to,
            value: Decoration.mark({
              class: "rv-comment",
              attributes: { "data-review-id": comment.id, title: title },
            }),
          });
        }
        // The numbered badge always accompanies a highlighted span; for a pin
        // it is only added when the record spans several places (the badge
        // then carries the "k/n" marker).
        if (!caret || total > 1) {
          ranges.push({
            from: range.to,
            to: range.to,
            value: Decoration.widget({
              widget: new BadgeWidget(comment, "comment", index, this, path, rangeIndex, total),
              side: 1,
            }),
          });
        }
      });
    });

    ranges.sort((a, b) => a.from - b.from || a.to - b.to);
    return Decoration.set(ranges, true);
  }

  refreshEditors(path) {
    const enabled = !!this.store.settings.enabled;
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!view || !view.file || !view.editor) continue;
      if (path && view.file.path !== path) continue;
      const cm = getCMView(view);
      if (!cm) continue;
      if (cm.dom && cm.dom.classList) cm.dom.classList.toggle("review-mode", enabled);
      cm.dispatch({ effects: this.decorationEffect.of(this.buildDecorations(cm, view.file.path)) });
    }
    this.refreshListView();
    this.updateStatusBar();
  }

  refreshListView() {
    // Render on the next tick: a click on a panel button may have triggered a
    // refresh synchronously, and clearing the DOM inside `click` would swallow
    // the event so the user has to click twice.
    if (this.listViewRenderTimer) clearTimeout(this.listViewRenderTimer);
    this.listViewRenderTimer = setTimeout(() => {
      this.listViewRenderTimer = null;
      if (this.listView && this.listView.contentEl) this.listView.render();
    }, 0);
  }

  isReviewPanelVisible() {
    if (!this.store.settings.enabled) return false;
    const workspace = this.app.workspace;
    if (!workspace || typeof workspace.getLeavesOfType !== "function") return false;
    const leaves = workspace.getLeavesOfType(VIEW_TYPE_REVIEW) || [];
    return leaves.some((leaf) => {
      const el = leaf && leaf.containerEl;
      if (!el) return false;
      if (typeof el.getClientRects === "function") return el.getClientRects().length > 0;
      return typeof el.offsetParent !== "undefined" ? el.offsetParent !== null : false;
    });
  }

  onEditorUpdate(update) {
    if (!update) return;
    // Documents change for every keystroke; keep the stored records in step
    // with the text before anything else looks at them.
    if (update.docChanged) this.onDocumentChanged(update);

    const view = update.view;
    const activeSelection =
      view && view.state && view.state.selection && view.state.selection.main;
    if (view && activeSelection) {
      const path = this.pathForCMView(view);
      if (path && Number.isInteger(activeSelection.head)) {
        // Never let a synthetic caret produced by editor blur replace the
        // caret position the user actually left behind for the panel action.
        if (view.hasFocus || !activeSelection.empty) {
          this.lastCursor = { path: path, head: activeSelection.head };
        }
        // Returning to the editor and collapsing the selection means any
        // remembered selection is stale. Blur itself must retain it so the
        // panel's append button can still use the selection that was made.
        if (view.hasFocus && activeSelection.empty) this.lastSelection = null;
      }
    }

    // Only selection/focus changes can show or hide the floating toolbar. A
    // document-only update must not pay for the panel-visibility layout read.
    if (!update.selectionSet && !update.focusChanged) return;
    if (!view) return;
    if (!view.hasFocus) {
      this.pendingToolbarView = null;
      this.selectionToolbar.hide();
      return;
    }
    const selection = view.state && view.state.selection && view.state.selection.main;
    if (!selection || selection.empty || selection.from === selection.to) {
      this.pendingToolbarView = null;
      this.selectionToolbar.hide();
      return;
    }
    // While the mouse button or Shift is still held the selection is still
    // being made; remember the view and wait until the gesture finishes.
    if (this.pointerDown || this.shiftDown) {
      this.pendingToolbarView = view;
      this.selectionToolbar.hide();
      return;
    }
    if (!this.isReviewPanelVisible()) {
      this.pendingToolbarView = null;
      this.selectionToolbar.hide();
      return;
    }
    this.maybeShowToolbar(view);
  }

  /** Document path owning a CM view, or null when it is not a markdown file. */
  pathForCMView(view) {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const markdownView = leaf.view;
      if (!markdownView || !markdownView.file || !markdownView.editor) continue;
      if (getCMView(markdownView) === view) return markdownView.file.path;
    }
    return null;
  }

  maybeShowToolbar(view) {
    const selection = view.state && view.state.selection && view.state.selection.main;
    if (!selection || selection.empty || selection.from === selection.to) {
      this.selectionToolbar.hide();
      return;
    }
    // Remember the selection so panel actions ("追加选区") can still use it
    // after the editor loses focus and collapses it.
    const path = this.pathForCMView(view);
    if (path) {
      this.lastSelection = {
        path: path,
        from: Math.min(selection.from, selection.to),
        to: Math.max(selection.from, selection.to),
      };
    }
    let start = null;
    let end = null;
    try {
      start = view.coordsAtPos ? view.coordsAtPos(selection.from, -1) : null;
      end = view.coordsAtPos ? view.coordsAtPos(selection.to, 1) : null;
    } catch (_error) {
      start = null;
    }
    if (!start || typeof window === "undefined") {
      this.selectionToolbar.hide();
      return;
    }
    const centre = (start.left + (end ? end.right : start.right)) / 2;
    const left = ReviewCore.clamp(centre - 90, 8, Math.max(8, window.innerWidth - 190));
    const top = Math.max(8, (end ? end.bottom : start.bottom) + 6);
    this.selectionToolbar.show(left, top);
  }

  flushPendingToolbar() {
    const view = this.pendingToolbarView;
    this.pendingToolbarView = null;
    if (!view) return;
    if (typeof view.hasFocus === "boolean" && !view.hasFocus) return;
    if (!this.isReviewPanelVisible()) {
      this.selectionToolbar.hide();
      return;
    }
    this.maybeShowToolbar(view);
  }

  /* True when the pointer press happened on the floating toolbar itself.
     Hiding the toolbar between mousedown and mouseup would cancel the
     browser's `click` event, so the buttons would never fire. */
  gestureInsideToolbar(event) {
    const toolbarEl = this.selectionToolbar && this.selectionToolbar.el;
    if (!toolbarEl || !event) return false;
    if (typeof toolbarEl.contains !== "function") return false;
    return toolbarEl.contains(event.target);
  }

  onGestureDown(event) {
    if (this.gestureInsideToolbar(event)) return;
    this.pointerDown = true;
    this.selectionToolbar.hide();
  }

  onGestureUp(event) {
    this.pointerDown = false;
    if (this.gestureInsideToolbar(event)) return;
    this.flushPendingToolbar();
  }

  onGestureKeydown(event) {
    if (event && event.key === "Shift") this.shiftDown = true;
  }

  onGestureKeyup(event) {
    if (event && event.key === "Shift") {
      this.shiftDown = false;
      this.flushPendingToolbar();
    }
  }

  registerSelectionGestureListeners() {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const down = (event) => this.onGestureDown(event);
    const up = (event) => this.onGestureUp(event);
    const keydown = (event) => this.onGestureKeydown(event);
    const keyup = (event) => this.onGestureKeyup(event);
    // A native drag-and-drop (e.g. dragging selected text) swallows mouseup
    // and only fires dragend; without this pointerDown would stay true and
    // the floating toolbar would stop appearing until the next click.
    const cancelled = () => {
      this.pointerDown = false;
    };
    const options = true; // capture phase: observe the gesture before editors do
    // One passive capture listener hides the floating toolbar on any scroll.
    // Per-editor {passive:true} listeners used to accumulate per view and were
    // never released when a leaf closed.
    const scrolled = () => {
      if (this.selectionToolbar.visible) this.selectionToolbar.hide();
    };
    document.addEventListener("pointerdown", down, options);
    document.addEventListener("pointerup", up, options);
    document.addEventListener("mousedown", down, options);
    document.addEventListener("mouseup", up, options);
    document.addEventListener("keydown", keydown, options);
    document.addEventListener("keyup", keyup, options);
    document.addEventListener("dragend", cancelled, options);
    document.addEventListener("pointercancel", cancelled, options);
    if (typeof document.addEventListener === "function") {
      document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    }
    this.register(() => {
      document.removeEventListener("pointerdown", down, options);
      document.removeEventListener("pointerup", up, options);
      document.removeEventListener("mousedown", down, options);
      document.removeEventListener("mouseup", up, options);
      document.removeEventListener("keydown", keydown, options);
      document.removeEventListener("keyup", keyup, options);
      document.removeEventListener("dragend", cancelled, options);
      document.removeEventListener("pointercancel", cancelled, options);
      document.removeEventListener("scroll", scrolled, { capture: true, passive: true });
    });
  }

  openCommentModal(path, from, to, quote) {
    const document = this.store.peek(path);
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    // Comments already covering the selection are not append candidates.
    const existingComments = document.comments
      .map((comment, index) => ({ comment, index }))
      .filter(({ comment }) =>
        ReviewCore.recordRanges(comment).every(
          (range) =>
            !(end > start ? range.from < end && range.to > start : range.from <= start && range.to >= start)
        )
      )
      .map(({ comment, index }) => ({
        id: comment.id,
        label: "批注 " + (comment.num || index + 1),
        quote: comment.quote || "",
      }));
    const modal = new CommentModal(
      this.app,
      (value) => this.commitComment(path, from, to, value),
      (commentId) => this.appendCommentRange(path, commentId, from, to)
    );
    modal.quote = quote;
    modal.existingComments = existingComments;
    this.lastCommentModal = modal;
    modal.open();
  }

  addCommentFromSelection() {
    const context = this.activeContext();
    if (!context) {
      new Notice("请先打开一篇笔记");
      return;
    }
    const selection = context.cm.state.selection.main;
    if (!selection || selection.empty || selection.from === selection.to) return;
    const from = Math.min(selection.from, selection.to);
    const to = Math.max(selection.from, selection.to);
    this.openCommentModal(context.path, from, to, context.cm.state.doc.toString().slice(from, to));
  }

  removeCommentFromSelection() {
    const context = this.activeContext();
    if (!context) return 0;
    const selection = context.cm.state.selection.main;
    if (!selection) return 0;
    const from = Math.min(selection.from, selection.to);
    const to = Math.max(selection.from, selection.to);
    return this.removeCommentsInSelection(context.path, from, to);
  }

  updateStatusBar() {
    if (!this.statusBarEl) return;
    const context = this.activeContext();
    if (!context) {
      this.setStatusBarText("");
      return;
    }
    if (!this.store.settings.enabled) {
      this.setStatusBarText("审阅：已禁用");
      return;
    }
    const resolved = this.resolveDocument(context.path, context.cm);
    let changeCount = 0;
    let commentCount = 0;
    if (resolved) {
      for (const item of resolved.changes) {
        if (!item.lost && item.status === "pending") changeCount += 1;
      }
      for (const item of resolved.comments) {
        if (!item.lost && !item.resolved) commentCount += 1;
      }
    }
    const trackingLabel = this.supportsTracking
      ? this.store.settings.trackChanges
        ? "跟踪中"
        : ""
      : "跟踪不可用";
    this.setStatusBarText(
      "审阅 · " + commentCount + " 批注 / " + changeCount + " 修订" +
        (trackingLabel ? " · " + trackingLabel : "")
    );
  }

  /** Writing the same string to the status bar still costs a layout pass. */
  setStatusBarText(text) {
    if (this.statusBarText === text) return;
    this.statusBarText = text;
    this.statusBarEl.setText(text);
  }

  /* -- commands -------------------------------------------------------- */

  async toggleTracking() {
    this.ensureTrackingAvailable();
    if (!this.supportsTracking) {
      new Notice(this.trackingProblem || "当前 Obsidian 版本不支持修订跟踪");
      return;
    }
    const value = !this.store.settings.trackChanges;
    this.store.settings.trackChanges = value;
    await this.store.save();
    this.refreshEditors();
    new Notice(value ? "修订跟踪已开启" : "修订跟踪已关闭");
  }

  async commitComment(path, from, to, value) {
    const context = this.getContextByPath(path);
    if (!context) {
      new Notice("笔记已关闭，批注未保存");
      return null;
    }
    const text = context.cm.state.doc.toString();
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    const quote = text.slice(start, end);
    const anchor = ReviewCore.makeAnchor(text, start, end, true);
    const document = this.store.document(path);
    const record = {
      id: ReviewCore.uid("c"),
      kind: "comment",
      num: this.store.nextNumber(document, "comment"),
      from: start,
      to: end,
      quote: quote,
      anchor: anchor,
      // Multi-range: one comment may be linked to several positions. The
      // top-level fields mirror ranges[0] (the primary position).
      ranges: [{ from: start, to: end, quote: quote, anchor: anchor, lost: false }],
      text: value,
      author: this.store.settings.reviewerName || "匿名审阅者",
      time: new Date().toISOString(),
      resolved: false,
      lost: false,
    };
    document.comments.push(record);
    this.invalidate(path);
    await this.store.save();
    this.refreshEditors(path);
    new Notice("批注已添加");
    // Bring the review panel up so the new comment is immediately visible.
    // Best-effort: a panel failure must never lose the saved comment.
    Promise.resolve()
      .then(() => this.openReviewList())
      .catch(() => {});
    return record;
  }

  /** Attach the current span as a new linked position of an existing comment. */
  async appendCommentRange(path, commentId, from, to) {
    const context = this.getContextByPath(path);
    if (!context) {
      new Notice("笔记已关闭，未追加关联位置");
      return false;
    }
    const record = this.store.document(path);
    const comment = record.comments.find((item) => item.id === commentId);
    if (!comment) {
      new Notice("批注不存在或已删除");
      return false;
    }
    ReviewCore.appendCommentRange(comment, from, to, context.cm.state.doc.toString());
    this.invalidate(path);
    await this.store.save();
    this.refreshEditors(path);
    new Notice("已追加关联位置（第 " + comment.ranges.length + " 处）");
    Promise.resolve()
      .then(() => this.openReviewList())
      .catch(() => {});
    return true;
  }

  async toggleComment(path, id) {
    const comment = this.store.peek(path).comments.find((item) => item.id === id);
    if (!comment) return;
    comment.resolved = !comment.resolved;
    this.invalidate(path);
    await this.store.save();
    this.refreshEditors(path);
  }

  async deleteComment(path, id) {
    const record = this.store.peek(path);
    const index = record.comments.findIndex((item) => item.id === id);
    if (index === -1) return;
    record.comments.splice(index, 1);
    delete this.rangeCursor[id];
    this.invalidate(path);
    await this.store.save();
    this.refreshEditors(path);
  }

  /**
   * Delete one revision record without applying its text change.
   *
   * This is intentionally different from "reject": rejecting removes an
   * insertion (or restores a deletion) in the note, while deleting a revision
   * only removes its review metadata. The visible text therefore never moves,
   * which also makes deleting several linked positions atomic and predictable.
   */
  async deleteChange(path, id) {
    const record = this.store.peek(path);
    const index = record.changes.findIndex((item) => item.id === id);
    if (index === -1) return false;
    record.changes.splice(index, 1);
    delete this.rangeCursor[id];
    this.forgetSuggestionIds(path, new Set([id]));
    if (this.focusedId === id) this.focusedId = null;
    this.invalidate(path);
    await this.store.save();
    this.refreshEditors(path);
    new Notice("已删除该修订");
    return true;
  }

  async removeCommentsInSelection(path, from, to) {
    const context = this.getContextByPath(path);
    if (!context) {
      new Notice("请先打开该笔记");
      return 0;
    }
    const record = this.store.peek(path);
    const resolved = this.resolveDocument(path, context.cm);
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    // Range-level removal: a comment linked to several positions keeps its
    // remaining positions and disappears only when the last one is removed.
    const kept = [];
    let touched = 0;
    for (const comment of record.comments) {
      if (comment.lost || comment.resolved) {
        kept.push(comment);
        continue;
      }
      const removed = ReviewCore.pruneCommentRanges(comment, start, end);
      if (removed === 0) {
        kept.push(comment);
        continue;
      }
      touched += 1;
      if (comment.ranges.length > 0) kept.push(comment);
      else delete this.rangeCursor[comment.id];
    }
    if (touched === 0) {
      new Notice("选区或光标处没有批注");
      return 0;
    }
    record.comments = kept;
    if (resolved) resolved.comments = kept;
    this.invalidate(path);
    await this.store.save();
    this.refreshEditors(path);
    new Notice("已去除 " + touched + " 条批注");
    return touched;
  }

  async applyChange(path, id, action, options) {
    const opts = options && typeof options === "object" ? options : { silent: !!options };
    // A double click must not consume two different revisions.
    if (this.applyingIds.has(id)) return false;
    this.applyingIds.add(id);
    try {
      return await this.applyChangeOnce(path, id, action, opts);
    } finally {
      this.applyingIds.delete(id);
    }
  }

  async applyChangeOnce(path, id, action, options) {
    const opts = options || {};
    const record = this.store.peek(path);
    const index = record.changes.findIndex((item) => item.id === id);
    if (index === -1) return false;

    // Re-resolve against the live document. A stale `lost` flag cached by an
    // earlier render must not make a still-locatable revision look unapplied.
    const context = this.getContextByPath(path);
    const change = record.changes[index];
    if (context) this.resolveDocument(path, context.cm);
    if (change.lost) {
      new Notice("该修订的位置已失效，无法自动应用，请在列表中手动处理");
      return false;
    }

    // One edit per live position, farthest-first: applying in that order
    // never invalidates the remaining (lower) positions. Accepting an
    // in-document suggestion needs no edit at all — its text stays put.
    const edits = ReviewCore.editsForRecord(change, action);
    if (edits.length > 0) {
      if (!context) {
        new Notice("请先打开该笔记，再应用修订");
        return false;
      }
      const remaining = record.changes.filter((item) => item.id !== id).concat(record.comments);
      for (const edit of edits) {
        const before = context.cm.state.doc.toString();
        const after = ReviewCore.applyPlainTextEdit(before, edit);
        ReviewCore.rebaseRecords(remaining, before, after, edit);
        context.cm.dispatch({
          changes: edit,
          annotations: Transaction.userEvent
            ? [Transaction.userEvent.of(INTERNAL_EVENT)]
            : undefined,
        });
      }
    }

    record.changes.splice(index, 1);
    // A suggestion whose text was removed by another revision's edit is gone.
    record.changes = record.changes.filter((item) =>
      item.kind === "insert" ? !(item.inDoc && item.from === item.to) : item.from !== item.to
    );
    delete this.rangeCursor[id];
    if (!opts.defer) {
      this.invalidate(path);
      await this.store.save();
      this.refreshEditors(path);
    }
    if (!opts.silent) {
      new Notice((action === "accept" ? "已接受修订：" : "已拒绝修订：") + truncate(change.text, 24), 1500);
    }
    return true;
  }

  applyAtCursor(action) {
    const context = this.activeContext();
    if (!context) {
      new Notice("请先打开一篇笔记");
      return;
    }
    const resolved = this.resolveDocument(context.path, context.cm);
    const changes = resolved ? resolved.changes : [];
    const target = ReviewCore.nextPendingChange(
      changes,
      context.cm.state.selection.main.head
    );
    if (!target) {
      new Notice("当前笔记没有待处理的修订");
      return;
    }
    this.applyChange(context.path, target.id, action);
  }

  async applyAll(action) {
    if (this.applyingAll) return;
    this.applyingAll = true;
    const path = (() => {
      const context = this.activeContext();
      return context ? context.path : null;
    })();
    try {
      if (!path) {
        new Notice("请先打开一篇笔记");
        return;
      }
      const context = this.getContextByPath(path);
      if (!context) {
        new Notice("请先打开一篇笔记");
        return;
      }
      let count = 0;
      for (let guard = 0; guard < 1000; guard += 1) {
        const resolved = this.resolveDocument(path, context.cm);
        if (!resolved) break;
        const target = resolved.changes.find((item) => item.status === "pending" && !item.lost);
        if (!target) break;
        const applied = await this.applyChange(path, target.id, action, { silent: true, defer: true });
        if (!applied) break;
        count += 1;
      }
      // One save + one refresh for the whole batch instead of per revision.
      this.invalidate(path);
      await this.store.save();
      this.refreshEditors(path);
      new Notice(count > 0 ? (action === "accept" ? "已接受 " : "已拒绝 ") + count + " 项修订" : "没有可处理的修订");
    } finally {
      this.applyingAll = false;
    }
  }

  async compactRevisions() {
    const context = this.activeContext();
    if (!context) {
      new Notice("请先打开一篇笔记");
      return;
    }
    const path = context.path;
    const record = this.store.document(path);
    const compacted = ReviewCore.compactChanges(
      record.changes,
      context.cm.state.doc.toString()
    );
    const removed = record.changes.length - compacted.length;
    record.changes = compacted;
    this.invalidate(path);
    await this.store.save();
    this.refreshEditors(path);
    new Notice(removed > 0 ? "已合并 " + removed + " 条相邻修订" : "没有可合并的相邻修订");
  }

  async openReviewList() {
    this.ensureTrackingAvailable();
    const leaf = this.ensureReviewLeaf(true);
    if (!leaf) {
      new Notice("无法打开审阅面板");
      return;
    }
    // An existing review leaf already shows the view; only a fresh one needs
    // its view state set. Guard keeps this safe across Obsidian versions.
    if (typeof leaf.setViewState === "function") {
      await leaf.setViewState({ type: VIEW_TYPE_REVIEW, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
    this.refreshListView();
  }

  focusReviewItem(id) {
    this.focusedId = id;
    const view = this.listView;
    if (!view || !view.contentEl) return;
    view.focusedId = id;
    const root = view.contentEl;

    // Toggle the highlight on the existing cards instead of rebuilding the
    // whole panel for a class change.
    if (typeof root.querySelectorAll === "function") {
      const cards = root.querySelectorAll(".review-card");
      let target = null;
      for (const card of cards) {
        const cardId = attr(card, "data-review-id");
        const active = cardId === id;
        if (active) target = card;
        if (card.classList) {
          if (active) card.classList.add("is-focused");
          else card.classList.remove("is-focused");
        }
      }
      if (target) {
        if (typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "nearest" });
        return;
      }
    }

    // The card is not in the DOM yet (fresh panel): render it once.
    if (this.listViewRenderTimer) {
      clearTimeout(this.listViewRenderTimer);
      this.listViewRenderTimer = null;
    }
    view.render();
    if (typeof root.querySelector !== "function") return;
    const card = root.querySelector('[data-review-id="' + id + '"]');
    if (card && typeof card.scrollIntoView === "function") card.scrollIntoView({ block: "nearest" });
  }

  /** Context menu of a document badge (right-click on 注N / 删N / 增N). */
  showBadgeMenu(kind, path, id, event) {
    const Menu = obsidianModule.Menu;
    if (typeof Menu !== "function" || !event) return;
    const menu = new Menu();
    if (kind === "comment") {
      menu.addItem((item) =>
        item.setTitle("删除该批注").onClick(() => this.deleteComment(path, id))
      );
      menu.addItem((item) =>
        item.setTitle("标记为已解决").onClick(() => this.toggleComment(path, id))
      );
    } else {
      menu.addItem((item) =>
        item.setTitle("接受该修订").onClick(() => this.applyChange(path, id, "accept"))
      );
      menu.addItem((item) =>
        item.setTitle("拒绝该修订").onClick(() => this.applyChange(path, id, "reject"))
      );
      menu.addItem((item) =>
        item.setTitle("删除该修订（保留正文）").onClick(() => this.deleteChange(path, id))
      );
    }
    menu.addItem((item) =>
      item.setTitle("在审阅面板中定位").onClick(() => this.revealReviewItem(id))
    );
    menu.showAtMouseEvent(event);
  }

  /** Badge/widget/panel entry: open the panel (if needed) and highlight one item. */
  async revealReviewItem(id) {
    this.focusedId = id;
    try {
      await this.openReviewList();
    } catch (_error) {
      // A panel failure must not lose the highlight request: onOpen picks up
      // this.focusedId the next time the panel is created.
    }
    this.focusReviewItem(id);
  }

  /** Jump to a record, keeping the position the card currently shows. */
  jumpTo(path, id) {
    const cursor = this.rangeCursor[id];
    return this.jumpToRange(path, id, Number.isInteger(cursor) ? cursor : undefined);
  }

  jumpToRange(path, id, rangeIndex) {
    const context = this.getContextByPath(path);
    if (!context) {
      new Notice("请先打开该笔记，再定位批注或修订");
      return false;
    }
    const resolved = this.resolveDocument(path, context.cm);
    if (!resolved) return false;
    const target =
      resolved.changes.find((item) => item.id === id) ||
      resolved.comments.find((item) => item.id === id);
    if (!target) {
      new Notice("该条目不存在或已删除");
      return false;
    }
    const ranges = ReviewCore.recordRanges(target);
    const requested = Number.isInteger(rangeIndex) ? ranges[rangeIndex] : null;
    const picked =
      requested && !requested.lost
        ? requested
        : ranges.find((range) => !range.lost) || ranges[0];
    if (!picked || picked.lost) {
      new Notice("该位置已失效");
      return false;
    }
    const cursor = ranges.indexOf(picked);
    this.focusedId = id;
    this.rangeCursor[id] = cursor;
    // The document may sit in a hidden split while the user is reading the
    // panel; reveal its leaf first or the scroll happens off-screen.
    if (context.leaf && this.app.workspace.revealLeaf) {
      try {
        this.app.workspace.revealLeaf(context.leaf);
      } catch (_error) {
        // revealLeaf is best-effort; scrolling below still helps when visible.
      }
    }
    const effects =
      typeof EditorView.scrollIntoView === "function"
        ? [EditorView.scrollIntoView(picked.from, { y: "center" })]
        : [];
    context.cm.dispatch({ selection: { anchor: picked.from }, effects: effects });
    context.cm.focus();
    this.focusReviewItem(id);
    this.syncRangeCursor(path, id, cursor);
    return true;
  }

  /** Reflect a new cursor position in the panel's picker and quote row. */
  syncRangeCursor(path, id, index) {
    const view = this.listView;
    const root = view && view.contentEl;
    if (!root || typeof root.querySelectorAll !== "function") return;
    const record = this.store.peek(path);
    const target =
      record.changes.find((item) => item.id === id) ||
      record.comments.find((item) => item.id === id);
    if (!target) return;
    const ranges = ReviewCore.recordRanges(target);
    const range = ranges[index];

    for (const picker of root.querySelectorAll(".review-range-picker")) {
      if (attr(picker, "data-review-id") === id) {
        picker.textContent = index + 1 + "/" + ranges.length;
      }
    }
    for (const row of root.querySelectorAll("[data-review-quote]")) {
      if (attr(row, "data-review-quote") !== id) continue;
      row.textContent =
        truncate(rangeLabelText(range, target), 120) ||
        (target.kind === "insert" ? "（插入点）" : "（光标位置）");
    }
  }

  /** Previous/next linked position of one record, wrapping around. */
  stepRange(path, id, delta) {
    const resolved = this.resolveDocument(path);
    const record = resolved || this.store.peek(path);
    const item =
      record.changes.find((entry) => entry.id === id) ||
      record.comments.find((entry) => entry.id === id);
    if (!item) return false;
    const ranges = ReviewCore.recordRanges(item);
    if (ranges.length < 2) {
      new Notice("该条目只有一处位置");
      return false;
    }
    const current = Number.isInteger(this.rangeCursor[id]) ? this.rangeCursor[id] : 0;
    const next = ReviewCore.nextLiveRangeIndex(ranges, current, delta);
    if (next === -1) {
      new Notice("该条目的位置均已失效");
      return false;
    }
    return this.jumpToRange(path, id, next);
  }

  /** Attach the current editor selection to a comment or revision. */
  async appendSelectionToRecord(path, id) {
    const context = this.getContextByPath(path) || this.activeContext();
    if (!context) {
      new Notice("请先打开该笔记");
      return false;
    }
    // A real non-empty selection is always authoritative. Clicking a panel
    // button can blur the editor and collapse it, so a remembered selection is
    // the second fallback for comments and deletion revisions.
    const selection = context.cm.state.selection.main;
    let from = null;
    let to = null;
    if (selection && selection.from !== selection.to) {
      from = Math.min(selection.from, selection.to);
      to = Math.max(selection.from, selection.to);
    }
    const record = this.store.peek(path);
    const target = record.changes.find((item) => item.id === id);
    if (target) {
      if (from !== null) return this.appendChangeRange(path, id, from, to);

      const remembered =
        this.lastSelection &&
        this.lastSelection.path === path &&
        this.lastSelection.from !== this.lastSelection.to
          ? this.lastSelection
          : null;

      if (target.kind === "insert" && remembered) {
        // For insertions the remembered selection only identifies an existing
        // temporary insertion card. It must never turn unrelated baseline text
        // such as "hello" into a newly inserted linked position.
        const rememberedSources = this.pendingSiblingChanges(record, target).filter((item) =>
          ReviewCore.recordRanges(item).some(
            (range) =>
              !range.lost &&
              range.from >= remembered.from &&
              range.to <= remembered.to
          )
        );
        if (rememberedSources.length === 1) {
          return this.appendChangeSource(path, id, rememberedSources[0].id);
        }
        if (rememberedSources.length > 1) {
          new Notice("所选范围包含多条可追加修订，请只选中其中一条");
          return false;
        }
      } else if (remembered) {
        return this.appendChangeRange(path, id, remembered.from, remembered.to);
      }

      const cursor = this.appendCursor(context, selection);
      const nearby = this.resolveCursorChange(record, target, cursor);
      if (nearby.status === "target") {
        new Notice("该位置已在此修订中");
        return true;
      }
      if (nearby.status === "source") {
        return this.appendChangeSource(path, id, nearby.source.id);
      }
      if (nearby.status === "ambiguous") {
        new Notice("光标附近有多条可追加修订，请先选中要追加的文本");
        return false;
      }

      // Keep the previous convenience behavior only when there is exactly one
      // possible sibling. Multiple siblings require an explicit cursor or
      // selection so appending never guesses the wrong revision.
      const siblings = this.pendingSiblingChanges(record, target);
      if (siblings.length === 1) {
        return this.appendChangeSource(path, id, siblings[0].id);
      }
      new Notice("没有可追加的修订，请将光标放在另一条同类型修订内或旁边");
      return false;
    }

    if (from === null) {
      if (
        this.lastSelection &&
        this.lastSelection.path === path &&
        this.lastSelection.from !== this.lastSelection.to
      ) {
        from = this.lastSelection.from;
        to = this.lastSelection.to;
      }
    }
    if (from === null) {
      new Notice("请先在文档中选中要追加的文本");
      return false;
    }
    return this.appendCommentRange(path, id, from, to);
  }

  /** Current caret, preferring the last real editor caret after panel blur. */
  appendCursor(context, selection) {
    if (context.cm.hasFocus && Number.isInteger(selection && selection.head)) {
      return selection.head;
    }
    // A blurred CodeMirror can synthesize a caret at offset zero. Never treat
    // that as user intent; only the caret captured while the editor had focus
    // is a valid source after clicking the review panel.
    return this.lastCursor &&
      this.lastCursor.path === this.pathForContext(context) &&
      Number.isInteger(this.lastCursor.head)
      ? this.lastCursor.head
      : null;
  }

  pathForContext(context) {
    return context && context.path ? context.path : null;
  }

  /** Pending sibling revisions of the same kind and insertion mode. */
  pendingSiblingChanges(record, target) {
    return record.changes.filter(
      (item) =>
        item.id !== target.id &&
        item.kind === target.kind &&
        item.status === "pending" &&
        !item.lost &&
        (target.kind !== "insert" || !!item.inDoc === !!target.inDoc)
    );
  }

  /** Shortest distance from an offset to any live range of a revision. */
  distanceToChange(change, offset) {
    let best = Infinity;
    for (const range of ReviewCore.recordRanges(change)) {
      if (range.lost) continue;
      const distance =
        offset < range.from ? range.from - offset : offset > range.to ? offset - range.to : 0;
      if (distance < best) best = distance;
    }
    return best;
  }

  /**
   * Resolve the revision under or immediately beside the caret. A one-character
   * radius makes clicking next to a marked word sufficient; equal-distance
   * candidates are rejected rather than guessed.
   */
  resolveCursorChange(record, target, cursor) {
    if (!Number.isInteger(cursor)) return { status: "none" };
    const candidates = [];
    const targetDistance = this.distanceToChange(target, cursor);
    if (targetDistance <= 1) {
      candidates.push({ id: target.id, distance: targetDistance, target: target });
    }
    for (const source of this.pendingSiblingChanges(record, target)) {
      const distance = this.distanceToChange(source, cursor);
      if (distance <= 1) candidates.push({ id: source.id, distance: distance, source: source });
    }
    if (candidates.length === 0) return { status: "none" };
    const nearest = Math.min(...candidates.map((item) => item.distance));
    const closest = candidates.filter((item) => item.distance === nearest);
    const ids = new Set(closest.map((item) => item.id));
    if (ids.size !== 1) return { status: "ambiguous" };
    return closest[0].source
      ? { status: "source", source: closest[0].source }
      : { status: "target" };
  }

  /**
   * Move every live position of one temporary revision into another revision.
   * This is a metadata-only operation: it deliberately never rewrites the note.
   */
  async appendChangeSource(path, targetId, sourceId) {
    const context = this.getContextByPath(path);
    if (!context) {
      new Notice("笔记已关闭，未追加关联位置");
      return false;
    }
    const record = this.store.peek(path);
    const target = record.changes.find((item) => item.id === targetId);
    const source = record.changes.find((item) => item.id === sourceId);
    if (!target || !source || target.id === source.id) {
      new Notice("修订不存在或已删除");
      return false;
    }
    if (
      target.kind !== source.kind ||
      target.status !== "pending" ||
      source.status !== "pending" ||
      target.lost ||
      source.lost ||
      (target.kind === "insert" && !!target.inDoc !== !!source.inDoc)
    ) {
      new Notice("只能追加同类型且仍在待处理状态的修订");
      return false;
    }

    const docText = context.cm.state.doc.toString();
    const targetRanges = ReviewCore.recordRanges(target).filter(
      (range) => !range.lost && range.from < range.to
    );
    const sourceRanges = ReviewCore.recordRanges(source).filter((range) => !range.lost);
    if (sourceRanges.length === 0) {
      new Notice("来源修订没有可追加的有效位置");
      return false;
    }

    const otherKind = target.kind === "insert" ? "delete" : "insert";
    for (const sourceRange of sourceRanges) {
      const start = Math.min(sourceRange.from, sourceRange.to);
      const end = Math.max(sourceRange.from, sourceRange.to);
      for (const item of record.changes) {
        if (item.id === source.id || item.kind !== otherKind || item.status !== "pending" || item.lost) {
          continue;
        }
        for (const range of ReviewCore.recordRanges(item)) {
          if (range.lost || range.from === range.to) continue;
          if (range.from < end && range.to > start) {
            new Notice("该修订与另一类修订重叠，无法合并");
            return false;
          }
        }
      }
      for (const targetRange of targetRanges) {
        if (targetRange.from === start && targetRange.to === end) continue;
        if (start < targetRange.to && end > targetRange.from) {
          new Notice("来源修订与目标修订的位置重叠，无法合并");
          return false;
        }
      }
    }

    for (const range of sourceRanges) {
      ReviewCore.appendCommentRange(target, range.from, range.to, docText);
    }
    record.changes = record.changes.filter((item) => item.id !== source.id);
    delete this.rangeCursor[source.id];
    this.forgetSuggestionIds(path, new Set([source.id]));
    this.invalidate(path);
    await this.store.save();
    this.refreshEditors(path);
    new Notice("已合并临时修订，并追加为第 " + target.ranges.length + " 处关联位置");
    return true;
  }

  async appendChangeRange(path, changeId, from, to) {
    const context = this.getContextByPath(path);
    if (!context) {
      new Notice("笔记已关闭，未追加关联位置");
      return false;
    }
    const record = this.store.peek(path);
    const change = record.changes.find((item) => item.id === changeId);
    if (!change) {
      new Notice("修订不存在或已删除");
      return false;
    }
    const docText = context.cm.state.doc.toString();
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    // Appending marks the selection as another position of this revision. The
    // selection must therefore never cross a pending revision of the other
    // kind: a span that is both struck and marked inserted is exactly the
    // "mixed revisions" confusion users reported.
    const otherKind = change.kind === "insert" ? "delete" : "insert";
    for (const item of record.changes) {
      if (item.id === changeId || item.kind !== otherKind || item.status !== "pending" || item.lost) continue;
      for (const range of ReviewCore.recordRanges(item)) {
        if (range.lost || range.from === range.to) continue;
        if (range.from < end && range.to > start) {
          new Notice("选区与另一条修订重叠，请调整选区后再追加");
          return false;
        }
      }
    }
    // Re-selecting a span the revision already covers is a no-op, not a
    // duplicate linked position.
    for (const range of ReviewCore.recordRanges(change)) {
      if (!range.lost && range.from === start && range.to === end) {
        new Notice("该位置已在此修订中");
        return true;
      }
    }
    // A selection that partially overlaps one of the revision's own positions
    // would draw two conflicting marks over the same characters.
    for (const range of ReviewCore.recordRanges(change)) {
      if (range.lost || range.from === range.to) continue;
      if (range.from < end && range.to > start) {
        new Notice("选区与该修订已有位置重叠，请选择另一处文本");
        return false;
      }
    }
    // A fresh revision is a temporary card for the text the user selected.
    // When that exact card is attached to another revision, move it instead of
    // leaving it as a second card. This applies to both deletions and
    // in-document insertions; only fully covered records are consumed.
    const spansInDoc = change.kind !== "insert" || !!change.inDoc;
    const consumed = record.changes.filter((item) => {
      if (
        item.id === changeId ||
        item.kind !== change.kind ||
        item.status !== "pending" ||
        item.lost ||
        (item.kind === "insert" && !!item.inDoc !== !!change.inDoc)
      ) {
        return false;
      }
      const ranges = ReviewCore.recordRanges(item);
      if (spansInDoc) {
        const live = ranges.filter((range) => !range.lost && range.from < range.to);
        return live.length > 0 && live.every((range) => range.from >= start && range.to <= end);
      }
      // Legacy out-of-document insertions are zero-width cards. Consume one
      // whose insertion point lies in the selected span.
      return ranges.length > 0 && ranges.every((range) => !range.lost && range.from >= start && range.from <= end);
    });
    ReviewCore.appendCommentRange(change, from, to, docText);
    const primary = ReviewCore.recordRanges(change)[0] || null;
    if (primary && primary.from !== primary.to) {
      primary.quote = docText.slice(primary.from, primary.to);
      change.quote = primary.quote;
    }
    if (consumed.length > 0) {
      const ids = new Set(consumed.map((item) => item.id));
      record.changes = record.changes.filter((item) => !ids.has(item.id));
      for (const id of ids) delete this.rangeCursor[id];
      this.forgetSuggestionIds(path, ids);
    }
    this.invalidate(path);
    await this.store.save();
    this.refreshEditors(path);
    new Notice(
      consumed.length > 0
        ? "已合并临时修订，并追加为第 " + change.ranges.length + " 处关联位置"
        : "已追加关联位置（第 " + change.ranges.length + " 处）"
    );
    return true;
  }
  /** Drop consumed suggestion actions so an old Ctrl+Z cannot resurrect them. */
  forgetSuggestionIds(path, ids) {
    this.suggestionHistory = (this.suggestionHistory || []).filter((entry) => {
      if (entry.path !== path || entry.kind !== "delete") return true;
      entry.ids = (entry.ids || []).filter((id) => !ids.has(id));
      return entry.ids.length > 0;
    });
  }
}

module.exports = ReviewPlugin;
