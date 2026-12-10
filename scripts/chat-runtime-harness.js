"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "..", "copilot.js"), "utf8");
const readingSource = fs.readFileSync(path.join(__dirname, "..", "reading-notes.js"), "utf8");
const llm = { apiBaseURL: "https://example.invalid/v1", apiKey: "test", model: "test", requestJSON: "" };
const clone = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
	let resolve, reject;
	const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function runtime({ abortController = true } = {}) {
	const errors = [];
	const scope = { AbortController: abortController ? AbortController : undefined, TextDecoder, DOMException,
		Zotero: { debug() {}, logError: (error) => errors.push(error), Prefs: { get() {}, set() {} } },
		fetch: async () => { throw new Error("Unexpected network request in regression test"); } };
	vm.createContext(scope);
	vm.runInContext(source, scope, { filename: "copilot.js" });
	const c = scope.ZoteroCopilot;
	c.getActiveSystemPrompt = () => ({ content: "Academic assistant" });
	c.getChatHistoryMessageCount = () => 20;
	return { c, scope, errors };
}

test("Zotero 10 library searches use plural selection without calling the legacy getter", async () => {
	const { c, scope } = runtime();
	let searchedLibraryID;
	scope.Zotero.Search = class {
		addCondition() {}
		async search() { searchedLibraryID = this.libraryID; return []; }
	};
	const window = { ZoteroPane: {
		getSelectedItems: () => [],
		getSelectedLibraryIDs: () => [7],
		getSelectedLibraryID() { throw new Error("Removed singular selection API"); }
	} };
	const result = await c.runSearchLibraryItemsTool({ query: "Reference" }, { window });
	assert.equal(searchedLibraryID, 7);
	assert.equal(result.ok, true);
	assert.equal(result.count, 0);
});

test("Zotero 8 and 9 retain the singular library selection fallback", () => {
	const { c } = runtime();
	const window = { ZoteroPane: { getSelectedItems: () => [], getSelectedLibraryID: () => 9 } };
	assert.equal(c.getActiveLibraryID(window), 9);
});

test("a selection spanning libraries requires an explicit library before searching", async () => {
	const { c, scope } = runtime();
	scope.Zotero.Libraries = { userLibraryID: 1 };
	let searches = 0;
	scope.Zotero.Search = class {
		addCondition() {}
		async search() { searches++; return []; }
	};
	for (const selectedItems of [[], [
		{ libraryID: 7, isRegularItem: () => true },
		{ libraryID: 8, isRegularItem: () => true }
	]]) {
		const window = { ZoteroPane: { getSelectedItems: () => selectedItems, getSelectedLibraryIDs: () => [7, 8] } };
		await assert.rejects(c.runSearchLibraryItemsTool({ query: "Reference" }, { window }), /多个资料库/);
	}
	assert.equal(searches, 0);
});

test("selected items from one library disambiguate a multiple-library view", () => {
	const { c } = runtime();
	const window = { ZoteroPane: {
		getSelectedItems: () => [{ libraryID: 8 }, { libraryID: 8 }],
		getSelectedLibraryIDs: () => [7, 8]
	} };
	assert.equal(c.getActiveLibraryID(window), 8);
});

test("multiple selected collection rows in one library can be searched", () => {
	const { c } = runtime();
	const window = { ZoteroPane: {
		getSelectedItems: () => [], getSelectedLibraryIDs: () => [7, 7],
		getSelectedLibraryID() { throw new Error("Multiple collection rows selected"); }
	} };
	assert.equal(c.getActiveLibraryID(window), 7);
});

test("the supplied window takes precedence and an empty selection falls back to the user library", () => {
	const { c, scope } = runtime();
	scope.Zotero.Libraries = { userLibraryID: 3 };
	scope.Zotero.getMainWindows = () => [{ ZoteroPane: { getSelectedItems: () => [], getSelectedLibraryIDs: () => [8] } }];
	const window = { ZoteroPane: { getSelectedItems: () => [], getSelectedLibraryIDs: () => [7] } };
	assert.equal(c.getActiveLibraryID(window), 7);
	scope.Zotero.getMainWindows = () => [];
	window.ZoteroPane.getSelectedLibraryIDs = () => [];
	window.ZoteroPane.getSelectedLibraryID = () => { throw new Error("Must not call the legacy getter on Zotero 10"); };
	assert.equal(c.getActiveLibraryID(window), 3);
	assert.equal(c.getActiveLibraryID(), 3);
});

test("reader attachments use their parent item and missing group items can reconnect", () => {
	const { c, scope } = runtime();
	vm.runInContext(readingSource, scope, { filename: "reading-notes.js" });
	const parent = { key: "ARTICLE1", libraryID: 9, isRegularItem: () => true };
	const pdf = { key: "PDF00001", libraryID: 9, parentID: 2, parentItem: parent, isPDFAttachment: () => true };
	c.getCurrentReaderPDFAttachment = () => pdf;
	c.getSelectedItem = () => ({ key: "UNRELATED", libraryID: 1, isRegularItem: () => true });
	c.getItemLabel = (item) => item.key;
	scope.Zotero.Libraries = { userLibraryID: 1, get: () => ({ libraryType: "group" }) };
	scope.Zotero.Groups = { getGroupIDFromLibraryID: () => 26, getLibraryIDFromGroupID: () => 9 };
	scope.Zotero.Items = { getByLibraryAndKey: (library, key) => library === 9 && key === parent.key ? parent : null };
	const document = c.getReadingDocument({});
	assert.equal(document.id, "group:26:ARTICLE1");
	assert.equal(c.getReadingItem(document), parent);
	parent.deleted = true;
	assert.equal(c.getReadingItem(document), null);
	parent.deleted = false;
	assert.equal(c.getReadingItem(document), parent);
	c.getCurrentReaderPDFAttachment = () => ({ ...pdf, parentID: null, parentItem: null });
	assert.equal(c.getReadingDocument({}).id, "group:26:PDF00001");
});

test("the current document is an optional source and its snapshot is reused", async () => {
	const { c, scope } = runtime();
	vm.runInContext(readingSource, scope, { filename: "reading-notes.js" });
	const state = { readingDocument: {}, window: {} };
	const sourceRef = { sourceID: "article", textSnapshot: "extracted text" };
	let extractions = 0;
	c.getReadingItem = () => ({});
	c.getConversationRuntimeConfig = () => ({ regularItemContextMode: "fulltext" });
	c.resolveContextSource = async () => { extractions++; return { ok: true, sourceRef }; };
	assert.equal((await c.withReadingSource(state, []))[0], sourceRef);
	assert.equal((await c.withReadingSource(state, [sourceRef])).length, 1);
	state.readingSourceDisabled = true;
	assert.equal((await c.withReadingSource(state, [])).length, 0);
	assert.equal(extractions, 1);
});

test("declining MinerU still uses local text and lets the next reading turn ask again", async () => {
	const { c, scope } = runtime();
	vm.runInContext(readingSource, scope, { filename: "reading-notes.js" });
	const state = { readingDocument: {}, window: {} };
	const sourceRef = { sourceID: "article", textSnapshot: "local text" };
	const firstTurn = { fromChat: true };
	c.getReadingItem = () => ({});
	c.getConversationRuntimeConfig = () => ({ regularItemContextMode: "full" });
	c.resolveContextSource = async (_item, _window, confirmation) => {
		confirmation.approved = false;
		return { ok: true, sourceRef };
	};
	assert.equal((await c.withReadingSource(state, [], firstTurn))[0], sourceRef);
	assert.equal(firstTurn.approved, false);
	assert.equal(state.readingSource, undefined);
});

test("the reading manager can open a note whose Zotero item is missing", async () => {
	const { c, scope } = runtime();
	vm.runInContext(readingSource, scope, { filename: "reading-notes.js" });
	const missing = { id: "personal:MISSING1", itemKey: "MISSING1", title: "Missing article" };
	const available = { id: "personal:ARTICLE1", itemKey: "ARTICLE1", title: "Existing article" };
	const state = { sessionMode: "manager", managerSearch: { value: "article" }, managerFilter: { value: "missing" },
		managerList: { replaceChildren(...rows) { this.rows = rows; } }, readingNotes: [missing, available].map(document => ({
			data: { document, updatedAt: "2026-12-08T00:00:00.000Z" }
		})) };
	c.html = (_doc, _tag, options) => ({ ...options, children: [], appendChild(child) { this.children.push(child); },
		addEventListener(_event, handler) { this.activate = handler; } });
	c.getReadingItem = document => document === available ? {} : null;
	c.getItemLabel = () => available.title;
	c.getReadingDocument = () => available;
	c.watchReadingSelection = () => {};
	c.showReadingDocument = async (_view, document) => { state.opened = document; };
	c.renderReadingManager(state);
	const [row] = state.managerList.rows;
	assert.equal(state.managerList.rows.length, 1);
	assert.equal(row.children[0].textContent, missing.title);
	assert.match(row.children[1].textContent, /原条目不可用/);
	await row.children[2].children[0].activate();
	assert.equal(state.sessionMode, "reading");
	assert.equal(state.opened, missing);
	assert.equal(state.readingSelectionID, available.id);
});

test("opening the sidebar after an upgrade refreshes its existing stylesheet", () => {
	const { c } = runtime();
	c.ensureKatexRuntime = () => {};
	c.ensureKatexAssets = () => {};
	const style = { isConnected: true, textContent: ".zc-source-list { flex-wrap:wrap; }" };
	const doc = { getElementById: () => style };
	c.ensureDocumentStyle(doc);
	assert.equal(style.textContent, c.getViewCSS());
});

test("the source list reports the number of hidden entries and updates after a resize", () => {
	const { c } = runtime();
	const classes = new Set();
	const more = {
		hidden: true, expanded: "false",
		getAttribute() { return this.expanded; },
		setAttribute(_name, value) { this.expanded = value; }
	};
	const chips = {
		children: Array.from({ length: 11 }, (_, index) => ({
			hidden: false,
			getBoundingClientRect: () => ({ left: index * 106, right: index * 106 + 100 })
		})),
		get childElementCount() { return this.children.length; },
		get clientWidth() { return list.clientWidth - (!more.hidden && !classes.has("is-measuring") ? 60 : 0); },
		get scrollWidth() { return Math.max(this.clientWidth, this.childElementCount * 106 - 6); },
		getBoundingClientRect() { return { left: 0, right: this.clientWidth }; }
	};
	const list = { clientWidth: 280, children: [chips, more], classList: {
		add: (name) => classes.add(name),
		remove: (name) => classes.delete(name),
		toggle: (name, active) => active ? classes.add(name) : classes.delete(name)
	} };
	const visibleCount = () => chips.children.filter(chip => !chip.hidden).length;
	c.layoutSourceList(list);
	assert.equal(more.textContent, "还有 9 条");
	assert.equal(more.title, "展开已折叠的文献");
	assert.equal(more.hidden, false);
	assert.equal(visibleCount(), 2);
	more.expanded = "true";
	c.layoutSourceList(list);
	assert.equal(more.textContent, "收起文献");
	assert.equal(more.title, "收起文献列表");
	assert.equal(classes.has("is-expanded"), true);
	assert.equal(visibleCount(), 11);
	more.expanded = "false";
	c.layoutSourceList(list);
	assert.equal(visibleCount(), 2);
	list.clientWidth = 380;
	c.layoutSourceList(list);
	assert.equal(visibleCount(), 3);
	assert.equal(more.textContent, "还有 8 条");
	list.clientWidth = 1300;
	c.layoutSourceList(list);
	assert.equal(more.hidden, true);
	assert.equal(visibleCount(), 11);
});

test("mode buttons and the current session occupy separate rows, with actions behind one button", () => {
	const { c, scope } = runtime();
	vm.runInContext(readingSource, scope, { filename: "reading-notes.js" });
	const doc = {
		createElementNS(_namespace, tag) {
			return {
				tag, children: [], attrs: {},
				get firstElementChild() { return this.children[0]; },
				addEventListener() {},
				setAttribute(name, value) { this.attrs[name] = String(value); if (name === "hidden") this.hidden = true; },
				insertBefore(child, next) {
					if (child.parentNode) child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1);
					child.parentNode = this;
					this.children.splice(next === null ? this.children.length : this.children.indexOf(next), 0, child);
					return child;
				},
				appendChild(child) { return this.insertBefore(child, null); },
				append(...children) { children.forEach(child => this.appendChild(child)); }
			};
		}
	};
	const state = { ...c.buildViewUI(doc), sessionMode: "independent", currentSession: {} };
	assert.deepEqual(Array.from(state.modeRow.children, button => button.textContent), ["独立会话", "阅读笔记", "管理笔记"]);
	assert.equal(state.modeRow.parentNode.parentNode, state.sessionRow.parentNode);
	assert.equal(state.sessionSelect.parentNode, state.sessionRow);
	assert.equal(state.sessionActions.parentNode, state.sessionRow);
	assert.equal(state.profileSettingsButton.parentNode, state.modeRow.parentNode);
	for (const button of [state.newChatButton, state.sessionSettingsButton]) {
		assert.equal(button.children[0].tag, "svg");
		assert.equal(button.children[0].attrs["aria-hidden"], "true");
		assert.equal(button.children[0].attrs.class, undefined);
	}
	assert.equal(state.composerSubmit.children.at(-2), state.status);
	assert.equal(state.composerSubmit.children.at(-1), state.sendButton);
	assert.equal(state.status.attrs.role, "status");
	state.status.classList = { toggle() {} };
	c.setStatus(state, "正在保存会话，请稍候");
	assert.equal(state.status.title, state.status.textContent);
	assert.deepEqual(Array.from(state.sessionActionsMenu.children, button => button.textContent), ["重命名", "复制会话", "删除会话"]);
	c.updateReadingControls(state);
	c.setSessionActionsOpen(state, true);
	assert.equal(state.sessionActionsMenu.hidden, false);
	assert.equal(state.sessionSettingsButton.attrs["aria-expanded"], "true");
	state.sessionMode = "reading";
	c.updateReadingControls(state);
	assert.equal(state.modeButtons.reading.attrs["aria-pressed"], "true");
	assert.equal(state.sessionActionsMenu.hidden, true);
	assert.equal(state.readingDocumentLabel.hidden, false);
	state.sessionMode = "manager";
	c.updateReadingControls(state);
	assert.equal(state.sessionRow.hidden, true);
	assert.equal(state.readingManager.hidden, false);
	assert.equal(state.composerResizeBar.hidden, true);
	assert.equal(state.root.children.at(-1), state.status);
	assert.ok(!state.profileSettingsButton.parentNode.hidden);
	state.sessionMode = "independent";
	c.updateReadingControls(state);
	assert.equal(state.composerSubmit.children.at(-2), state.status);
});

test("choosing a new storage directory keeps the source and only activates a verified database", async () => {
	const { c, scope } = runtime();
	const dataDirectory = "C:\\Zotero";
	const defaultFolder = path.win32.join(dataDirectory, "zotero-copilot");
	const targetFolder = "D:\\Reading";
	const brokenFolder = "E:\\Wrong";
	const filename = "zotero-copilot.sqlite";
	const pick = name => path.win32.join(name, filename);
	const databases = new Map([[pick(defaultFolder), "current history"], [pick(brokenFolder), "invalid"]]);
	const preferences = new Map();
	let sourceClosed = false;
	scope.PathUtils = { ...path.win32, parent: path.win32.dirname };
	scope.Zotero.isWin = true;
	scope.Zotero.DataDirectory = { dir: dataDirectory };
	scope.Zotero.Prefs.get = key => preferences.get(key);
	scope.Zotero.Prefs.set = (key, value) => preferences.set(key, value);
	scope.Zotero.DBConnection = class { constructor(database) { this.path = database; } };
	scope.ZoteroCopilotSessionStore = class {
		constructor(connection) { this.connection = connection; }
		async verify() { if (databases.get(this.connection.path) === "invalid") throw new Error("invalid database"); }
		async initialize() {}
		async close() {}
	};
	scope.IOUtils = {
		async exists(file) { return databases.has(file); },
		async move(from, to, { noOverwrite }) {
			assert.equal(noOverwrite, true);
			assert.equal(databases.has(to), false);
			databases.set(to, databases.get(from));
			databases.delete(from);
		},
		async remove(file) { databases.delete(file); }
	};
	c.sessionStorePromise = Promise.resolve({
		async copyTo(temp) { databases.set(temp, databases.get(pick(defaultFolder))); },
		async close() { sourceClosed = true; }
	});
	await assert.rejects(c.setSessionStorageDirectory(brokenFolder, { openExisting: true }), /invalid database/);
	assert.equal(c.getSessionStorePath(), pick(defaultFolder));
	assert.equal(sourceClosed, false);
	await assert.rejects(c.setSessionStorageDirectory(brokenFolder), /目标文件状态有变/);
	assert.equal(databases.get(pick(brokenFolder)), "invalid");
	assert.equal(await c.setSessionStorageDirectory(targetFolder), true);
	assert.equal(c.getSessionStorePath(), pick(targetFolder));
	assert.equal(databases.get(pick(defaultFolder)), "current history");
	assert.equal(databases.get(pick(targetFolder)), "current history");
	assert.equal(sourceClosed, true);
	assert.equal(c.sessionStorageGeneration, undefined);
	await c.setSessionStorageDirectory(dataDirectory, { openExisting: true });
	assert.equal(c.getSessionStorePath(), pick(defaultFolder));
	assert.equal(c.sessionStorageGeneration, 1);
});

test("the old default database and automatic restore backups move into the plugin folder", async () => {
	const { c, scope } = runtime();
	const dataDirectory = "C:\\Zotero";
	const folder = path.win32.join(dataDirectory, "zotero-copilot");
	const oldPath = path.win32.join(dataDirectory, "zotero-copilot.sqlite");
	const newPath = path.win32.join(folder, "zotero-copilot.sqlite");
	const backupName = "zotero-copilot-before-restore-backup-1234-abcd.json";
	const oldBackup = path.win32.join(dataDirectory, backupName);
	const files = new Map([[oldPath, "existing chats"], [`${oldPath}-wal`, "pending"], [oldBackup, "previous chats"]]);
	const events = [];
	scope.PathUtils = { ...path.win32, parent: path.win32.dirname, filename: path.win32.basename };
	scope.Zotero.DataDirectory = { dir: dataDirectory };
	scope.Zotero.DBConnection = class {};
	scope.ZoteroCopilotSessionStore = class {
		async verify() { events.push("verify"); }
		async checkpointForMove() { events.push("checkpoint"); }
		async close() { events.push("close"); }
	};
	scope.IOUtils = {
		async makeDirectory(directory) { assert.equal(directory, folder); },
		async exists(file) { return files.has(file); },
		async stat(file) { return { type: "regular", size: files.get(file).length }; },
		async getChildren(directory) { assert.equal(directory, dataDirectory); return Array.from(files.keys()); },
		async move(from, to, options) {
			assert.equal(options.noOverwrite, true);
			assert.equal(files.has(to), false);
			events.push("move");
			files.set(to, files.get(from));
			files.delete(from);
		}
	};
	assert.equal(c.getSessionStorePath(), newPath);
	assert.equal(c.getSessionStorePath(dataDirectory), newPath);
	await assert.rejects(c.prepareDefaultSessionStorage(newPath), /未合并的日志/);
	assert.equal(files.get(oldPath), "existing chats");
	assert.equal(files.has(newPath), false);
	files.delete(`${oldPath}-wal`);
	await c.prepareDefaultSessionStorage(newPath);
	assert.deepEqual(events.slice(-5), ["verify", "checkpoint", "close", "move", "move"]);
	assert.equal(files.get(newPath), "existing chats");
	assert.equal(files.get(path.win32.join(folder, backupName)), "previous chats");
	assert.equal(files.has(oldPath), false);
	assert.equal(files.has(oldBackup), false);
	await c.prepareDefaultSessionStorage(newPath);
	assert.equal(files.get(newPath), "existing chats");
});

function chatRig(options) {
	const rig = runtime(options);
	const { c } = rig;
	const session = { item: {}, attachment: { id: 1 }, store: {}, data: {
		sessionID: "test-session", title: "Existing title", autoTitleLocked: true, messages: [] } };
	const state = { window: {}, currentSession: session, sessions: [session], sendButton: {}, stopButton: {}, input: {},
		sessionSelect: { setAttribute() {} } };
	let persisted = clone(session.data);
	rig.saved = [];
	rig.statuses = [];
	c.updateSendButton = () => {};
	c.renderCurrentSession = () => {};
	c.renderSessionMenu = () => {};
	c.setStatus = (_state, message, error = false) => rig.statuses.push({ message, error });
	c.cancelStreamingRender = () => {};
	c.updateStreamingText = () => {};
	c.finalizeStreamingText = () => {};
	c.ensureReasoningNode = () => {};
	c.appendStreamingAssistantMessage = () => ({
		message: { messageID: c.makeID("assistant"), role: "assistant", content: "", reasoning: "" },
		node: { remove() {} }, stopWaiting() {}, contentRender: {}, reasoningRender: null
	});
	rig.originalWriteSession = c.writeSession;
	c.writeSession = async (entry) => { persisted = clone(entry.data); rig.saved.push(clone(entry.data)); };
	c.loadStoredSession = async () => session.deleted ? null : ({ ...session, data: clone(persisted) });
	rig.originalRefreshSessions = c.refreshSessions;
	c.refreshSessions = async () => {
		state.currentSession = { ...session, data: clone(persisted) };
		state.sessions = [state.currentSession];
	};
	c.requestChatCompletion = async ({ onDelta }) => { onDelta({ type: "content", text: "Answer" }); return "Answer"; };
	c.generateSessionTitle = async () => "Generated title";
	return Object.assign(rig, { session, state, persisted: () => clone(persisted),
		send: (content = "Question", extra = {}) => c.runUserTurn(state, {
			session: state.currentSession, userMessage: { messageID: c.makeID("user"), role: "user", content }, ...extra
		}) });
}

function assertIdle(state) {
	assert.equal(state.isSending, false);
	assert.equal(state.input.disabled, false);
	assert.equal(state.sendButton.disabled, false);
	assert.equal(state.activeRequestID, null);
	assert.equal(state.currentStreaming, null);
	assert.equal(state.requestAbortController, null);
}

test("saving a message edit defers PDF uploads until the next send", async () => {
	const { c, scope, state, session, persisted } = chatRig();
	const calls = [];
	const pdf = { libraryID: 1, key: "PDF1", isAttachment: () => true, isPDFAttachment: () => true,
		getField: () => "Paper", attachmentText: "Zotero text" };
	scope.Zotero.Items = { getByLibraryAndKey: () => pdf };
	state.window.confirm = () => { calls.push("confirm"); return true; };
	state.window.ZoteroMineru = { getSettings: () => ({ apiToken: "test" }),
		parseAttachmentWithMineru: async () => { calls.push("parse"); return { markdownText: "MinerU text" }; } };
	state.sessionRuntimeOptions = new Map();
	state.pendingSourceRefs = [];
	state.editTargetMessageID = "previous";
	state.editTargetRole = "user";
	session.data.messages = [{ messageID: "previous", role: "user", content: "Previous question" }];
	c.findMineruMarkdownAttachment = () => null;
	c.renderPendingSources = () => {};
	c.renderMessages = () => {};
	state.input.value = "Edited question";
	await c.addPendingItemsToComposer(state, [pdf]);
	await c.handleSend(state);
	assert.deepEqual(calls, []);
	assert.equal(persisted().messages[0].sourceRefs[0].pendingResolution, "pdf");
	state.input.value = "Follow-up";
	c.requestChatCompletion = async ({ session: data }) => {
		calls.push("model");
		assert.equal(data.messages[0].sourceRefs[0].textSnapshot, "MinerU text");
		return "Answer";
	};
	await c.handleSend(state);
	assert.deepEqual(calls, ["confirm", "parse", "model"]);
	assert.equal(persisted().messages[0].sourceRefs[0].pendingResolution, undefined);
	assertIdle(state);
});

test("empty chats stay out of history until a first message is saved", async () => {
	const { c, state, session, statuses, originalWriteSession } = chatRig();
	state.sessionMode = "independent";
	state.independentSessionID = session.data.sessionID;
	c.renderPendingSources = () => {};
	c.writeSession = originalWriteSession;
	c.generateSessionTitle = async () => null;
	let diskAvailable = false, creates = 0, requests = 0;
	let stored = null;
	c.getSessionStore = async () => ({
		async create(data) {
			creates++;
			assert.equal(data.messages.length, 1);
			if (!diskAvailable) throw new Error("disk unavailable");
			stored = clone(data);
			return { data: stored, revision: 0 };
		},
		async save(entry) { stored = clone(entry.data); return entry.revision + 1; }
	});
	c.requestChatCompletion = async () => { requests++; throw new Error("model offline"); };
	state.input.value = "unsent draft";
	await c.handleNewChat(state);
	assert.equal(state.input.value, "");
	assert.equal(state.currentSession, null);
	assert.equal(state.independentSessionID, null);
	assert.equal(creates, 0);
	assert.equal(state.sessions.length, 1);
	state.input.value = "   ";
	await c.handleSend(state);
	assert.equal(creates, 0);
	state.input.value = "unsaved question";
	await c.handleSend(state);
	assert.equal(state.currentSession.revision, null);
	assert.equal(state.sessions.length, 1);
	assert.equal(stored, null);
	assert.equal(requests, 0);
	assert.match(statuses.at(-1).message, /disk unavailable/);
	await c.handleNewChat(state);
	assert.equal(state.sessions.length, 1);
	diskAvailable = true;
	state.input.value = "saved question";
	await c.handleSend(state);
	assert.equal(creates, 2);
	assert.equal(requests, 1);
	assert.equal(stored.messages[0].content, "saved question");
	assert.equal(state.sessions.length, 2);
	assert.equal(state.sessions[0].data.sessionID, state.independentSessionID);
	assert.equal(state.sessions[0].data.messages, undefined);
});

test("deleting the only message removes the stored chat and leaves the current view ready for a new one", async () => {
	for (const mode of ["independent", "reading"]) {
		const { c, state, session } = chatRig();
		state.sessionMode = mode;
		state.window.confirm = () => true;
		session.revision = 0;
		session.data.messages = [{ messageID: "only-message", role: "user", content: "Hello" }];
		const removed = [];
		c.renderPendingSources = () => {};
		c.showReadingDocument = async view => { view.currentSession = null; };
		c.getSessionStore = async () => ({ async remove(id, revision) { removed.push({ id, revision }); } });
		await c.deleteLastMessage(state, "only-message");
		assert.deepEqual(removed, [{ id: session.data.sessionID, revision: 0 }]);
		assert.equal(state.currentSession, null);
		assert.equal(state.sessions.length, 0);
	}
});

test("initial save failure restores controls without starting a model request", async () => {
	const { c, state, session, send, statuses } = chatRig();
	let requests = 0, saves = 0;
	c.writeSession = async () => { saves++; throw new Error("disk unavailable"); };
	c.requestChatCompletion = async () => { requests++; };
	await send();
	assertIdle(state);
	assert.equal(requests, 0);
	assert.equal(saves, 1);
	assert.equal(session.data.messages[0].content, "Question");
	assert.match(statuses.at(-1).message, /保存会话失败.*disk unavailable/);
});

test("answer save failure retains one answer and restores controls", async () => {
	const { c, state, session, send, statuses } = chatRig();
	let saves = 0;
	c.writeSession = async () => { if (++saves === 2) throw new Error("read only"); };
	await send();
	assertIdle(state);
	assert.equal(session.data.messages.filter((message) => message.role === "assistant").length, 1);
	assert.equal(session.data.messages.at(-1).content, "Answer");
	assert.match(statuses.at(-1).message, /保存回答失败.*read only/);
});

test("network and error-save failures keep partial text and unlock the composer", async () => {
	const { c, state, session, send, statuses } = chatRig();
	let saves = 0;
	c.writeSession = async () => { if (++saves > 1) throw new Error("disk full"); };
	c.requestChatCompletion = async ({ onDelta }) => {
		onDelta({ type: "content", text: "Partial answer" });
		throw new Error("connection lost");
	};
	await send();
	assertIdle(state);
	assert(session.data.messages.some((message) => message.content === "Partial answer"));
	assert.match(statuses.at(-1).message, /connection lost.*disk full/);
});

test("stop during the initial save does not start title or chat requests", async () => {
	const { c, state, send } = chatRig();
	const saving = deferred(), started = deferred();
	let saves = 0, requests = 0;
	c.writeSession = async () => { if (++saves === 1) { started.resolve(); await saving.promise; } };
	c.requestChatCompletion = c.generateSessionTitle = async () => { requests++; };
	const turn = send();
	await started.promise;
	c.handleStopGeneration(state);
	saving.resolve();
	await turn;
	assertIdle(state);
	assert.equal(requests, 0);
});

test("reader cancellation works without AbortController and preserves partial output once", async () => {
	const { c, state, session, send } = chatRig({ abortController: false });
	const reply = deferred(), started = deferred();
	let cancellations = 0;
	c.requestChatCompletion = async ({ onReader, onDelta }) => {
		onReader({ cancel() { cancellations++; return Promise.reject(new Error("already closed")); } });
		onDelta({ type: "content", text: "Partial" });
		started.resolve();
		return reply.promise;
	};
	const turn = send();
	await started.promise;
	c.handleStopGeneration(state);
	const finalizing = state.currentStreaming.finalizingPromise;
	c.handleStopGeneration(state);
	await finalizing;
	assertIdle(state);
	assert(cancellations > 0);
	assert.equal(session.data.messages.filter((message) => message.stopped).length, 1);
	reply.resolve("Late answer");
	await turn;
	assert.equal(session.data.messages.at(-1).content, "Partial");
	await flush();
});

test("stop-save failure still restores controls", async () => {
	const { c, state, send, statuses } = chatRig();
	const reply = deferred(), started = deferred();
	let saves = 0;
	c.writeSession = async () => { if (++saves > 1) throw new Error("stop save failed"); };
	c.requestChatCompletion = async () => { started.resolve(); return reply.promise; };
	const turn = send();
	await started.promise;
	c.handleStopGeneration(state);
	await assert.rejects(state.currentStreaming.finalizingPromise, /stop save failed/);
	await flush();
	assertIdle(state);
	assert.match(statuses.at(-1).message, /停止生成失败/);
	reply.resolve("Late answer");
	await turn;
});

test("a stopped request resolving late cannot clear a newer request", async () => {
	const { c, state, send } = chatRig({ abortController: false });
	const firstReply = deferred(), secondReply = deferred(), firstStarted = deferred(), secondStarted = deferred();
	let calls = 0;
	c.requestChatCompletion = async () => {
		if (++calls === 1) { firstStarted.resolve(); return firstReply.promise; }
		secondStarted.resolve(); return secondReply.promise;
	};
	const first = send("First");
	await firstStarted.promise;
	c.handleStopGeneration(state);
	await state.currentStreaming.finalizingPromise;
	const second = send("Second");
	await secondStarted.promise;
	const secondID = state.activeRequestID;
	firstReply.resolve("Old answer");
	await first;
	assert.equal(state.isSending, true);
	assert.equal(state.activeRequestID, secondID);
	secondReply.resolve("New answer");
	await second;
	assertIdle(state);
	assert.equal(state.currentSession.data.messages.at(-1).content, "New answer");
});

test("a slow auto-title does not block the answer or overwrite a later turn", async () => {
	const rig = chatRig();
	const { c, state, session, send } = rig;
	session.data.autoTitleLocked = false;
	const title = deferred(), applied = deferred();
	c.generateSessionTitle = () => title.promise;
	const apply = c.applyGeneratedSessionTitle;
	c.applyGeneratedSessionTitle = async (...args) => { await apply.apply(c, args); applied.resolve(); };
	await send("First question");
	assertIdle(state);
	assert.equal(rig.persisted().messages.at(-1).content, "Answer");
	await send("Second question");
	title.resolve("Research discussion");
	await applied.promise;
	assert.equal(rig.persisted().title, "Research discussion");
	assert.equal(rig.persisted().messages.length, 4);
	assert.equal(state.currentSession.data.messages.length, 4);
});

test("a late session refresh from a stopped turn cannot replace a newer stream", async () => {
	const rig = chatRig();
	const { c, state, session, send } = rig;
	c.refreshSessions = rig.originalRefreshSessions;
	const loading = deferred(), refreshStarted = deferred(), secondReply = deferred(), secondStarted = deferred();
	let loads = 0;
	c.getAllSessions = async () => {
		if (++loads === 1) { refreshStarted.resolve(); return loading.promise; }
		return [session];
	};
	let switches = 0;
	c.switchToSession = async () => { switches++; };
	const first = send("First");
	await refreshStarted.promise;
	c.handleStopGeneration(state);
	await state.currentStreaming.finalizingPromise;
	c.requestChatCompletion = async () => { secondStarted.resolve(); return secondReply.promise; };
	const second = send("Second");
	await secondStarted.promise;
	const secondID = state.activeRequestID;
	loading.resolve([{ ...session, data: { ...session.data, title: "Stale title" } }]);
	await first;
	assert.equal(switches, 0);
	assert.equal(state.isSending, true);
	assert.equal(state.activeRequestID, secondID);
	secondReply.resolve("New answer");
	await second;
	assert.equal(switches, 1);
	assertIdle(state);
});

test("a generated title never replaces a manual rename or revives a deleted session", async () => {
	for (const action of ["rename", "delete"]) {
		const rig = chatRig();
		const { c, state, session, send } = rig;
		session.data.autoTitleLocked = false;
		const title = deferred(), applied = deferred();
		c.generateSessionTitle = () => title.promise;
		const apply = c.applyGeneratedSessionTitle;
		c.applyGeneratedSessionTitle = async (...args) => { await apply.apply(c, args); applied.resolve(); };
		await send();
		if (action === "rename") {
			state.currentSession.data.title = "My title";
			await c.saveSession(state.currentSession);
		}
		else session.deleted = true;
		const writes = rig.saved.length;
		title.resolve("Generated title");
		await applied.promise;
		assert.equal(rig.saved.length, writes);
		if (action === "rename") assert.equal(rig.persisted().title, "My title");
	}
});

test("a failed title request leaves the fallback title and successful answer intact", async () => {
	const { c, state, session, send } = chatRig();
	session.data.autoTitleLocked = false;
	c.generateSessionTitle = async () => { throw new Error("title model offline"); };
	await send("Fallback title");
	await flush();
	assertIdle(state);
	assert.equal(state.currentSession.data.title, "Fallback title");
	assert.equal(state.currentSession.data.messages.at(-1).content, "Answer");
});

test("a manual rename arriving during title I/O is preserved", async () => {
	for (const phase of ["read", "write"]) {
		const rig = chatRig();
		const { c, state, session, send } = rig;
		await send();
		const gate = deferred(), started = deferred();
		const originalRead = c.loadStoredSession, originalWrite = c.writeSession;
		if (phase === "read") c.loadStoredSession = async (...args) => {
			const entry = await originalRead(...args);
			started.resolve(); await gate.promise; return entry;
		};
		else c.writeSession = async (entry) => {
			if (entry.data.title === "AI title") { started.resolve(); await gate.promise; }
			await originalWrite(entry);
		};
		const applying = c.applyGeneratedSessionTitle(state, session, session.data.messages[0].messageID, "Existing title", "AI title");
		await started.promise;
		state.currentSession.data.title = "Manual title";
		const saving = c.saveSession(state.currentSession);
		gate.resolve();
		await Promise.all([applying, saving]);
		assert.equal(state.currentSession.data.title, "Manual title");
		assert.equal(rig.persisted().title, "Manual title");
	}
});

test("session saves serialize, recover after failures, and release their queue", async () => {
	const { c, session } = chatRig();
	const gate = deferred(), started = deferred();
	const order = [];
	c.writeSession = async () => {
		order.push("start");
		if (order.length === 1) { started.resolve(); await gate.promise; throw new Error("first failed"); }
		order.push("finish");
	};
	const first = c.saveSession(session);
	const firstRejected = assert.rejects(first, /first failed/);
	await started.promise;
	const second = c.saveSession(session);
	await flush();
	assert.deepEqual(order, ["start"]);
	gate.resolve();
	await Promise.all([firstRejected, second]);
	assert.deepEqual(order, ["start", "start", "finish"]);
	assert.equal(c.sessionSaveQueues.size, 0);
});

test("regeneration replaces the intended turn without duplicating its user message", async () => {
	const { state, session, send } = chatRig();
	session.data.messages = [
		{ role: "user", messageID: "u1", content: "Old question" },
		{ role: "assistant", messageID: "a1", content: "Old answer" },
		{ role: "user", messageID: "u2", content: "Follow-up" }
	];
	await send("Revised question", { replaceFromMessageID: "a1", regenerateExistingUser: true });
	assert.deepEqual(state.currentSession.data.messages.map((message) => message.content), ["Revised question", "Answer"]);
});

function sourceRef(id, text) {
	return { sourceID: id, label: id, resolutionKind: "pdf", parser: "test", textSnapshot: text };
}

test("many source-heavy turns stay under one global budget without mutating stored messages", () => {
	const { c } = runtime();
	const refs = [0, 1, 2].map((id) => sourceRef("paper-" + id, ("unique-" + id + " ").repeat(5000)));
	const session = { messages: Array.from({ length: 20 }, (_, index) => index % 2
		? { role: "assistant", content: "Answer" }
		: { role: "user", content: "Question " + index, sourceRefs: refs }) };
	const before = clone(session);
	let stats;
	const messages = c.buildChatMessages(session, { onBudget: (value) => { stats = value; } });
	assert(c.getRequestMessagesSize(messages) <= c.REQUEST_LIMIT_CHARS);
	assert(messages.at(-2).content.endsWith("Question 18"));
	assert(messages.at(-2).content.includes("unique-0"));
	assert.equal(messages.filter((message) => message.content.includes("unique-0")).length, 1);
	assert(stats.truncatedSources > 0);
	assert(stats.deduplicatedSources > 0);
	assert.deepEqual(session, before);
});

test("changed snapshots of the same source remain distinct", () => {
	const { c } = runtime();
	const messages = c.buildChatMessages({ messages: [
		{ role: "user", content: "Before", sourceRefs: [sourceRef("same", "Old snapshot")] },
		{ role: "assistant", content: "Answer" },
		{ role: "user", content: "After", sourceRefs: [sourceRef("same", "New snapshot")] }
	] });
	assert(messages[1].content.includes("Old snapshot"));
	assert(messages[3].content.includes("New snapshot"));
});

test("budgeting counts JSON escaping and preserves complete Unicode characters", () => {
	const { c } = runtime();
	c.REQUEST_LIMIT_CHARS = 500;
	const messages = c.buildChatMessages({ messages: [{ role: "user", content: "Keep my exact question",
		sourceRefs: [sourceRef("unicode", '\\"\n😀中文'.repeat(300))] }] });
	assert(JSON.stringify(messages).length <= 500);
	assert(messages.at(-1).content.endsWith("Keep my exact question"));
	assert(messages.at(-1).content.includes("[truncated]"));
	const excerpt = messages.at(-1).content.split("\n...[truncated]")[0];
	assert(!/[\uD800-\uDBFF]$/.test(excerpt));
});

test("oversized history is removed by complete turns while the newest question is preserved", () => {
	const { c } = runtime();
	c.REQUEST_LIMIT_CHARS = 300;
	const messages = c.buildChatMessages({ messages: [
		{ role: "user", content: "x".repeat(200) }, { role: "assistant", content: "y".repeat(200) },
		{ role: "user", content: "Newest question" }
	] });
	assert.deepEqual(Array.from(messages, (message) => message.role), ["system", "user"]);
	assert.equal(messages[1].content, "Newest question");
});

test("an oversized current question is rejected rather than silently truncated", () => {
	const { c } = runtime();
	c.REQUEST_LIMIT_CHARS = 200;
	assert.throws(() => c.buildChatMessages({ messages: [{ role: "user", content: "x".repeat(500) }] }), /上下文上限/);
});

test("tool results cannot cause a subsequent oversized outbound request", async () => {
	const { c, scope } = runtime();
	c.REQUEST_LIMIT_CHARS = 400;
	c.buildEnabledToolDefinitions = () => [{ type: "function", function: { name: "test", parameters: {} } }];
	c.runToolCall = async () => ({ ok: true, content: "x".repeat(600) });
	const outbound = [];
	scope.fetch = async (_url, options) => {
		outbound.push(JSON.parse(options.body));
		return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: "", tool_calls: [
			{ id: "call1", type: "function", function: { name: "test", arguments: "{}" } }
		] } }] }) };
	};
	await assert.rejects(c.requestMessagesCompletionWithTools({ llm, messages: [{ role: "user", content: "Question" }] }), /上下文上限/);
	assert.equal(outbound.length, 1);
	assert(outbound.every((payload) => JSON.stringify(payload.messages).length <= c.REQUEST_LIMIT_CHARS));
});

test("stopping during a tool prevents follow-up requests without AbortController", async () => {
	const { c } = runtime({ abortController: false });
	const state = { activeRequestID: "first", stopRequested: false };
	const tool = deferred(), started = deferred();
	let requests = 0;
	c.buildEnabledToolDefinitions = () => [{ type: "function", function: { name: "test" } }];
	c.requestChatCompletionJSON = async () => {
		requests++;
		return { choices: [{ message: { tool_calls: [{ id: "call", function: { name: "test", arguments: "{}" } }] } }] };
	};
	c.runToolCall = async () => { started.resolve(); return tool.promise; };
	const request = c.requestMessagesCompletionWithTools({ llm, messages: [{ role: "user", content: "Q" }], state });
	const rejected = assert.rejects(request, { name: "AbortError" });
	await started.promise;
	state.activeRequestID = "second";
	tool.resolve({ ok: true });
	await rejected;
	assert.equal(requests, 1);
});

function mockStream(scope, chunks) {
	let reads = 0, released = false, cancelled = false;
	const reader = { async read() { return reads < chunks.length ? { done: false, value: chunks[reads++] } : { done: true }; },
		releaseLock() { released = true; }, async cancel() { cancelled = true; } };
	scope.fetch = async () => ({ ok: true, headers: { get: () => "text/event-stream" }, body: { getReader: () => reader } });
	return { reader, reads: () => reads, released: () => released, cancelled: () => cancelled };
}

test("streaming handles split UTF-8, CRLF, and an unterminated final data line", async () => {
	const { c, scope } = runtime();
	const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"中文😀"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"尾段"}}]}');
	const stream = mockStream(scope, Array.from(bytes, (byte) => Uint8Array.of(byte)));
	const deltas = [], readers = [];
	const result = await c.requestChatCompletionStream({ endpoint: "mock", apiKey: "test", payload: { messages: [] },
		onDelta: (delta) => deltas.push(delta.text), onReader: (reader) => readers.push(reader) });
	assert.equal(result, "中文😀尾段");
	assert.deepEqual(deltas, ["中文😀", "尾段"]);
	assert.equal(stream.released(), true);
	assert.equal(readers.at(-1), null);
});

test("DONE ends a stream without waiting for the server to close the connection", async () => {
	const { c, scope } = runtime();
	const encoder = new TextEncoder();
	const stream = mockStream(scope, [encoder.encode('data: {"choices":[{"delta":{"content":"Done"}}]}\n\ndata: [DONE]\n\n'), encoder.encode("should not read")]);
	assert.equal(await c.requestChatCompletionStream({ endpoint: "mock", apiKey: "test", payload: { messages: [] } }), "Done");
	assert.equal(stream.reads(), 1);
	assert.equal(stream.cancelled(), true);
});

test("cancellation never falls back to a second request", async () => {
	const { c } = runtime();
	let fallbacks = 0;
	c.requestChatCompletionStream = async () => { throw new DOMException("Aborted", "AbortError"); };
	c.requestChatCompletionNonStream = async () => { fallbacks++; };
	await assert.rejects(c.requestMessagesCompletion({ llm, messages: [{ role: "user", content: "Q" }] }), { name: "AbortError" });
	assert.equal(fallbacks, 0);
});

test("unsupported streaming falls back once, but failure after a delta does not repeat the request", async () => {
	for (const partial of [false, true]) {
		const { c } = runtime();
		let fallbacks = 0;
		c.requestChatCompletionStream = async ({ onDelta }) => {
			if (partial) onDelta({ type: "content", text: "Partial" });
			throw new Error("stream unavailable");
		};
		c.requestChatCompletionNonStream = async () => { fallbacks++; return "Fallback"; };
		const request = c.requestMessagesCompletion({ llm, messages: [{ role: "user", content: "Q" }] });
		if (partial) await assert.rejects(request, /stream unavailable/);
		else assert.equal(await request, "Fallback");
		assert.equal(fallbacks, partial ? 0 : 1);
	}
});
