Object.assign(ZoteroCopilot, {
	buildReadingUI(doc) {
		const button = (label, extra = {}) => this.html(doc, "button", {
			type: "button", className: "zc-btn zc-btn-ghost", textContent: label, ...extra
		});
		const modeRow = this.html(doc, "nav", { className: "zc-mode-row", "aria-label": "切换会话视图" });
		const modeButtons = {
			independent: button("独立会话", { "aria-pressed": "true" }),
			reading: button("阅读笔记", { "aria-pressed": "false" }),
			manager: button("管理笔记", { "aria-pressed": "false" })
		};
		modeRow.append(...Object.values(modeButtons));

		const readingDocumentLabel = this.html(doc, "div", { className: "zc-reading-document", hidden: "hidden" });
		const readingManager = this.html(doc, "section", { className: "zc-reading-manager", "aria-label": "阅读笔记管理", hidden: "hidden" });
		const managerControls = this.html(doc, "div", { className: "zc-reading-controls" });
		const managerSearch = this.html(doc, "input", { type: "search", placeholder: "搜索文献标题", "aria-label": "搜索阅读笔记" });
		const managerFilter = this.html(doc, "select", { "aria-label": "筛选阅读笔记" });
		managerFilter.append(this.createSelectOption(doc, "全部条目", "all"), this.createSelectOption(doc, "原条目不可用", "missing"));
		managerControls.append(managerSearch, managerFilter);
		const managerList = this.html(doc, "ul", { className: "zc-reading-list" });
		const backupActions = this.html(doc, "div", { className: "zc-reading-actions" });
		const backupButton = button("备份 Copilot 数据");
		const restoreButton = button("恢复备份");
		backupActions.append(backupButton, restoreButton);
		readingManager.append(managerControls, managerList, backupActions);
		return { modeRow, modeButtons, readingDocumentLabel,
			readingManager, managerSearch, managerFilter, managerList, backupButton, restoreButton };
	},

	attachReadingListeners(state) {
		const bind = (element, event, action) => {
			const handler = () => Promise.resolve().then(action).catch(error => this.handleStateError(state, "Copilot 操作失败", error));
			element.addEventListener(event, handler);
			return () => element.removeEventListener(event, handler);
		};
		state.readingUnbind = [
			...Object.entries(state.modeButtons).map(([mode, button]) => bind(button, "click", () => this.setSessionMode(state, mode))),
			bind(state.managerSearch, "input", () => this.renderReadingManager(state)),
			bind(state.managerFilter, "change", () => this.renderReadingManager(state)),
			bind(state.backupButton, "click", () => this.exportSessionBackup(state)),
			bind(state.restoreButton, "click", () => this.restoreSessionBackup(state))
		];
		state.readingObserver = Zotero.Notifier.registerObserver({ notify: (_event, type) => {
			if (!state.isOpen || state.disposed) return;
			if (state.sessionMode === "reading") {
				this.followReadingSelection(state);
				if (type === "item" && !state.isSending && !state.preparingTurn) this.renderPendingSources(state);
			}
			if (type === "item" && state.sessionMode === "manager") this.renderReadingManager(state);
		} }, ["item", "tab"], "zotero-copilot-reading");
		this.updateReadingControls(state);
	},

	detachReadingListeners(state) {
		state.readingUnbind?.forEach(unbind => unbind());
		if (state.readingObserver) Zotero.Notifier.unregisterObserver(state.readingObserver);
		state.window.clearInterval(state.readingSelectionTimer);
	},

	watchReadingSelection(state) {
		if (state.readingSelectionTimer) state.window.clearInterval(state.readingSelectionTimer);
		state.readingSelectionTimer = null;
		if (state.isOpen && state.sessionMode === "reading") {
			// Zotero's library item tree has no cross-version notification for every selection change.
			state.readingSelectionTimer = state.window.setInterval(() => this.followReadingSelection(state), 350);
		}
	},

	getReadingDocument(window) {
		let item = this.getCurrentReaderPDFAttachment(window) || this.getSelectedItem(window);
		if (item?.parentID || item?.parentKey) {
			item = item.parentItem || Zotero.Items.getByLibraryAndKey?.(item.libraryID, item.parentKey);
		}
		if (!item?.key || item.deleted || (!item.isRegularItem?.() && !item.isPDFAttachment?.())) return null;
		const libraryID = item.libraryID;
		const isGroup = Zotero.Libraries.get?.(libraryID)?.libraryType === "group";
		const library = libraryID === Zotero.Libraries.userLibraryID ? "personal"
			: isGroup ? `group:${Zotero.Groups.getGroupIDFromLibraryID(libraryID)}` : `library:${libraryID}`;
		return { id: `${library}:${item.key}`, itemKey: item.key, title: this.getItemLabel(item) };
	},

	getReadingItem(document) {
		if (!document) return null;
		const [type, key] = document.id.split(":");
		const libraryID = type === "personal" ? Zotero.Libraries.userLibraryID
			: type === "group" ? Zotero.Groups.getLibraryIDFromGroupID(Number(key)) : Number(key);
		const item = libraryID && Zotero.Items.getByLibraryAndKey?.(libraryID, document.itemKey);
		return item && !item.deleted ? item : null;
	},

	followReadingSelection(state) {
		if (state.disposed || state.sessionMode !== "reading" || state.isSending || state.preparingTurn || this.changingSessionStorage) return;
		const selected = this.getReadingDocument(state.window);
		const selectedID = selected?.id || null;
		if (state.readingSelectionID === selectedID) return;
		state.readingSelectionID = selectedID;
		this.showReadingDocument(state, selected).catch(error => {
			this.handleStateError(state, "打开阅读笔记失败", error);
		});
	},

	async setSessionMode(state, mode) {
		if (state.disposed || state.isSending || state.preparingTurn || this.changingSessionStorage || state.sessionMode === mode) return;
		state.sessionMode = mode;
		state.sessionSelection = null;
		state.sessionReading = null;
		state.readingLoad = null;
		state.currentSession = null;
		state.readingDocument = null;
		state.visibleMessageCount = null;
		state.editTargetMessageID = null;
		state.editTargetRole = null;
		state.rawMarkdownMessageIDs.clear();
		state.pendingSourceRefs = [];
		state.input.value = "";
		this.renderPendingSources(state);
		this.renderCurrentSession(state);
		this.watchReadingSelection(state);
		if (mode === "manager") await this.refreshReadingManager(state);
		else if (mode === "reading") {
			const selected = this.getReadingDocument(state.window);
			state.readingSelectionID = selected?.id || null;
			await this.showReadingDocument(state, selected);
		}
		else await this.refreshSessions(state, { targetSessionID: state.independentSessionID });
	},

	async showReadingDocument(state, document) {
		const load = state.readingLoad = {};
		state.readingDocument = document;
		state.visibleMessageCount = null;
		state.currentSession = null;
		state.readingSourceDisabled = false;
		state.readingSource = null;
		state.pendingSourceRefs = [];
		state.editTargetMessageID = null;
		state.editTargetRole = null;
		state.rawMarkdownMessageIDs.clear();
		state.input.value = "";
		this.renderPendingSources(state);
		this.renderCurrentSession(state);
		try {
			if (!document) return;
			const session = await this.loadReadingSession(document);
			if (state.disposed || state.readingLoad !== load || state.sessionMode !== "reading") return;
			state.currentSession = session;
		}
		finally {
			if (!state.disposed && state.readingLoad === load) {
				state.readingLoad = null;
				this.renderCurrentSession(state);
			}
		}
	},

	updateReadingControls(state) {
		if (!state.modeButtons) return;
		const reading = state.sessionMode === "reading";
		const manager = state.sessionMode === "manager";
		const busy = !!(state.isSending || state.preparingTurn || this.changingSessionStorage);
		const waiting = !reading && !manager && !!(state.sessionLoad || state.sessionReading);
		for (const [mode, button] of Object.entries(state.modeButtons)) {
			button.setAttribute("aria-pressed", String(mode === state.sessionMode));
			button.disabled = busy;
		}
		state.messagesWrap.hidden = manager;
		state.composer.hidden = manager;
		state.composerResizeBar.hidden = manager;
		state.readingManager.hidden = !manager;
		const statusParent = manager ? state.root : state.composerSubmit;
		if (state.status.parentNode !== statusParent) {
			statusParent.insertBefore(state.status, manager ? null : state.sendButton);
		}
		state.sessionSelect.hidden = reading || manager;
		state.sessionRow.hidden = manager;
		state.newChatButton.hidden = state.sessionActions.hidden = reading || manager;
		state.readingDocumentLabel.hidden = !reading;
		const item = reading ? this.getReadingItem(state.readingDocument) : null;
		const title = item ? this.getItemLabel(item) : state.readingDocument?.title;
		state.readingDocumentLabel.textContent = title ? `${title}${item ? "" : " · 原条目不可用"}` : "选择文献或打开 PDF";
		state.readingDocumentLabel.setAttribute("title", state.readingDocumentLabel.textContent);
		state.input.disabled = !!(busy || waiting || (reading && (state.readingLoad || !state.readingDocument)));
		state.sendButton.disabled = !!(busy || state.input.disabled);
		state.backupButton.disabled = !!this.changingSessionStorage;
		state.restoreButton.disabled = !!this.changingSessionStorage;
		state.newChatButton.disabled = busy || waiting;
		state.sessionSettingsButton.disabled = busy || waiting || reading || manager || !state.currentSession || state.currentSession.revision === null;
		if (state.sessionSettingsButton.disabled) this.setSessionActionsOpen(state, false);
		state.emptyState.textContent = reading ? (state.readingLoad ? "正在加载阅读笔记…"
			: title ? "开始提问，记录这篇文献的阅读笔记。" : "选择一篇文献以打开阅读笔记。")
			: "拖拽条目到输入框，添加上下文后开始提问。";
	},

	renderReadingSourceChip(state) {
		if (state.sessionMode !== "reading" || state.editTargetMessageID || !this.getReadingItem(state.readingDocument)) return false;
		const disabled = state.readingSourceDisabled;
		const button = this.html(state.doc, "button", { type: "button", className: "zc-btn zc-btn-ghost zc-reading-source",
			textContent: disabled ? "添加当前文献" : "当前文献 ×", title: disabled ? "将当前文献加入提问" : "移除当前文献来源" });
		button.addEventListener("click", () => {
			state.readingSourceDisabled = !disabled;
			this.renderPendingSources(state);
		});
		state.composerSourceChips.appendChild(button);
		return true;
	},

	async withReadingSource(state, sources, mineruConfirmation) {
		const item = this.getReadingItem(state.readingDocument);
		if (!item || state.readingSourceDisabled) return sources;
		const mode = this.getConversationRuntimeConfig(state).regularItemContextMode;
		if (sources.some(entry => entry.pendingResolution === mode && entry.libraryID === item.libraryID && entry.itemKey === item.key)) return sources;
		let source = state.readingSource?.mode === mode ? state.readingSource.source : null;
		if (!source) {
			const result = await this.resolveContextSource(item, state.window, mineruConfirmation);
			if (!result.ok) throw new Error(`${result.reason}。可移除当前文献来源后重新发送`);
			source = result.sourceRef;
			if (mineruConfirmation?.approved !== false) state.readingSource = { mode, source };
		}
		return sources.some(entry => entry.sourceID === source.sourceID) ? sources : [source, ...sources];
	},

	async refreshReadingManager(state) {
		const load = state.managerLoad = {};
		const notes = await (await this.getSessionStore()).list(true);
		if (state.disposed || state.sessionMode !== "manager" || state.managerLoad !== load) return;
		state.readingNotes = notes;
		this.renderReadingManager(state);
	},

	renderReadingManager(state) {
		const query = state.managerSearch.value.trim().toLocaleLowerCase();
		const missingOnly = state.managerFilter.value === "missing";
		const rows = [];
		for (const note of state.readingNotes || []) {
			const document = note.data.document;
			const item = this.getReadingItem(document);
			const title = item ? this.getItemLabel(item) : document.title || document.itemKey;
			if ((missingOnly && item) || !title.toLocaleLowerCase().includes(query)) continue;
			const row = this.html(state.doc, "li", { className: "zc-reading-note" });
			row.appendChild(this.html(state.doc, "div", { className: "zc-reading-title", textContent: title }));
			const date = new Date(note.data.updatedAt).toLocaleString();
			row.appendChild(this.html(state.doc, "div", { className: "zc-reading-meta", textContent: item ? date : `原条目不可用 · ${date}` }));
			const actions = this.html(state.doc, "div", { className: "zc-reading-actions" });
			const addAction = (label, action, danger = false) => {
				const button = this.html(state.doc, "button", { type: "button", className: `zc-btn zc-btn-ghost${danger ? " zc-btn-danger" : ""}`, textContent: label });
				button.addEventListener("click", () => Promise.resolve().then(action).catch(error => this.handleStateError(state, `${label}失败`, error)));
				actions.appendChild(button);
			};
			addAction("打开", async () => {
				if (this.changingSessionStorage) return;
				state.sessionMode = "reading";
				state.readingSelectionID = this.getReadingDocument(state.window)?.id || null;
				this.watchReadingSelection(state);
				await this.showReadingDocument(state, document);
			});
			if (item) addAction("定位条目", () => this.jumpToSourceRef({ libraryID: item.libraryID, itemKey: item.key }, state.window));
			addAction("删除笔记", async () => {
				if (this.changingSessionStorage || !state.window.confirm(`确定删除“${title}”的阅读笔记吗？`)) return;
				try {
					await this.deleteStoredSession(note);
				}
				finally {
					await this.refreshReadingManager(state);
				}
			}, true);
			row.appendChild(actions);
			rows.push(row);
		}
		if (!rows.length) rows.push(this.html(state.doc, "li", { className: "zc-reading-meta", textContent: "没有符合条件的阅读笔记。" }));
		state.managerList.replaceChildren(...rows);
	},

	async pickSessionBackup(window, saving) {
		const { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
		const picker = new FilePicker();
		picker.init(window, saving ? "备份 Copilot 数据" : "选择 Copilot 备份", saving ? picker.modeSave : picker.modeOpen);
		picker.appendFilter("Copilot 备份", "*.json");
		if (saving) {
			picker.defaultExtension = "json";
			picker.defaultString = `zotero-copilot-backup-${new Date().toISOString().slice(0, 10)}.json`;
		}
		const result = await picker.show();
		return result === picker.returnOK || result === picker.returnReplace ? picker.file : null;
	},

	async exportSessionBackup(state) {
		const path = await this.pickSessionBackup(state.window, true);
		if (!path || state.disposed) return;
		const backup = await (await this.getSessionStore()).backup();
		await IOUtils.writeUTF8(path, JSON.stringify(backup), { tmpPath: `${path}.tmp-${this.makeID("backup")}` });
		this.setStatus(state, `已备份 ${backup.sessions.length} 个会话`);
	},

	async restoreSessionBackup(state) {
		const path = await this.pickSessionBackup(state.window, false);
		if (!path || state.disposed || this.changingSessionStorage) return;
		const backup = ZoteroCopilotSessionStore.parseBackup(await IOUtils.readUTF8(path));
		if (!state.window.confirm(`将从备份恢复 ${backup.sessions.length} 个会话，并替换当前 Copilot 数据。恢复前会自动备份现有记录。继续吗？`)) return;
		const recovery = PathUtils.join(PathUtils.parent(this.getSessionStorePath()), `zotero-copilot-before-restore-${this.makeID("backup")}.json`);
		await this.changeSessionStorage(async () => {
			const store = await this.getSessionStore();
			await store.restore(backup, snapshot => IOUtils.writeUTF8(recovery, JSON.stringify(snapshot), { tmpPath: `${recovery}.tmp` }));
		});
		this.setStatus(state, `已恢复 ${backup.sessions.length} 个会话。恢复前备份保存在 ${recovery}`);
	}
});
