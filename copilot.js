ZoteroCopilot = {
	id: null,
	version: null,
	rootURI: null,
	initialized: false,
	windows: new WeakMap(),
	sessionSaveQueues: new Map(),

	PREF_BRANCH: "extensions.zotero-copilot.",
	STORE_ITEM_TITLE: "Zotero Copilot Sessions",
	CHAT_TAG: "#Zotero-Copilot-Chat",
	CONVERSATION_FILE_NAME: "conversation.json",
	SESSION_STORAGE_DIRECTORY: "zotero-copilot",
	SESSION_DATABASE_NAME: "zotero-copilot.sqlite",
	DEFAULT_SESSION_TITLE: "新会话",
	DEFAULT_SYSTEM_PROMPT_NAME: "默认学术助手",
	DEFAULT_SYSTEM_PROMPT_CONTENT: "You are Zotero Copilot, an academic research assistant embedded in Zotero. Use the provided source context snapshots when relevant. If context is insufficient, say so explicitly. Respond in the user's language unless asked otherwise.",
	PREF_PANE_ID: "zotero-copilot-prefpane",
	SOURCE_LIMIT_CHARS: 40000,
	CONTEXT_LIMIT_CHARS: 120000,
	REQUEST_LIMIT_CHARS: 120000,
	TOOL_CONTENT_LIMIT_CHARS: 50000,
	MAX_HISTORY_MESSAGES: 20,
	DEFAULT_CHAT_HISTORY_MESSAGE_COUNT: 20,
	MIN_CHAT_HISTORY_MESSAGE_COUNT: 2,
	MAX_CHAT_HISTORY_MESSAGE_COUNT: 100,
	MAX_TOOL_CALL_ROUNDS: 6,
	DEFAULT_REGULAR_ITEM_CONTEXT_MODE: "fulltext",
	DEFAULT_LLM_TEMPERATURE: 0.7,
	MIN_LLM_TEMPERATURE: 0,
	MAX_LLM_TEMPERATURE: 2,
	STREAM_RENDER_INTERVAL_MS: 80,
	STREAM_RENDER_DEGRADE_THRESHOLD: 16000,
	STREAM_AUTO_SCROLL_THRESHOLD_PX: 48,
	HTML_NS: "http://www.w3.org/1999/xhtml",
	MATHML_NS: "http://www.w3.org/1998/Math/MathML",
	SVG_NS: "http://www.w3.org/2000/svg",

	init({ id, version, rootURI }) {
		if (this.initialized) return;
		this.id = id;
		this.version = version;
		this.rootURI = rootURI;
		this.initialized = true;
	},

	log(msg) {
		Zotero.debug("Zotero Copilot: " + msg);
	},

	async main() {
		this.log(`Loaded v${this.version}`);
	},

	async shutdown() {
		const requests = (Zotero.getMainWindows?.() || []).map(window => this.windows.get(window));
		this.removeFromAllWindows();
		await Promise.allSettled(requests.map(state => state?.currentStreaming?.finalizingPromise));
		await this.sessionStorageOperation?.catch(error => Zotero.logError(error));
		await Promise.allSettled(this.sessionSaveQueues.values());
		if (this.sessionStorePromise) {
			await this.sessionStorePromise.then(store => store.close()).catch(error => Zotero.logError(error));
		}
	},

	addToAllWindows() {
		let windows = Zotero.getMainWindows?.() || [];
		for (let window of windows) {
			if (!window?.ZoteroPane) continue;
			this.addToWindow(window);
		}
	},

	removeFromAllWindows() {
		let windows = Zotero.getMainWindows?.() || [];
		for (let window of windows) {
			if (!window?.ZoteroPane) continue;
			this.removeFromWindow(window);
		}
	},

	addToWindow(window) {
		if (!window?.document || this.windows.has(window)) return;
		let mount = this.findSidebarMount(window);
		let toolbar = this.findToolbar(window);
		if (!mount || !toolbar) {
			this.log("Could not find sidebar mount point or toolbar");
			return;
		}
		let doc = window.document;
		this.ensureDocumentStyle(doc);
		let ui = this.buildStandaloneSidebarUI(doc);
		mount.appendChild(ui.splitter);
		mount.appendChild(ui.panel);
		let toolbarSeparator = this.buildToolbarSeparator(doc, toolbar);
		this.insertToolbarButton(toolbar, ui.toolbarButton, toolbarSeparator);

		let state = {
			window,
			doc,
			mount,
			currentItem: this.getSelectedItem(window),
			rawMarkdownMessageIDs: new Set(),
			isOpen: false,
			isSessionMenuOpen: false,
			isProfileMenuOpen: false,
			pendingSourceRefs: [],
			editTargetMessageID: null,
			editTargetRole: null,
			resizePointerId: null,
			resizeStartY: 0,
			resizeStartHeight: 0,
			...ui,
			currentSession: null,
			sessionMode: "independent",
			sessions: [],
			isSending: false,
			requestAbortController: null,
			stopRequested: false,
			currentStreamReader: null,
			activeRequestID: null,
			currentStreaming: null,
			contextMenuActions: [],
			isConfigMenuOpen: false,
			isToolMenuOpen: false,
			sessionRuntimeOptions: new Map(),
			pendingToolMenuConfig: null,
			ignoreToolMenuAutoCloseUntil: 0,
			toolbarSeparator
		};
		this.windows.set(window, state);
		this.attachViewListeners(state);
		this.attachReadingListeners(state);
		this.renderPendingSources(state);
		this.setSidebarOpen(state, this.getBoolPref("sidebarOpen", false));
		window.ZoteroCopilot = this;
	},

	removeFromWindow(window) {
		let state = this.windows.get(window);
		if (!state) return;
		state.disposed = true;
		if (state.isSending) this.handleStopGeneration(state);
		try {
			this.detachReadingListeners(state);
			this.detachViewListeners(state);
			state.toolbarSeparator?.remove();
			state.toolbarButton?.remove();
			state.panel?.remove();
			state.splitter?.remove();
			state.doc.getElementById("zotero-copilot-style")?.remove();
			if (window.ZoteroCopilot === this) {
				delete window.ZoteroCopilot;
			}
		}
		catch (e) {
			Zotero.logError(e);
		}
		this.windows.delete(window);
	},

	findSidebarMount(window) {
		let doc = window.document;
		return doc.getElementById("zotero-context-pane")?.parentNode
			|| doc.getElementById("zotero-item-pane")?.parentNode
			|| doc.getElementById("zotero-item-pane-content")?.parentNode
			|| null;
	},

	findToolbar(window) {
		let doc = window.document;
		return doc.getElementById("zotero-tb-sync")?.parentNode
			|| doc.getElementById("zotero-tb-add")?.parentNode
			|| doc.getElementById("zotero-tb-lookup")?.parentNode
			|| doc.getElementById("zotero-items-toolbar")
			|| null;
	},

	ensureDocumentStyle(doc) {
		this.ensureKatexRuntime(doc);
		this.ensureKatexAssets(doc);
		let style = doc.getElementById("zotero-copilot-style") || doc.createElementNS(this.HTML_NS, "style");
		style.id = "zotero-copilot-style";
		style.textContent = this.getViewCSS();
		if (!style.isConnected) doc.documentElement.appendChild(style);
	},

	ensureKatexAssets(doc) {
		if (!doc.getElementById("zotero-copilot-katex-style")) {
			let link = doc.createElementNS(this.HTML_NS, "link");
			link.id = "zotero-copilot-katex-style";
			link.setAttribute("rel", "stylesheet");
			link.setAttribute("href", this.rootURI + "vendor/katex/katex.min.css");
			doc.documentElement.appendChild(link);
		}
	},

	buildStandaloneSidebarUI(doc) {
		let splitter = doc.createXULElement?.("splitter") || doc.createElement("splitter");
		splitter.id = "zotero-copilot-splitter";
		splitter.setAttribute("class", "zotero-copilot-splitter");
		splitter.setAttribute("collapse", "after");
		splitter.setAttribute("resizebefore", "closest");
		splitter.setAttribute("resizeafter", "closest");

		let panel = doc.createXULElement?.("vbox") || doc.createElement("div");
		panel.id = "zotero-copilot-panel";
		panel.setAttribute("class", "zotero-copilot-panel");
		panel.setAttribute("width", "420");
		panel.setAttribute("persist", "width");
		panel.setAttribute("flex", "0");
		if (panel.style) {
			panel.style.width = "420px";
			panel.style.flex = "0 0 auto";
		}

		let ui = this.buildViewUI(doc);
		panel.appendChild(ui.root);

		let toolbarButton = this.buildToolbarButton(doc);

		return {
			splitter,
			panel,
			toolbarButton,
			...ui
		};
	},

	buildToolbarButton(doc, { reader = false } = {}) {
		let toolbarButton = doc.createXULElement?.("toolbarbutton") || this.html(doc, "button", {
			type: "button"
		});
		if (reader) {
			toolbarButton.removeAttribute?.("id");
			toolbarButton.dataset.zoteroCopilotReaderButton = "true";
		}
		else {
			toolbarButton.id = "zotero-copilot-toolbar-button";
		}
		toolbarButton.setAttribute("class", `toolbarbutton-1 zotero-copilot-toolbar-button${reader ? " zotero-copilot-reader-toolbar-button" : ""}`);
		toolbarButton.setAttribute("label", "");
		toolbarButton.setAttribute("type", "button");
		toolbarButton.setAttribute("tooltiptext", "打开或关闭 Copilot 侧栏");
		toolbarButton.setAttribute("orient", "horizontal");
		toolbarButton.setAttribute("image", this.rootURI + "icon16.svg");
		toolbarButton.setAttribute("text", "");
		toolbarButton.setAttribute("title", "打开或关闭 Copilot 侧栏");
		if (!doc.createXULElement) {
			let icon = this.html(doc, "img", {
				className: "zc-toolbar-icon",
				src: this.rootURI + "icon16.svg",
				alt: "Copilot"
			});
			toolbarButton.appendChild(icon);
		}
		return toolbarButton;
	},

	buildToolbarSeparator(doc, toolbar = null) {
		let candidates = [];
		if (toolbar?.querySelectorAll) {
			candidates = Array.from(toolbar.querySelectorAll("toolbarseparator, .toolbarseparator, .toolbarbutton-separator, [class*='separator']"));
		}
		let template = candidates.find((node) => {
			let label = `${String(node.localName || "")} ${String(node.className || "")} ${String(node.id || "")}`.toLowerCase();
			return /separator/.test(label);
		}) || null;
		if (template?.cloneNode) {
			let clone = template.cloneNode(true);
			clone.removeAttribute?.("id");
			return clone;
		}
		let separator = doc.createXULElement?.("toolbarseparator") || this.html(doc, "span", {
			className: "zotero-copilot-toolbar-separator",
			"aria-hidden": "true"
		});
		separator.setAttribute?.("class", `${separator.getAttribute?.("class") || ""} zotero-copilot-toolbar-separator`.trim());
		if (!doc.createXULElement) {
			separator.textContent = "";
		}
		return separator;
	},

	insertToolbarButton(toolbar, button, separator = null) {
		if (!toolbar || !button) return;
		let syncButton = toolbar.querySelector?.("#zotero-tb-sync");
		if (syncButton?.parentNode === toolbar) {
			let insertBefore = syncButton.nextSibling;
			if (separator) {
				if (insertBefore) {
					toolbar.insertBefore(separator, insertBefore);
				}
				else {
					toolbar.appendChild(separator);
				}
			}
			if (insertBefore) {
				toolbar.insertBefore(button, insertBefore);
			}
			else {
				toolbar.appendChild(button);
			}
			return;
		}
		let divider = Array.from(toolbar.children || []).find((child) => {
			let name = String(child.localName || "").toLowerCase();
			if (["spacer", "spring", "toolbarspacer", "toolbarspacer"].includes(name)) return true;
			let flex = child.getAttribute?.("flex");
			return flex && flex !== "0";
		});
		if (divider) {
			if (separator) {
				toolbar.insertBefore(separator, divider);
			}
			toolbar.insertBefore(button, divider);
			return;
		}
		if (separator) {
			toolbar.appendChild(separator);
		}
		toolbar.appendChild(button);
	},

	buildViewUI(doc) {
		let root = this.html(doc, "div", { className: "zc-pane-root" });
		const readingUI = this.buildReadingUI(doc);

		let header = this.html(doc, "div", { className: "zc-pane-header" });
		let sessionRow = this.html(doc, "div", { className: "zc-pane-session-row" });
		let profileSettingsButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-icon-button zc-profile-settings-button",
			type: "button",
			title: "打开 Copilot 设置",
			"aria-label": "打开 Copilot 设置"
		});
		let sessionSelect = this.html(doc, "select", {
			className: "zc-session-select",
			title: "选择会话",
			"aria-label": "选择会话"
		});
		sessionRow.appendChild(sessionSelect);
		sessionRow.appendChild(readingUI.readingDocumentLabel);
		const sessionActions = this.html(doc, "div", { className: "zc-session-actions" });
		const sessionSettingsButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-icon-button zc-session-settings-button", type: "button",
			title: "会话设置", "aria-label": "会话设置", "aria-expanded": "false", "aria-controls": "zc-session-actions-menu"
		});
		sessionSettingsButton.appendChild(this.createButtonGlyph(doc, "more"));
		const sessionActionsMenu = this.html(doc, "div", {
			id: "zc-session-actions-menu", className: "zc-session-actions-menu", role: "group", "aria-label": "会话操作", hidden: "hidden"
		});
		let renameButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost",
			type: "button",
			textContent: "重命名"
		});
		let newChatButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-icon-button zc-new-chat-button",
			type: "button", title: "新建会话", "aria-label": "新建会话"
		});
		newChatButton.appendChild(this.createButtonGlyph(doc, "plus"));
		let deleteButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-btn-danger",
			type: "button",
			textContent: "删除会话"
		});
		let copyConversationButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost",
			type: "button",
			textContent: "复制会话"
		});
		sessionActionsMenu.append(renameButton, copyConversationButton, deleteButton);
		sessionActions.append(sessionSettingsButton, sessionActionsMenu);
		sessionRow.append(newChatButton, sessionActions);
		const modeBar = this.html(doc, "div", { className: "zc-mode-bar" });
		modeBar.append(profileSettingsButton, readingUI.modeRow);
		header.append(modeBar, sessionRow);
		root.appendChild(header);

		root.appendChild(readingUI.readingManager);

		let messagesWrap = this.html(doc, "div", { className: "zc-messages-wrap" });
		let emptyState = this.html(doc, "div", {
			className: "zc-empty-state",
			textContent: "拖拽条目到输入框，添加上下文后开始提问。"
		});
		let messages = this.html(doc, "div", { className: "zc-messages" });
		messagesWrap.appendChild(emptyState);
		messagesWrap.appendChild(messages);
		root.appendChild(messagesWrap);

		let composerResizeBar = this.html(doc, "div", {
			className: "zc-composer-resizebar",
			title: "拖动调整输入框高度"
		});
		root.appendChild(composerResizeBar);

		let composer = this.html(doc, "div", { className: "zc-composer" });
		let composerSources = this.buildSourceList(doc, "zc-composer-sources");
		composerSources.hidden = true;
		let composerSourceChips = composerSources.firstElementChild;
		let composerProfileRow = this.html(doc, "div", { className: "zc-composer-profile-row" });
		let inputWrap = this.html(doc, "div", { className: "zc-input-wrap" });
		let input = this.html(doc, "textarea", {
			className: "zc-input",
			placeholder: "输入问题，或把条目拖到这里。Enter 发送，Shift+Enter 换行。",
			rows: "5"
		});
		inputWrap.appendChild(input);
		let composerFooter = this.html(doc, "div", { className: "zc-composer-footer" });
		let configButtonWrap = this.html(doc, "div", { className: "zc-config-button-wrap" });
		let configButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-context-button zc-config-button",
			type: "button",
			title: "聊天参数设置",
			"aria-label": "聊天参数设置",
			"aria-expanded": "false"
		});
		let configButtonGlyph = this.html(doc, "span", {
			className: "zc-config-button-glyph",
			textContent: "⚙"
		});
		configButton.appendChild(configButtonGlyph);
		let configMenu = this.html(doc, "div", {
			className: "zc-config-menu",
			hidden: "hidden"
		});
		let configMenuTitle = this.html(doc, "div", {
			className: "zc-config-menu-title",
			textContent: "聊天参数"
		});
		let configMenuList = this.html(doc, "div", { className: "zc-config-menu-list" });
		let configHistoryRow = this.html(doc, "label", {
			className: "zc-config-menu-row",
			for: "zc-config-history-count"
		});
		let configHistoryLabel = this.html(doc, "span", {
			className: "zc-config-label",
			textContent: "纳入对话数"
		});
		let configHistoryInput = this.html(doc, "input", {
			id: "zc-config-history-count",
			className: "zc-config-input",
			type: "number",
			min: String(this.MIN_CHAT_HISTORY_MESSAGE_COUNT),
			max: String(this.MAX_CHAT_HISTORY_MESSAGE_COUNT),
			step: "1"
		});
		let configTemperatureRow = this.html(doc, "label", {
			className: "zc-config-menu-row",
			for: "zc-config-temperature"
		});
		let configTemperatureLabel = this.html(doc, "span", {
			className: "zc-config-label",
			textContent: "温度"
		});
		let configTemperatureInput = this.html(doc, "input", {
			id: "zc-config-temperature",
			className: "zc-config-input",
			type: "number",
			min: String(this.MIN_LLM_TEMPERATURE),
			max: String(this.MAX_LLM_TEMPERATURE),
			step: "0.1"
		});
		let configMenuHelper = this.html(doc, "div", {
			className: "zc-config-menu-helper",
			textContent: "修改后立即作用于后续请求。"
		});
		let configMenuActions = this.html(doc, "div", { className: "zc-config-menu-actions" });
		let configCancelButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost",
			type: "button",
			textContent: "Cancel"
		});
		let configSaveButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-primary",
			type: "button",
			textContent: "Save"
		});
		configHistoryRow.appendChild(configHistoryLabel);
		configHistoryRow.appendChild(configHistoryInput);
		configTemperatureRow.appendChild(configTemperatureLabel);
		configTemperatureRow.appendChild(configTemperatureInput);
		configMenuList.appendChild(configHistoryRow);
		configMenuList.appendChild(configTemperatureRow);
		configMenuActions.appendChild(configCancelButton);
		configMenuActions.appendChild(configSaveButton);
		configMenu.appendChild(configMenuTitle);
		configMenu.appendChild(configMenuList);
		configMenu.appendChild(configMenuHelper);
		configMenu.appendChild(configMenuActions);
		configButtonWrap.appendChild(configButton);
		configButtonWrap.appendChild(configMenu);
		let toolButtonWrap = this.html(doc, "div", { className: "zc-tool-button-wrap" });
		let toolButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-context-button zc-tool-button",
			type: "button",
			title: "AI 工具",
			"aria-label": "AI 工具",
			"aria-expanded": "false"
		});
		let toolButtonGlyph = this.html(doc, "span", {
			className: "zc-tool-button-glyph",
			textContent: "AI"
		});
		toolButton.appendChild(toolButtonGlyph);
		let toolMenu = this.html(doc, "div", {
			className: "zc-tool-menu",
			hidden: "hidden"
		});
		let toolMenuTitle = this.html(doc, "div", {
			className: "zc-config-menu-title",
			textContent: "AI 工具"
		});
		let toolMenuList = this.html(doc, "div", { className: "zc-tool-menu-list" });
		let toolMenuHelper = this.html(doc, "div", {
			className: "zc-config-menu-helper",
			textContent: "当前仅对本会话生效；重新打开后默认关闭。"
		});
		let toolMenuActions = this.html(doc, "div", { className: "zc-config-menu-actions" });
		let toolCancelButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost",
			type: "button",
			textContent: "Cancel"
		});
		let toolSaveButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-primary",
			type: "button",
			textContent: "Save"
		});
		toolMenu.appendChild(toolMenuTitle);
		toolMenu.appendChild(toolMenuList);
		toolMenu.appendChild(toolMenuHelper);
		toolMenuActions.appendChild(toolCancelButton);
		toolMenuActions.appendChild(toolSaveButton);
		toolMenu.appendChild(toolMenuActions);
		toolButtonWrap.appendChild(toolButton);
		toolButtonWrap.appendChild(toolMenu);
		let contextButtonWrap = this.html(doc, "div", { className: "zc-context-button-wrap" });
		let contextButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-context-button",
			type: "button",
			title: "添加 PDF 上下文",
			"aria-label": "添加 PDF 上下文"
		});
		let contextButtonGlyph = this.createButtonGlyph(doc, "plus");
		contextButtonGlyph.setAttribute("class", "zc-context-button-glyph");
		contextButton.appendChild(contextButtonGlyph);
		let contextMenu = this.html(doc, "div", {
			className: "zc-context-menu",
			hidden: "hidden"
		});
		let contextMenuList = this.html(doc, "div", { className: "zc-context-menu-list" });
		contextMenu.appendChild(contextMenuList);
		contextButtonWrap.appendChild(contextButton);
		contextButtonWrap.appendChild(contextMenu);
		let profileControls = this.html(doc, "div", { className: "zc-profile-controls" });
		let profileSelect = this.html(doc, "select", {
			className: "zc-profile-select",
			title: "选择模型"
		});
		profileControls.appendChild(profileSelect);
		let promptControls = this.html(doc, "div", { className: "zc-prompt-controls" });
		let promptSelect = this.html(doc, "select", {
			className: "zc-profile-select zc-prompt-select",
			title: "选择系统提示词"
		});
		promptControls.appendChild(promptSelect);
		composerProfileRow.appendChild(profileControls);
		composerProfileRow.appendChild(promptControls);
		let cancelEditButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-cancel-edit",
			type: "button",
			textContent: "Cancel"
		});
		let regenerateButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-regenerate-edit",
			type: "button",
			textContent: "Regenerate"
		});
		let stopButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-ghost zc-stop-generate",
			type: "button",
			textContent: "Stop"
		});
		let composerSubmit = this.html(doc, "div", { className: "zc-composer-submit" });
		let composerSecondaryActions = this.html(doc, "div", { className: "zc-composer-secondary-actions", hidden: "hidden" });
		let sendButton = this.html(doc, "button", {
			className: "zc-btn zc-btn-primary",
			type: "button",
			textContent: "Send"
		});
		let sendLabel = this.html(doc, "span", {
			className: "zc-send-label",
			textContent: "Send"
		});
		sendButton.textContent = "";
		sendButton.appendChild(sendLabel);
		composerSecondaryActions.appendChild(cancelEditButton);
		composerSecondaryActions.appendChild(regenerateButton);
		composerSecondaryActions.appendChild(stopButton);
		composerFooter.appendChild(configButtonWrap);
		composerFooter.appendChild(toolButtonWrap);
		composerFooter.appendChild(contextButtonWrap);
		composerSubmit.appendChild(composerSecondaryActions);
		const status = this.html(doc, "div", { className: "zc-status", role: "status" });
		composerSubmit.appendChild(status);
		composerSubmit.appendChild(sendButton);
		composerFooter.appendChild(composerSubmit);
		composer.appendChild(composerSources);
		composer.appendChild(composerProfileRow);
		composer.appendChild(inputWrap);
		composer.appendChild(composerFooter);
		root.appendChild(composer);

		return {
			...readingUI,
			root,
			sessionRow,
			sessionActions,
			sessionSettingsButton,
			sessionActionsMenu,
			messagesWrap,
			sessionSelect,
			renameButton,
			newChatButton,
			copyConversationButton,
			deleteButton,
			status,
			emptyState,
			messages,
			composerResizeBar,
			composerSources,
			composerSourceChips,
			configButtonWrap,
			configButton,
			configButtonGlyph,
			configMenu,
			toolButtonWrap,
			toolButton,
			toolButtonGlyph,
			toolMenu,
			toolMenuList,
			toolCancelButton,
			toolSaveButton,
			configHistoryInput,
			configTemperatureInput,
			configCancelButton,
			configSaveButton,
			contextButtonWrap,
			inputWrap,
			input,
			contextButton,
			contextButtonGlyph,
			contextMenu,
			contextMenuList,
			profileSelect,
			promptSelect,
			profileSettingsButton,
			cancelEditButton,
			regenerateButton,
			stopButton,
			composerSubmit,
			composerSecondaryActions,
			composer,
			sendButton,
			sendLabel,
			composerProfileRow
		};
	},

	attachViewListeners(state) {
		state.onToolbarButtonClick = () => {
			this.refreshCurrentItemFromSelection(state);
			this.setSidebarOpen(state, !state.isOpen);
		};
		this.bindToolbarToggleButton(state, state.toolbarButton);

		state.onNewChatClick = () => this.handleNewChat(state).catch((e) => this.handleStateError(state, "新建会话失败", e));
		state.newChatButton.addEventListener("click", state.onNewChatClick);
		const runSessionAction = (action, message) => () => {
			this.setSessionActionsOpen(state, false);
			state.sessionSettingsButton.focus();
			action.call(this, state).catch(error => this.handleStateError(state, message, error));
		};
		state.onRenameClick = runSessionAction(this.handleRenameCurrentSession, "重命名会话失败");
		state.renameButton.addEventListener("click", state.onRenameClick);
		state.onCopyConversationClick = runSessionAction(this.handleCloneCurrentSession, "复制会话失败");
		state.copyConversationButton.addEventListener("click", state.onCopyConversationClick);
		state.onDeleteClick = runSessionAction(this.handleDeleteCurrentSession, "删除会话失败");
		state.deleteButton.addEventListener("click", state.onDeleteClick);
		state.onSessionSettingsClick = () => this.setSessionActionsOpen(state, state.sessionActionsMenu.hidden);
		state.sessionSettingsButton.addEventListener("click", state.onSessionSettingsClick);
		state.onSessionActionsKeyDown = event => {
			if (event.key !== "Escape" || state.sessionActionsMenu.hidden) return;
			event.preventDefault();
			event.stopPropagation();
			this.setSessionActionsOpen(state, false);
			state.sessionSettingsButton.focus();
		};
		state.sessionActions.addEventListener("keydown", state.onSessionActionsKeyDown);
		state.onSessionActionsFocusOut = event => {
			if (!state.sessionActions.contains(event.relatedTarget)) this.setSessionActionsOpen(state, false);
		};
		state.sessionActions.addEventListener("focusout", state.onSessionActionsFocusOut);

		state.onSessionSelectChange = (event) => {
			let control = event.currentTarget || event.target || state.sessionSelect;
			let sessionID = String(control?.value || "").trim();
			if (!sessionID) return;
			if (sessionID === state.currentSession?.data?.sessionID) return;
			this.switchToSession(state, sessionID).catch((e) => this.handleStateError(state, "切换会话失败", e));
		};
		state.sessionSelect.addEventListener("change", state.onSessionSelectChange);
		state.onProfileSelectChange = (event) => {
			let control = event.currentTarget || event.target || state.profileSelect;
			let profileID = String(control?.value || "").trim();
			if (!profileID) return;
			this.selectProfile(state, profileID);
		};
		state.profileSelect.addEventListener("change", state.onProfileSelectChange);
		state.onPromptSelectChange = (event) => {
			let control = event.currentTarget || event.target || state.promptSelect;
			let promptID = String(control?.value || "").trim();
			this.selectSystemPrompt(state, promptID);
		};
		state.promptSelect.addEventListener("change", state.onPromptSelectChange);
		state.onProfileSettingsClick = () => this.openSettingsPane(state);
		state.profileSettingsButton.addEventListener("click", state.onProfileSettingsClick);

		state.onSendClick = () => this.handleSend(state).catch((e) => this.handleStateError(state, "发送失败", e));
		state.sendButton.addEventListener("click", state.onSendClick);
		state.onRegenerateClick = () => this.handleRegenerate(state).catch((e) => this.handleStateError(state, "重新生成失败", e));
		state.regenerateButton.addEventListener("click", state.onRegenerateClick);
		state.onCancelEditClick = () => this.cancelEdit(state);
		state.cancelEditButton.addEventListener("click", state.onCancelEditClick);
		state.onStopClick = () => this.handleStopGeneration(state);
		state.stopButton.addEventListener("click", state.onStopClick);

		state.onInputKeydown = (event) => {
			if (event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				this.handleSend(state).catch((e) => this.handleStateError(state, "发送失败", e));
			}
		};
		state.input.addEventListener("keydown", state.onInputKeydown);
		state.onContextButtonClick = (event) => {
			this.handleContextButtonClick(state, event).catch((e) => this.handleStateError(state, "打开上下文菜单失败", e));
		};
		state.contextButton.addEventListener("click", state.onContextButtonClick);
		state.onConfigButtonClick = (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.toggleConfigMenu(state);
		};
		state.configButton.addEventListener("click", state.onConfigButtonClick);
		state.onToolButtonClick = (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.toggleToolMenu(state);
		};
		state.toolButton.addEventListener("click", state.onToolButtonClick);
		state.onConfigMenuPointerDown = (event) => {
			event.stopPropagation();
		};
		state.configMenu.addEventListener("pointerdown", state.onConfigMenuPointerDown);
		state.onConfigMenuClick = (event) => {
			event.stopPropagation();
		};
		state.configMenu.addEventListener("click", state.onConfigMenuClick);
		state.onToolMenuPointerDown = (event) => {
			event.stopPropagation();
		};
		state.toolMenu.addEventListener("pointerdown", state.onToolMenuPointerDown);
		state.onToolMenuClick = (event) => {
			event.stopPropagation();
		};
		state.toolMenu.addEventListener("click", state.onToolMenuClick);
		state.onToolMenuActionClick = (event) => {
			let target = event.target?.closest?.(".zc-tool-toggle-row");
			if (!target) return;
			event.preventDefault();
			event.stopPropagation();
			let draft = this.getPendingToolMenuConfig(state);
			let toolID = String(target.dataset.toolId || "").trim();
			let modeID = String(target.dataset.modeId || "").trim();
			if (toolID) {
				draft.enabledTools[toolID] = !draft.enabledTools[toolID];
				this.renderToolMenu(state);
				return;
			}
			if (modeID) {
				draft.regularItemContextMode = draft.regularItemContextMode === "summary" ? "fulltext" : "summary";
				this.renderToolMenu(state);
			}
		};
		state.toolMenuList.addEventListener("click", state.onToolMenuActionClick);
		state.onToolSaveClick = () => this.saveToolMenuConfig(state);
		state.toolSaveButton.addEventListener("click", state.onToolSaveClick);
		state.onToolCancelClick = () => this.hideToolMenu(state);
		state.toolCancelButton.addEventListener("click", state.onToolCancelClick);
		state.onConfigSaveClick = () => this.saveSidebarConfig(state);
		state.configSaveButton.addEventListener("click", state.onConfigSaveClick);
		state.onConfigCancelClick = () => this.hideConfigMenu(state);
		state.configCancelButton.addEventListener("click", state.onConfigCancelClick);
		state.onContextMenuClick = (event) => {
			let target = event.target?.closest?.(".zc-context-menu-item");
			if (!target) return;
			let actionID = String(target.dataset.actionId || "").trim();
			if (!actionID) return;
			this.activateContextMenuAction(state, actionID).catch((e) => this.handleStateError(state, "添加上下文失败", e));
		};
		state.contextMenuList.addEventListener("click", state.onContextMenuClick);
		state.onContextMenuPointerDown = (event) => {
			let target = event.target?.closest?.(".zc-context-menu-item");
			if (!target) return;
			event.preventDefault();
			event.stopPropagation();
			let actionID = String(target.dataset.actionId || "").trim();
			if (!actionID) return;
			this.activateContextMenuAction(state, actionID).catch((e) => this.handleStateError(state, "添加上下文失败", e));
		};
		state.contextMenuList.addEventListener("pointerdown", state.onContextMenuPointerDown);
		state.onResizePointerDown = (event) => {
			event.preventDefault();
			state.resizePointerId = event.pointerId;
			state.resizeStartY = event.clientY;
			state.resizeStartHeight = state.input.offsetHeight;
			state.composerResizeBar.setPointerCapture?.(event.pointerId);
		};
		state.onResizePointerMove = (event) => {
			if (state.resizePointerId !== event.pointerId) return;
			let nextHeight = state.resizeStartHeight + (state.resizeStartY - event.clientY);
			this.setComposerInputHeight(state, nextHeight);
		};
		state.onResizePointerUp = (event) => {
			if (state.resizePointerId !== event.pointerId) return;
			state.resizePointerId = null;
			state.composerResizeBar.releasePointerCapture?.(event.pointerId);
		};
		state.composerResizeBar.addEventListener("pointerdown", state.onResizePointerDown);
		state.composerResizeBar.addEventListener("pointermove", state.onResizePointerMove);
		state.composerResizeBar.addEventListener("pointerup", state.onResizePointerUp);
		state.composerResizeBar.addEventListener("pointercancel", state.onResizePointerUp);
		state.onMessagesClick = (event) => {
			let target = event.target?.closest?.(".zc-message-action");
			if (target) {
				let action = target.dataset.action;
				let messageID = target.dataset.messageId;
				if (!action || !messageID) return;
				this.handleMessageAction(state, action, messageID).catch((e) => this.handleStateError(state, "消息操作失败", e));
				return;
			}
			let sourceChip = event.target?.closest?.(".zc-source-jump");
			if (!sourceChip) return;
			this.jumpToSourceRef({
				libraryID: parseInt(sourceChip.dataset.libraryId || "", 10),
				itemKey: sourceChip.dataset.itemKey || "",
				parentItemKey: sourceChip.dataset.parentItemKey || ""
			}, state.window);
		};
		state.messages.addEventListener("click", state.onMessagesClick);
		state.onMessagesCopy = (event) => this.handleMessagesCopy(state, event);
		state.messages.addEventListener("copy", state.onMessagesCopy);
		state.onDocumentCopy = (event) => this.handleMessagesCopy(state, event);
		state.doc.addEventListener("copy", state.onDocumentCopy, true);
		state.onComposerSourcesClick = (event) => {
			let remove = event.target?.closest?.(".zc-chip-remove");
			if (remove) return;
			let sourceChip = event.target?.closest?.(".zc-source-jump");
			if (!sourceChip) return;
			this.jumpToSourceRef({
				libraryID: parseInt(sourceChip.dataset.libraryId || "", 10),
				itemKey: sourceChip.dataset.itemKey || "",
				parentItemKey: sourceChip.dataset.parentItemKey || ""
			}, state.window);
		};
		state.composerSources.addEventListener("click", state.onComposerSourcesClick);
		let sidebarWidth, messagesWidth;
		state.sourceListResizeObserver = new state.window.ResizeObserver(() => {
			if (sidebarWidth !== state.root.clientWidth) {
				sidebarWidth = state.root.clientWidth;
				this.layoutSourceList(state.composerSources);
			}
			if (messagesWidth !== state.messages.clientWidth) {
				messagesWidth = state.messages.clientWidth;
				for (let list of state.messages.querySelectorAll(".zc-source-list")) this.layoutSourceList(list);
			}
		});
		state.sourceListResizeObserver.observe(state.root);
		state.sourceListResizeObserver.observe(state.messages);

		state.onDragEnter = (event) => {
			if (!this.canAcceptDrop(state.window, event, { allowSelectionFallback: true })) return;
			event.preventDefault();
			state.input.classList.add("is-dragging");
		};
		state.onDragOver = (event) => {
			if (!this.canAcceptDrop(state.window, event, { allowSelectionFallback: true })) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "copy";
			state.input.classList.add("is-dragging");
		};
		state.onDragLeave = () => state.input.classList.remove("is-dragging");
		state.onDrop = (event) => {
			if (!this.canAcceptDrop(state.window, event, { allowSelectionFallback: true })) return;
			event.preventDefault();
			state.input.classList.remove("is-dragging");
			this.setSidebarOpen(state, true);
			this.handleDrop(state, event).catch((e) => this.handleStateError(state, "添加上下文失败", e));
		};
		for (let [name, fn] of [["dragenter", state.onDragEnter], ["dragover", state.onDragOver], ["dragleave", state.onDragLeave], ["drop", state.onDrop]]) {
			state.input.addEventListener(name, fn);
		}

		state.onWindowFocus = () => {
			this.refreshCurrentItemFromSelection(state);
			this.renderProfileMenu(state);
			this.renderPromptMenu(state);
			this.renderSessionMenu(state);
			this.updateContextButtonVisibility(state);
		};
		state.window.addEventListener("focus", state.onWindowFocus, true);
		state.onDocumentClick = (event) => {
			if (!state.sessionActions.contains(event.target)) this.setSessionActionsOpen(state, false);
			if (!this.isEventInside(event, ".zc-context-button-wrap")) {
				this.hideContextMenu(state);
			}
			if (state.isConfigMenuOpen && !state.configButtonWrap?.contains?.(event.target)) {
				this.hideConfigMenu(state);
			}
			if (
				state.isToolMenuOpen
				&& !state.toolButtonWrap?.contains?.(event.target)
				&& Date.now() > (state.ignoreToolMenuAutoCloseUntil || 0)
			) {
				this.hideToolMenu(state);
			}
			if (state.isProfileMenuOpen && !this.isEventInside(event, ".zc-profile-menu") && !this.isEventInside(event, ".zc-profile-button")) {
				this.hideProfileMenu(state);
			}
		};
		state.doc.addEventListener("click", state.onDocumentClick);
		state.onWindowBlur = () => {
			this.hideContextMenu(state);
			this.hideProfileMenu(state);
		};
		state.window.addEventListener("blur", state.onWindowBlur, true);
		this.renderToolMenu(state);
		this.updateContextButtonVisibility(state);
		this.setComposerInputHeight(state, state.input.offsetHeight || 96);
	},

	detachViewListeners(state) {
		this.unbindToolbarToggleButton(state, state.toolbarButton);
		state.newChatButton?.removeEventListener("click", state.onNewChatClick);
		state.sessionSettingsButton?.removeEventListener("click", state.onSessionSettingsClick);
		state.sessionActions?.removeEventListener("keydown", state.onSessionActionsKeyDown);
		state.sessionActions?.removeEventListener("focusout", state.onSessionActionsFocusOut);
		state.renameButton?.removeEventListener("click", state.onRenameClick);
		state.copyConversationButton?.removeEventListener("click", state.onCopyConversationClick);
		state.deleteButton?.removeEventListener("click", state.onDeleteClick);
		state.sessionSelect?.removeEventListener("change", state.onSessionSelectChange);
		state.profileSelect?.removeEventListener("change", state.onProfileSelectChange);
		state.promptSelect?.removeEventListener("change", state.onPromptSelectChange);
		state.profileSettingsButton?.removeEventListener("click", state.onProfileSettingsClick);
		state.sendButton?.removeEventListener("click", state.onSendClick);
		state.regenerateButton?.removeEventListener("click", state.onRegenerateClick);
		state.cancelEditButton?.removeEventListener("click", state.onCancelEditClick);
		state.stopButton?.removeEventListener("click", state.onStopClick);
		state.input?.removeEventListener("keydown", state.onInputKeydown);
		state.contextButton?.removeEventListener("click", state.onContextButtonClick);
		state.configButton?.removeEventListener("click", state.onConfigButtonClick);
		state.toolButton?.removeEventListener("click", state.onToolButtonClick);
		state.configMenu?.removeEventListener("pointerdown", state.onConfigMenuPointerDown);
		state.configMenu?.removeEventListener("click", state.onConfigMenuClick);
		state.toolMenu?.removeEventListener("pointerdown", state.onToolMenuPointerDown);
		state.toolMenu?.removeEventListener("click", state.onToolMenuClick);
		state.toolMenuList?.removeEventListener("click", state.onToolMenuActionClick);
		state.toolSaveButton?.removeEventListener("click", state.onToolSaveClick);
		state.toolCancelButton?.removeEventListener("click", state.onToolCancelClick);
		state.configSaveButton?.removeEventListener("click", state.onConfigSaveClick);
		state.configCancelButton?.removeEventListener("click", state.onConfigCancelClick);
		state.contextMenuList?.removeEventListener("click", state.onContextMenuClick);
		state.contextMenuList?.removeEventListener("pointerdown", state.onContextMenuPointerDown);
		state.composerResizeBar?.removeEventListener("pointerdown", state.onResizePointerDown);
		state.composerResizeBar?.removeEventListener("pointermove", state.onResizePointerMove);
		state.composerResizeBar?.removeEventListener("pointerup", state.onResizePointerUp);
		state.composerResizeBar?.removeEventListener("pointercancel", state.onResizePointerUp);
		state.messages?.removeEventListener("click", state.onMessagesClick);
		state.messages?.removeEventListener("copy", state.onMessagesCopy);
		state.doc?.removeEventListener("copy", state.onDocumentCopy, true);
		state.composerSources?.removeEventListener("click", state.onComposerSourcesClick);
		state.sourceListResizeObserver?.disconnect();
		state.window?.removeEventListener("focus", state.onWindowFocus, true);
		state.doc?.removeEventListener("click", state.onDocumentClick);
		state.window?.removeEventListener("blur", state.onWindowBlur, true);
		for (let [name, fn] of [["dragenter", state.onDragEnter], ["dragover", state.onDragOver], ["dragleave", state.onDragLeave], ["drop", state.onDrop]]) {
			state.input?.removeEventListener(name, fn);
		}
	},

	getMaximumComposerInputHeight(state) {
		let minInputHeight = 96;
		let minMessagesHeight = 180;
		let inputHeight = state?.input?.offsetHeight || minInputHeight;
		let messagesHeight = state?.messagesWrap?.clientHeight || 0;
		let expandable = Math.max(0, messagesHeight - minMessagesHeight);
		let rootHeight = state?.root?.clientHeight || 0;
		let viewportCap = rootHeight ? Math.max(minInputHeight, Math.floor(rootHeight * 0.45)) : 320;
		return Math.max(minInputHeight, Math.min(inputHeight + expandable, viewportCap));
	},

	setComposerInputHeight(state, nextHeight) {
		if (!state?.input) return;
		let minInputHeight = 96;
		let maxInputHeight = this.getMaximumComposerInputHeight(state);
		let resolved = Math.max(minInputHeight, Math.min(maxInputHeight, Math.round(nextHeight || minInputHeight)));
		state.input.style.height = `${resolved}px`;
		state.input.style.overflowY = "auto";
	},

	getSelectedItem(window) {
		try {
			return window?.ZoteroPane?.getSelectedItems?.()?.[0] || null;
		}
		catch (_e) {
			return null;
		}
	},

	refreshCurrentItemFromSelection(state) {
		state.currentItem = this.getSelectedItem(state.window) || this.getCurrentReaderContextItem(state.window);
	},

	setSidebarOpen(state, isOpen) {
		state.isOpen = !!isOpen;
		if (!state.isOpen) this.setSessionActionsOpen(state, false);
		this.setBoolPref("sidebarOpen", state.isOpen);
		state.panel.hidden = !state.isOpen;
		state.splitter.hidden = !state.isOpen;
		state.panel.collapsed = !state.isOpen;
		state.splitter.collapsed = !state.isOpen;
		if (state.panel.style) {
			state.panel.style.display = state.isOpen ? "" : "none";
		}
		if (state.splitter.style) {
			state.splitter.style.display = state.isOpen ? "" : "none";
		}
		this.updateToolbarButtons(state);
		this.watchReadingSelection(state);
		if (state.isOpen) {
			this.refreshCurrentItemFromSelection(state);
			this.renderProfileMenu(state);
			this.renderSessionMenu(state);
			this.updateContextButtonVisibility(state);
			this.setComposerInputHeight(state, state.input?.offsetHeight || 96);
			if (state.sessionMode === "reading") this.followReadingSelection(state);
			if (state.sessionMode === "manager") {
				this.refreshReadingManager(state).catch(error => this.handleStateError(state, "加载阅读笔记失败", error));
			}
			if (!state.sessionsReady && state.sessionMode === "independent") {
				this.refreshSessions(state).catch(error => this.handleStateError(state, "初始化会话失败", error));
			}
		}
	},

	bindToolbarToggleButton(state, button) {
		if (!button) return;
		button.oncommand = state.onToolbarButtonClick;
		button.addEventListener("command", state.onToolbarButtonClick);
		button.addEventListener("click", state.onToolbarButtonClick);
		button.addEventListener("mouseup", state.onToolbarButtonClick);
	},

	unbindToolbarToggleButton(state, button) {
		if (!button) return;
		button.removeEventListener("command", state.onToolbarButtonClick);
		button.removeEventListener("click", state.onToolbarButtonClick);
		button.removeEventListener("mouseup", state.onToolbarButtonClick);
		button.oncommand = null;
	},

	updateToolbarButtons(state) {
		for (let button of [state.toolbarButton]) {
			if (!button) continue;
			button.classList.toggle("is-checked", state.isOpen);
			button.setAttribute("aria-pressed", state.isOpen ? "true" : "false");
		}
	},

	getCurrentReaderContextItem(window) {
		let attachment = this.getCurrentReaderPDFAttachment(window);
		if (attachment) return attachment;
		return null;
	},

	getCurrentReaderPDFAttachment(window) {
		let item = null;
		try {
			let tabs = window?.Zotero_Tabs || null;
			let selectedTabID = tabs?.selectedID || tabs?._selectedID || tabs?.selectedTabID || tabs?.selectedTab?.id || null;
			let readerAPI = Zotero.Reader || window?.Zotero?.Reader || null;
			let reader = selectedTabID && readerAPI?.getByTabID ? readerAPI.getByTabID(selectedTabID) : null;
			let tab = null;
			if (!reader && tabs) {
				tab = tabs.getTab?.(selectedTabID) || tabs._getTab?.(selectedTabID) || tabs.selectedTab || null;
				reader = tab?.reader || tab?.data?.reader || null;
			}
			let itemID = reader?.itemID || reader?.item?.id || reader?._item?.id || reader?.data?.itemID || tab?.itemID || tab?.data?.itemID || null;
			if (itemID) {
				item = Zotero.Items.get(itemID);
			}
		}
		catch (_e) {}
		if (item?.isPDFAttachment?.()) return item;
		if (item?.isRegularItem?.()) return this.findFirstPDFAttachment(item);
		return null;
	},

	async handleContextButtonClick(state, event) {
		event.preventDefault();
		if (!state.contextMenu.hidden) {
			this.hideContextMenu(state);
			return;
		}
		let actions = await this.getContextMenuActions(state);
		if (!actions.length) {
			this.hideContextMenu(state);
			this.setStatus(state, "当前不在 PDF 阅读页面，无法添加 PDF 上下文", true);
			return;
		}
		this.renderContextMenu(state, actions);
	},

	updateContextButtonVisibility(state) {
		let isVisible = !!this.getCurrentReaderPDFAttachment(state.window);
		if (state.contextButtonWrap) {
			state.contextButtonWrap.hidden = !isVisible;
		}
		if (!isVisible) {
			this.hideContextMenu(state);
		}
	},

	async getContextMenuActions(state) {
		let actions = [];
		let pdfAttachment = this.getCurrentReaderPDFAttachment(state.window);
		if (!pdfAttachment?.isPDFAttachment?.()) {
			return actions;
		}
		let parentItem = pdfAttachment.parentItemID ? Zotero.Items.get(pdfAttachment.parentItemID) : null;
		if (pdfAttachment?.isPDFAttachment?.()) {
			actions.push({
				id: "current-pdf",
				label: "将当前 PDF 添加到上下文",
				items: [pdfAttachment]
			});
		}
		let mineruAttachment = this.findMineruMarkdownAttachment(parentItem, pdfAttachment);
		if (mineruAttachment) {
			actions.push({
				id: "mineru-markdown",
				label: "将 MinerU 解析结果添加到上下文",
				items: [mineruAttachment]
			});
		}
		return actions;
	},

	renderContextMenu(state, actions) {
		this.hideConfigMenu(state);
		this.hideToolMenu(state);
		state.contextMenuActions = actions;
		state.contextMenuList.textContent = "";
		for (let action of actions) {
			let button = this.html(state.doc, "button", {
				className: "zc-context-menu-item",
				type: "button"
			});
			button.dataset.actionId = action.id;
			button.textContent = action.label;
			state.contextMenuList.appendChild(button);
		}
		state.contextMenu.hidden = false;
	},

	hideContextMenu(state) {
		if (!state?.contextMenu) return;
		state.contextMenu.hidden = true;
		state.contextMenuActions = [];
	},

	showConfigMenu(state) {
		if (!state?.configMenu) return;
		this.hideContextMenu(state);
		this.hideToolMenu(state);
		state.configHistoryInput.value = String(this.getChatHistoryMessageCount());
		state.configTemperatureInput.value = this.getLLMTemperature().toFixed(1);
		state.configMenu.hidden = false;
		state.isConfigMenuOpen = true;
		state.configButton?.classList?.add("is-active");
		state.configButton?.setAttribute?.("aria-expanded", "true");
	},

	hideConfigMenu(state) {
		if (!state?.configMenu) return;
		state.configMenu.hidden = true;
		state.isConfigMenuOpen = false;
		state.configButton?.classList?.remove("is-active");
		state.configButton?.setAttribute?.("aria-expanded", "false");
	},

	toggleConfigMenu(state) {
		if (state?.isConfigMenuOpen) {
			this.hideConfigMenu(state);
			return;
		}
		this.showConfigMenu(state);
	},

	renderToolMenu(state) {
		if (!state?.toolMenuList) return;
		let draft = this.getPendingToolMenuConfig(state);
		state.toolMenuList.textContent = "";
		let modeRow = this.html(state.doc, "button", {
			className: `zc-tool-menu-row zc-tool-toggle-row${draft.regularItemContextMode === "summary" ? " is-selected" : ""}`,
			type: "button"
		});
		modeRow.dataset.modeId = "summary";
		let modeHeader = this.html(state.doc, "span", { className: "zc-tool-menu-text" });
		let modeTitle = this.html(state.doc, "span", {
			className: "zc-tool-menu-name",
			textContent: "父文献条目"
		});
		let modeDesc = this.html(state.doc, "span", {
			className: "zc-tool-menu-desc",
			textContent: draft.regularItemContextMode === "summary"
				? "当前为 AI 总结。关闭后改为 MinerU 全文。"
				: "当前为 MinerU 全文。打开后改为 AI 总结。"
		});
		modeHeader.appendChild(modeTitle);
		modeHeader.appendChild(modeDesc);
		modeRow.appendChild(modeHeader);
		modeRow.appendChild(this.buildToolToggleSwitch(state.doc, draft.regularItemContextMode === "summary"));
		state.toolMenuList.appendChild(modeRow);
		for (let tool of this.getToolMenuEntries(state.window, state)) {
			let row = this.html(state.doc, "button", {
				className: `zc-tool-menu-row zc-tool-toggle-row${tool.available ? "" : " is-disabled"}${draft.enabledTools[tool.id] ? " is-selected" : ""}`,
				type: "button"
			});
			row.dataset.toolId = tool.id;
			row.disabled = !tool.available;
			let textWrap = this.html(state.doc, "span", { className: "zc-tool-menu-text" });
			let title = this.html(state.doc, "span", {
				className: "zc-tool-menu-name",
				textContent: tool.label
			});
			let desc = this.html(state.doc, "span", {
				className: "zc-tool-menu-desc",
				textContent: tool.available ? tool.description : (tool.unavailableReason || "当前不可用")
			});
			let switchEl = this.buildToolToggleSwitch(state.doc, !!draft.enabledTools[tool.id]);
			textWrap.appendChild(title);
			textWrap.appendChild(desc);
			row.appendChild(textWrap);
			row.appendChild(switchEl);
			state.toolMenuList.appendChild(row);
		}
	},

	buildToolToggleSwitch(doc, enabled) {
		let wrap = this.html(doc, "span", {
			className: `zc-tool-switch${enabled ? " is-on" : ""}`,
			"aria-hidden": "true"
		});
		wrap.appendChild(this.html(doc, "span", { className: "zc-tool-switch-thumb" }));
		return wrap;
	},

	showToolMenu(state) {
		if (!state?.toolMenu) return;
		this.hideConfigMenu(state);
		this.hideContextMenu(state);
		state.pendingToolMenuConfig = this.cloneConversationRuntimeConfig(this.getConversationRuntimeConfig(state));
		this.renderToolMenu(state);
		state.toolMenu.hidden = false;
		state.isToolMenuOpen = true;
		state.toolButton?.classList?.add("is-active");
		state.toolButton?.setAttribute?.("aria-expanded", "true");
	},

	hideToolMenu(state) {
		if (!state?.toolMenu) return;
		state.toolMenu.hidden = true;
		state.isToolMenuOpen = false;
		state.pendingToolMenuConfig = null;
		state.toolButton?.classList?.remove("is-active");
		state.toolButton?.setAttribute?.("aria-expanded", "false");
	},

	toggleToolMenu(state) {
		if (state?.isToolMenuOpen) {
			this.hideToolMenu(state);
			return;
		}
		this.showToolMenu(state);
	},

	saveSidebarConfig(state) {
		let nextHistoryCount = this.clampChatHistoryMessageCount(state?.configHistoryInput?.value);
		let nextTemperature = this.clampLLMTemperature(state?.configTemperatureInput?.value);
		this.setChatHistoryMessageCount(nextHistoryCount);
		this.setLLMTemperature(nextTemperature);
		if (state?.configHistoryInput) state.configHistoryInput.value = String(nextHistoryCount);
		if (state?.configTemperatureInput) state.configTemperatureInput.value = nextTemperature.toFixed(1);
		this.hideConfigMenu(state);
		this.setStatus(state, `已更新聊天参数：纳入 ${nextHistoryCount} 条对话，温度 ${nextTemperature.toFixed(1)}`);
	},

	saveToolMenuConfig(state) {
		let sessionConfig = this.getConversationRuntimeConfig(state);
		let draft = this.getPendingToolMenuConfig(state);
		sessionConfig.enabledTools = { ...draft.enabledTools };
		sessionConfig.regularItemContextMode = this.normalizeRegularItemContextMode(draft.regularItemContextMode);
		this.hideToolMenu(state);
		let enabledTools = this.getEnabledToolDefinitions(state.window, state).map((entry) => entry.label);
		let modeLabel = sessionConfig.regularItemContextMode === "summary" ? "AI 总结" : "MinerU 全文";
		this.setStatus(state, enabledTools.length ? `已应用工具设置：${enabledTools.join("、")}；父文献条目=${modeLabel}` : `已应用工具设置：全部关闭；父文献条目=${modeLabel}`);
	},

	async activateContextMenuAction(state, actionID) {
		let action = (state.contextMenuActions || []).find((entry) => entry.id === actionID);
		this.hideContextMenu(state);
		if (!action) return;
		if (Array.isArray(action.items) && action.items.length) {
			let beforeCount = (state.pendingSourceRefs || []).length;
			await this.addPendingItemsToComposer(state, action.items);
			let afterCount = (state.pendingSourceRefs || []).length;
			if (afterCount <= beforeCount) {
				this.setStatus(state, "当前 PDF 上下文未成功添加，请检查 PDF 文本是否可提取", true);
			}
			this.inputFocus(state);
			return;
		}
		if (!action.run) return;
		let result = await action.run();
		if (!result?.ok || !result.sourceRef) {
			this.setStatus(state, result?.reason || "无法添加当前上下文", true);
			return;
		}
		this.addPendingSourceRef(state, result.sourceRef);
		this.setStatus(state, `已添加上下文：${result.sourceRef.label}`);
		this.inputFocus(state);
	},

	addPendingSourceRef(state, sourceRef) {
		if (!sourceRef) return;
		if ((state.pendingSourceRefs || []).some((entry) => entry.sourceID === sourceRef.sourceID)) return;
		state.pendingSourceRefs.push(sourceRef);
		this.renderPendingSources(state);
	},

	handleStateError(state, prefix, error) {
		Zotero.logError(error);
		this.setStatus(state, `${prefix}：${error.message || error}`, true);
	},

	setStatus(state, message, isError = false) {
		state.status.textContent = message || "";
		state.status.title = state.status.textContent;
		state.status.classList.toggle("is-error", !!isError);
	},

	updateSendButton(state) {
		let isEditing = !!state.editTargetMessageID;
		let isEditingUser = isEditing && state.editTargetRole === "user";
		state.sendLabel.textContent = isEditing ? "Save" : "Send";
		state.sendButton.setAttribute("title", isEditing ? "保存当前消息修改" : "发送");
		state.sessionSelect.disabled = !!(state.isSending || state.preparingTurn);
		this.updateReadingControls?.(state);
		state.cancelEditButton.style.display = isEditing ? "" : "none";
		state.regenerateButton.style.display = isEditingUser ? "" : "none";
		state.regenerateButton.disabled = !isEditingUser;
		state.stopButton.style.display = state.isSending ? "" : "none";
		state.stopButton.disabled = !state.isSending;
		state.composerSecondaryActions.hidden = !isEditing && !state.isSending;
	},

	inputFocus(state) {
		state.input.focus();
		let end = state.input.value.length;
		state.input.setSelectionRange?.(end, end);
	},

	cancelEdit(state) {
		state.editTargetMessageID = null;
		state.editTargetRole = null;
		state.pendingSourceRefs = [];
		state.input.value = "";
		this.renderPendingSources(state);
		this.renderMessages(state, state.currentSession?.data?.messages || []);
		this.updateSendButton(state);
		this.setStatus(state, "已取消编辑");
	},

	handleStopGeneration(state) {
		if (!state.isSending) return;
		state.stopRequested = true;
		state.stopButton.disabled = true;
		this.setStatus(state, "正在停止生成...");
		try {
			state.requestAbortController?.abort?.();
		}
		catch (_e) {}
		try {
			Promise.resolve(state.currentStreamReader?.cancel?.()).catch((e) => this.log(`Stream cancellation failed: ${e}`));
		}
		catch (_e) {}
		this.finalizeStoppedRequest(state).catch((e) => this.handleStateError(state, "停止生成失败", e));
	},

	async finalizeStoppedRequest(state) {
		let active = state.currentStreaming;
		if (!active) return;
		if (active.finalizingPromise) return active.finalizingPromise;
		if (active.finalized) return;
		active.finalized = true;
		active.stopped = true;
		active.finalizingPromise = (async () => {
			try {
				active.streaming?.stopWaiting?.();
				this.cancelStreamingRender(state, active.streaming?.contentRender);
				this.cancelStreamingRender(state, active.streaming?.reasoningRender);
				active.streaming?.node?.remove();
				let message = active.streaming?.message;
				let change = null;
				if (message && (message.reasoning || message.content)
					&& !active.session.data.messages.some((entry) => entry.messageID === message.messageID)) {
					message.stopped = true;
					message.stoppedAt = new Date().toISOString();
					active.session.data.messages.push(message);
					change = { from: active.session.data.messages.length - 1 };
				}
				active.session.data.updatedAt = new Date().toISOString();
				await this.saveSession(active.session, change);
				this.rememberIndependentSession(state, active.session);
				if (state.activeRequestID === active.requestID) {
					this.renderCurrentSession(state);
					this.setStatus(state, "已停止生成");
				}
			}
			finally {
				this.finishUserTurn(state, active);
			}
		})();
		return active.finalizingPromise;
	},

	finishUserTurn(state, active) {
		active.streaming?.stopWaiting?.();
		this.cancelStreamingRender(state, active.streaming?.contentRender);
		this.cancelStreamingRender(state, active.streaming?.reasoningRender);
		active.finalized = true;
		if (state.activeRequestID !== active.requestID) return;
		state.isSending = false;
		state.requestAbortController = null;
		state.currentStreamReader = null;
		state.currentStreaming = null;
		state.stopRequested = false;
		state.activeRequestID = null;
		state.sendButton.disabled = false;
		state.input.disabled = false;
		this.updateSendButton(state);
		this.followReadingSelection?.(state);
	},

	jumpToSourceRef(sourceRef, window) {
		let libraryID = Number.isFinite(sourceRef.libraryID) ? sourceRef.libraryID : null;
		let itemKey = sourceRef.itemKey || sourceRef.parentItemKey;
		if (!libraryID || !itemKey) return;
		let item = Zotero.Items.getByLibraryAndKey?.(libraryID, itemKey);
		if (!item && sourceRef.parentItemKey) {
			item = Zotero.Items.getByLibraryAndKey?.(libraryID, sourceRef.parentItemKey);
		}
		if (!item) return;
		try {
			window.ZoteroPane?.selectItem?.(item.id);
		}
		catch (_e) {}
	},

	html(doc, tag, options = {}) {
		let el = doc.createElementNS(this.HTML_NS, tag);
		for (let [key, value] of Object.entries(options)) {
			if (value === undefined || value === null) continue;
			if (key === "className") el.className = value;
			else if (key === "textContent") el.textContent = value;
			else el.setAttribute(key, value);
		}
		return el;
	},

	createButtonGlyph(doc, glyph) {
		const paths = {
			plus: "M9.25 4.25a.75.75 0 0 1 1.5 0v5h5a.75.75 0 0 1 0 1.5h-5v5a.75.75 0 0 1-1.5 0v-5h-5a.75.75 0 0 1 0-1.5h5v-5Z",
			more: "M5 8.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0 -3 M10 8.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0 -3 M15 8.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0 -3"
		};
		let svg = doc.createElementNS(this.SVG_NS, "svg");
		svg.setAttribute("viewBox", "0 0 20 20");
		svg.setAttribute("width", "14");
		svg.setAttribute("height", "14");
		svg.setAttribute("focusable", "false");
		svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
		svg.setAttribute("aria-hidden", "true");
		let path = doc.createElementNS(this.SVG_NS, "path");
		path.setAttribute("fill", "currentColor");
		path.setAttribute("d", paths[glyph]);
		svg.appendChild(path);
		return svg;
	},

	createSelectOption(doc, label, value) {
		let option = this.html(doc, "option", { value: String(value || "") });
		option.textContent = label;
		return option;
	},

	xul(doc, tag, options = {}) {
		let el = doc.createXULElement?.(tag) || doc.createElement(tag);
		for (let [key, value] of Object.entries(options)) {
			if (value === undefined || value === null) continue;
			if (key === "textContent") el.textContent = value;
			else el.setAttribute(key, value);
		}
		return el;
	},

	findEventMatch(event, selector) {
		if (!event || !selector) return null;
		let target = event.target;
		if (target?.nodeType !== 1) {
			target = target?.parentElement || null;
		}
		if (target?.closest) {
			let match = target.closest(selector);
			if (match) return match;
		}
		let path = typeof event.composedPath === "function" ? event.composedPath() : [];
		for (let node of path) {
			if (node?.nodeType !== 1) continue;
			if (node.matches?.(selector)) return node;
		}
		return null;
	},

	isEventInside(event, selector) {
		return !!this.findEventMatch(event, selector);
	},

	getMenuOptionSessionID(target) {
		return String(target?.dataset?.sessionId || "").trim();
	},

	handleSessionOptionActivation(state, eventOrTarget, explicitSessionID = "") {
		let option = explicitSessionID ? null : this.findEventMatch(eventOrTarget, ".zc-session-option");
		let sessionID = String(explicitSessionID || this.getMenuOptionSessionID(option)).trim();
		if (!sessionID) return;
		eventOrTarget?.preventDefault?.();
		eventOrTarget?.stopPropagation?.();
		this.switchToSession(state, sessionID).catch((e) => this.handleStateError(state, "切换会话失败", e));
	},

	setMarkdownContent(el, markdownText) {
		if (!el) return;
		let source = this.sanitizeDOMString(markdownText);
		el.dataset.markdownSource = source;
		if (!source) {
			el.classList.remove("zc-markdown-fallback");
			this.replaceNodeChildren(el, []);
			return;
		}
		try {
			el.classList.remove("zc-markdown-fallback");
			try {
				this.setRenderedHTML(el, this.renderMarkdownHTML(source));
				return;
			}
			catch (htmlError) {
				Zotero.logError?.(htmlError);
				this.log(`Markdown HTML render fallback: ${htmlError?.message || htmlError}`);
			}
			let nodes = this.buildMarkdownNodes(el.ownerDocument, source);
			this.replaceNodeChildren(el, nodes);
		}
		catch (e) {
			Zotero.logError?.(e);
			this.log(`Markdown render fallback: ${e?.message || e}`);
			el.classList.add("zc-markdown-fallback");
			this.replaceNodeChildren(el, [el.ownerDocument.createTextNode(source)]);
		}
	},

	setRenderedHTML(el, html) {
		let doc = el.ownerDocument;
		let fragment = doc.createDocumentFragment();
		for (let node of this.parseHTMLToNodes(doc, html)) {
			fragment.appendChild(node);
		}
		if (this.shouldPreservePlainLineBreaks(fragment, html)) {
			throw new Error("Rendered HTML collapsed plain line breaks");
		}
		this.replaceNodeChildren(el, Array.from(fragment.childNodes || []));
	},

	shouldPreservePlainLineBreaks(fragment, html) {
		let source = String(html || "");
		if (!/<(p|ul|ol|li|blockquote|pre|h[1-6]|table|hr|br)\b/i.test(source)) {
			return false;
		}
		let textContent = Array.from(fragment.childNodes || []).map((node) => node.textContent || "").join("");
		return !!textContent && !/[\n\r]/.test(textContent) && /<(p|br|li|blockquote|pre|h[1-6])\b/i.test(source);
	},

	replaceNodeChildren(el, nodes) {
		while (el.firstChild) {
			el.removeChild(el.firstChild);
		}
		for (let node of nodes || []) {
			el.appendChild(node);
		}
	},

	now(window = null) {
		let perf = window?.performance || globalThis.performance;
		return typeof perf?.now === "function" ? perf.now() : Date.now();
	},

	isNearBottom(scroller, threshold = this.STREAM_AUTO_SCROLL_THRESHOLD_PX) {
		if (!scroller) return true;
		return Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) <= threshold;
	},

	scrollMessagesToBottom(state, { force = false } = {}) {
		if (!state?.messages) return;
		if (!force && !this.isNearBottom(state.messages)) return;
		state.messages.scrollTop = state.messages.scrollHeight;
	},

	createStreamingRenderState(rootEl) {
		return {
			rootEl,
			pendingText: "",
			renderedStable: null,
			renderedTail: null,
			lastFlushAt: 0,
			rafHandle: 0,
			timerHandle: 0,
			tailEl: null,
			degraded: false
		};
	},

	cancelStreamingRender(state, renderState) {
		if (!renderState) return;
		let win = state?.window;
		if (renderState.rafHandle) {
			if (typeof win?.cancelAnimationFrame === "function") {
				win.cancelAnimationFrame(renderState.rafHandle);
			}
			else {
				win?.clearTimeout?.(renderState.rafHandle);
			}
			renderState.rafHandle = 0;
		}
		if (renderState.timerHandle) {
			win?.clearTimeout?.(renderState.timerHandle);
			renderState.timerHandle = 0;
		}
	},

	syncStreamingTail(renderState, tailText) {
		let text = String(tailText || "");
		if (renderState.renderedTail === text) return;
		renderState.renderedTail = text;
		if (!text) {
			renderState.tailEl?.remove?.();
			renderState.tailEl = null;
			return;
		}
		if (!renderState.tailEl || !renderState.tailEl.isConnected) {
			renderState.tailEl = this.html(renderState.rootEl.ownerDocument, "div", {
				className: "zc-stream-tail"
			});
			renderState.rootEl.appendChild(renderState.tailEl);
		}
		renderState.tailEl.textContent = text;
	},

	findStreamingStableBoundary(text) {
		let source = String(text || "").replace(/\r\n?/g, "\n");
		if (!source) return 0;
		let lines = source.split("\n");
		let offset = 0;
		let lastSafe = 0;
		let inFence = false;
		let inMathBlock = false;
		let fenceStart = 0;
		let mathStart = 0;
		for (let i = 0; i < lines.length; i++) {
			let line = lines[i];
			let lineStart = offset;
			let lineEnd = lineStart + line.length + (i < lines.length - 1 ? 1 : 0);
			let trimmed = line.trim();
			if (/^```/.test(trimmed)) {
				if (!inFence) {
					inFence = true;
					fenceStart = lineStart;
				}
				else {
					inFence = false;
					lastSafe = lineEnd;
				}
			}
			else if (/^\$\$\s*$/.test(trimmed)) {
				if (!inMathBlock) {
					inMathBlock = true;
					mathStart = lineStart;
				}
				else {
					inMathBlock = false;
					lastSafe = lineEnd;
				}
			}
			else if (!inFence && !inMathBlock) {
				if (!trimmed) {
					lastSafe = lineEnd;
				}
				else if (/^(#{1,6}\s|>\s?|[-*+]\s|\d+\.\s)/.test(line)) {
					lastSafe = lineEnd;
				}
			}
			offset = lineEnd;
		}
		if (inFence) {
			lastSafe = Math.min(lastSafe || fenceStart, fenceStart);
		}
		if (inMathBlock) {
			lastSafe = Math.min(lastSafe || mathStart, mathStart);
		}
		if (!inFence && !inMathBlock && source.length <= this.STREAM_RENDER_DEGRADE_THRESHOLD) {
			return source.length;
		}
		return Math.max(0, Math.min(lastSafe, source.length));
	},

	splitStreamingMarkdown(text, { forceMarkdown = false } = {}) {
		let source = String(text || "");
		if (!source) return { stableText: "", tailText: "" };
		if (forceMarkdown) {
			return { stableText: source, tailText: "" };
		}
		if (source.length > this.STREAM_RENDER_DEGRADE_THRESHOLD) {
			return { stableText: "", tailText: source, degraded: true };
		}
		let boundary = this.findStreamingStableBoundary(source);
		return {
			stableText: source.slice(0, boundary),
			tailText: source.slice(boundary)
		};
	},

	flushStreamingRender(state, renderState, { forceMarkdown = false, forceScroll = false } = {}) {
		if (!renderState?.rootEl) return;
		let shouldStickBottom = forceScroll || this.isNearBottom(state?.messages);
		this.cancelStreamingRender(state, renderState);
		let nextText = String(renderState.pendingText || "");
		let split = this.splitStreamingMarkdown(nextText, { forceMarkdown });
		if (split.degraded) {
			renderState.degraded = true;
		}
		if (renderState.renderedStable !== split.stableText) {
			this.setMarkdownContent(renderState.rootEl, split.stableText);
			renderState.tailEl = null;
			renderState.renderedStable = split.stableText;
			renderState.renderedTail = null;
		}
		this.syncStreamingTail(renderState, split.tailText);
		renderState.lastFlushAt = this.now(state?.window);
		this.scrollMessagesToBottom(state, { force: shouldStickBottom });
	},

	scheduleStreamingRender(state, renderState) {
		if (!renderState?.rootEl) return;
		if (renderState.rafHandle || renderState.timerHandle) return;
		let win = state?.window;
		let now = this.now(win);
		let wait = Math.max(0, this.STREAM_RENDER_INTERVAL_MS - (now - renderState.lastFlushAt));
		let queueFlush = () => {
			if (typeof win?.requestAnimationFrame === "function") {
				renderState.rafHandle = win.requestAnimationFrame(() => {
					renderState.rafHandle = 0;
					this.flushStreamingRender(state, renderState);
				});
				return;
			}
			renderState.timerHandle = win?.setTimeout?.(() => {
				renderState.timerHandle = 0;
				this.flushStreamingRender(state, renderState);
			}, 0) || 0;
		};
		if (wait > 0) {
			renderState.timerHandle = win?.setTimeout?.(() => {
				renderState.timerHandle = 0;
				queueFlush();
			}, wait) || 0;
			return;
		}
		queueFlush();
	},

	updateStreamingText(state, renderState, nextText) {
		if (!renderState) return;
		renderState.pendingText = String(nextText || "");
		this.scheduleStreamingRender(state, renderState);
	},

	finalizeStreamingText(state, renderState, nextText, { forceScroll = false } = {}) {
		if (!renderState) return;
		renderState.pendingText = String(nextText || "");
		this.flushStreamingRender(state, renderState, { forceMarkdown: true, forceScroll });
	},

	buildMarkdownNodes(doc, markdownText, formulas = null) {
		let normalizedText = this.sanitizeDOMString(markdownText).replace(/\r\n?/g, "\n");
		let tokenized = Array.isArray(formulas)
			? { text: normalizedText, formulas }
			: this.tokenizeFormulaPlaceholders(normalizedText);
		let tokens = this.repairMarkdownTokenTree(this.lexMarkdownTokens(tokenized.text));
		return this.renderMarkdownTokens(doc, tokens, tokenized.formulas);
	},

	lexMarkdownTokens(markdownText) {
		let marked = this.getMarkedRenderer();
		let source = String(markdownText || "");
		let options = {
			async: false,
			gfm: true,
			breaks: false
		};
		if (typeof marked?.lexer === "function") {
			return marked.lexer(source, options);
		}
		if (typeof marked?.Lexer?.lex === "function") {
			return marked.Lexer.lex(source, options);
		}
		throw new Error("Marked lexer unavailable");
	},

	repairMarkdownTokenTree(tokens) {
		let repaired = [];
		for (let token of tokens || []) {
			for (let nextToken of this.repairMarkdownToken(token)) {
				repaired.push(nextToken);
			}
		}
		return repaired;
	},

	repairMarkdownToken(token) {
		if (!token || typeof token !== "object") return token ? [token] : [];
		let repaired = { ...token };
		if (Array.isArray(token.tokens)) {
			repaired.tokens = this.tokenHasInlineChildren(token)
				? this.repairInlineTokenArray(token.tokens)
				: this.repairMarkdownTokenTree(token.tokens);
		}
		if (Array.isArray(token.items)) {
			repaired.items = token.items.map((item) => {
				let nextItem = { ...item };
				if (Array.isArray(item?.tokens)) {
					nextItem.tokens = this.repairMarkdownTokenTree(item.tokens);
				}
				return nextItem;
			});
		}
		if (Array.isArray(token.header)) {
			repaired.header = token.header.map((cell) => this.repairMarkdownTableCellToken(cell));
		}
		if (Array.isArray(token.rows)) {
			repaired.rows = token.rows.map((row) => Array.from(row || []).map((cell) => this.repairMarkdownTableCellToken(cell)));
		}
		return [repaired];
	},

	repairMarkdownTableCellToken(cell) {
		if (!cell || typeof cell !== "object") return cell;
		let repaired = { ...cell };
		if (Array.isArray(cell.tokens)) {
			repaired.tokens = this.repairInlineTokenArray(cell.tokens);
		}
		return repaired;
	},

	tokenHasInlineChildren(token) {
		let type = String(token?.type || "").toLowerCase();
		return ["paragraph", "text", "heading", "strong", "em", "del", "link"].includes(type);
	},

	repairInlineTokenArray(tokens) {
		let repaired = [];
		for (let token of tokens || []) {
			for (let nextToken of this.repairInlineToken(token)) {
				repaired.push(nextToken);
			}
		}
		return repaired;
	},

	repairInlineToken(token) {
		if (!token || typeof token !== "object") return token ? [token] : [];
		let repaired = { ...token };
		if (Array.isArray(token.tokens)) {
			repaired.tokens = this.repairInlineTokenArray(token.tokens);
		}
		if (token.type === "text" && !Array.isArray(token.tokens) && typeof token.text === "string") {
			return this.repairLooseStrongTextToken(repaired);
		}
		return [repaired];
	},

	repairLooseStrongTextToken(token) {
		let text = String(token?.text || "");
		if (!text || (!text.includes("**") && !text.includes("__"))) {
			return [token];
		}
		let tokens = [];
		let cursor = 0;
		while (cursor < text.length) {
			let match = this.findNextLooseStrongToken(text, cursor);
			if (!match) {
				let tail = text.slice(cursor);
				if (tail) {
					tokens.push({
						type: "text",
						raw: tail,
						text: tail,
						escaped: false
					});
				}
				break;
			}
			if (match.start > cursor) {
				let leading = text.slice(cursor, match.start);
				tokens.push({
					type: "text",
					raw: leading,
					text: leading,
					escaped: false
				});
			}
			let innerText = match.content;
			tokens.push({
				type: "strong",
				raw: match.raw,
				text: innerText,
				tokens: this.repairInlineTokenArray([{
					type: "text",
					raw: innerText,
					text: innerText,
					escaped: false
				}])
			});
			cursor = match.end;
		}
		return tokens.length ? tokens : [token];
	},

	findNextLooseStrongToken(text, startIndex = 0) {
		let source = String(text || "");
		for (let i = Math.max(0, startIndex); i < source.length - 3; i++) {
			let delimiter = source.slice(i, i + 2);
			if ((delimiter !== "**" && delimiter !== "__") || source[i - 1] === "\\" || source[i + 2] === delimiter[0]) {
				continue;
			}
			for (let j = i + 2; j < source.length - 1; j++) {
				if (source[j] === "\\") {
					j += 1;
					continue;
				}
				if (source.slice(j, j + 2) !== delimiter || source[j + 2] === delimiter[0]) {
					continue;
				}
				let content = source.slice(i + 2, j);
				if (!content || content.includes("\n")) {
					break;
				}
				return {
					start: i,
					end: j + 2,
					raw: source.slice(i, j + 2),
					content
				};
			}
		}
		return null;
	},

	renderMarkdownTokens(doc, tokens, formulas = []) {
		let nodes = [];
		for (let token of tokens || []) {
			for (let node of this.renderMarkdownToken(doc, token, formulas)) {
				nodes.push(node);
			}
		}
		return nodes;
	},

	renderMarkdownToken(doc, token, formulas = []) {
		if (!token) return [];
		let raw = String(token.raw || "");
		let formulaMatch = this.matchFormulaPlaceholderSource(raw, formulas);
		if (formulaMatch?.displayMode) {
			return [this.buildFormulaNode(doc, formulaMatch.expr, true, formulaMatch.openDelimiter, formulaMatch.closeDelimiter)];
		}
		switch (token.type) {
			case "space":
				return [];
			case "paragraph":
			case "text": {
				let p = doc.createElementNS(this.HTML_NS, "p");
				for (let child of this.renderInlineMarkdownTokens(doc, token.tokens || [], formulas, token.text || raw)) {
					p.appendChild(child);
				}
				this.setMarkdownSourceAttribute(p, raw, formulas);
				return [p];
			}
			case "heading": {
				let level = Math.max(1, Math.min(6, parseInt(token.depth || 1, 10) || 1));
				let heading = doc.createElementNS(this.HTML_NS, `h${level}`);
				for (let child of this.renderInlineMarkdownTokens(doc, token.tokens || [], formulas, token.text || raw)) {
					heading.appendChild(child);
				}
				this.setMarkdownSourceAttribute(heading, raw, formulas);
				return [heading];
			}
			case "code": {
				let pre = doc.createElementNS(this.HTML_NS, "pre");
				let code = doc.createElementNS(this.HTML_NS, "code");
				if (token.lang) code.setAttribute("data-language", String(token.lang).trim());
				code.textContent = token.text || "";
				pre.appendChild(code);
				this.setMarkdownSourceAttribute(pre, raw, formulas);
				return [pre];
			}
			case "blockquote": {
				let blockquote = doc.createElementNS(this.HTML_NS, "blockquote");
				for (let child of this.renderMarkdownTokens(doc, token.tokens || [], formulas)) {
					blockquote.appendChild(child);
				}
				this.setMarkdownSourceAttribute(blockquote, raw, formulas);
				return [blockquote];
			}
			case "list": {
				let list = doc.createElementNS(this.HTML_NS, token.ordered ? "ol" : "ul");
				if (token.ordered && token.start && token.start !== 1) {
					list.setAttribute("start", String(token.start));
				}
				for (let item of token.items || []) {
					list.appendChild(this.renderMarkdownListItem(doc, item, formulas));
				}
				this.setMarkdownSourceAttribute(list, raw, formulas);
				return [list];
			}
			case "hr": {
				let hr = doc.createElementNS(this.HTML_NS, "hr");
				this.setMarkdownSourceAttribute(hr, raw, formulas);
				return [hr];
			}
			case "table":
				return [this.renderMarkdownTable(doc, token, formulas)];
			case "html": {
				let fallback = doc.createElementNS(this.HTML_NS, "p");
				fallback.textContent = token.text || raw;
				this.setMarkdownSourceAttribute(fallback, raw, formulas);
				return [fallback];
			}
			default: {
				if (Array.isArray(token.tokens) && token.tokens.length) {
					let wrapper = doc.createElementNS(this.HTML_NS, "div");
					for (let child of this.renderMarkdownTokens(doc, token.tokens, formulas)) {
						wrapper.appendChild(child);
					}
					this.setMarkdownSourceAttribute(wrapper, raw, formulas);
					return [wrapper];
				}
				if (token.text || raw) {
					let p = doc.createElementNS(this.HTML_NS, "p");
					for (let child of this.buildTextNodesWithFormulaPlaceholders(doc, token.text || raw, formulas)) {
						p.appendChild(child);
					}
					this.setMarkdownSourceAttribute(p, raw || token.text, formulas);
					return [p];
				}
				return [];
			}
		}
	},

	renderMarkdownListItem(doc, item, formulas = []) {
		let li = doc.createElementNS(this.HTML_NS, "li");
		if (item?.task) {
			let checkbox = doc.createElementNS(this.HTML_NS, "input");
			checkbox.setAttribute("type", "checkbox");
			checkbox.setAttribute("disabled", "disabled");
			if (item.checked) checkbox.setAttribute("checked", "checked");
			li.appendChild(checkbox);
			li.appendChild(doc.createTextNode(" "));
		}
		let childTokens = item?.tokens || [];
		if (childTokens.length) {
			for (let child of this.renderMarkdownTokens(doc, childTokens, formulas)) {
				li.appendChild(child);
			}
		}
		else if (item?.text) {
			for (let child of this.buildTextNodesWithFormulaPlaceholders(doc, item.text, formulas)) {
				li.appendChild(child);
			}
		}
		this.setMarkdownSourceAttribute(li, item?.raw || "", formulas);
		return li;
	},

	renderMarkdownTable(doc, token, formulas = []) {
		let table = doc.createElementNS(this.HTML_NS, "table");
		let thead = doc.createElementNS(this.HTML_NS, "thead");
		let tbody = doc.createElementNS(this.HTML_NS, "tbody");
		let headerRow = doc.createElementNS(this.HTML_NS, "tr");
		for (let [index, cell] of Array.from(token.header || []).entries()) {
			headerRow.appendChild(this.renderMarkdownTableCell(doc, "th", cell, token.align?.[index], formulas));
		}
		thead.appendChild(headerRow);
		table.appendChild(thead);
		for (let row of token.rows || []) {
			let tr = doc.createElementNS(this.HTML_NS, "tr");
			for (let [index, cell] of Array.from(row || []).entries()) {
				tr.appendChild(this.renderMarkdownTableCell(doc, "td", cell, token.align?.[index], formulas));
			}
			tbody.appendChild(tr);
		}
		table.appendChild(tbody);
		this.setMarkdownSourceAttribute(table, token.raw || "", formulas);
		return table;
	},

	renderMarkdownTableCell(doc, tag, cell, align, formulas = []) {
		let el = doc.createElementNS(this.HTML_NS, tag);
		if (align) el.setAttribute("align", align);
		let tokens = cell?.tokens || [];
		if (tokens.length) {
			for (let child of this.renderInlineMarkdownTokens(doc, tokens, formulas, cell?.text || "")) {
				el.appendChild(child);
			}
		}
		else {
			for (let child of this.buildTextNodesWithFormulaPlaceholders(doc, cell?.text || "", formulas)) {
				el.appendChild(child);
			}
		}
		return el;
	},

	renderInlineMarkdownTokens(doc, tokens, formulas = [], fallbackText = "") {
		if ((!tokens || !tokens.length) && fallbackText) {
			return this.buildTextNodesWithFormulaPlaceholders(doc, fallbackText, formulas);
		}
		let nodes = [];
		for (let token of tokens || []) {
			for (let node of this.renderInlineMarkdownToken(doc, token, formulas)) {
				nodes.push(node);
			}
		}
		return this.mergeAdjacentTextNodes(doc, nodes);
	},

	renderInlineMarkdownToken(doc, token, formulas = []) {
		if (!token) return [];
		let raw = String(token.raw || "");
		let text = "text" in token ? String(token.text || "") : raw;
		let formulaMatch = this.matchFormulaPlaceholderSource(text || raw, formulas);
		if (formulaMatch && !formulaMatch.displayMode) {
			return [this.buildFormulaNode(doc, formulaMatch.expr, false, formulaMatch.openDelimiter, formulaMatch.closeDelimiter)];
		}
		switch (token.type) {
			case "text":
				if (Array.isArray(token.tokens) && token.tokens.length) {
					return this.renderInlineMarkdownTokens(doc, token.tokens, formulas, token.text || "");
				}
				return this.buildTextNodesWithFormulaPlaceholders(doc, text, formulas);
			case "escape":
				return this.buildTextNodesWithFormulaPlaceholders(doc, text, formulas);
			case "codespan": {
				let code = doc.createElementNS(this.HTML_NS, "code");
				code.textContent = token.text || "";
				this.setMarkdownSourceAttribute(code, raw, formulas);
				return [code];
			}
			case "strong":
			case "em":
			case "del": {
				let tag = token.type === "strong" ? "strong" : token.type;
				let el = doc.createElementNS(this.HTML_NS, tag);
				for (let child of this.renderInlineMarkdownTokens(doc, token.tokens || [], formulas, token.text || "")) {
					el.appendChild(child);
				}
				this.setMarkdownSourceAttribute(el, raw, formulas);
				return [el];
			}
			case "link": {
				let a = doc.createElementNS(this.HTML_NS, "a");
				let href = this.sanitizeURL(token.href || "");
				if (href) a.setAttribute("href", href);
				if (token.title) a.setAttribute("title", token.title);
				for (let child of this.renderInlineMarkdownTokens(doc, token.tokens || [], formulas, token.text || token.href || "")) {
					a.appendChild(child);
				}
				this.setMarkdownSourceAttribute(a, raw, formulas);
				return [a];
			}
			case "image": {
				let img = doc.createElementNS(this.HTML_NS, "img");
				let src = this.sanitizeURL(token.href || "");
				if (src) img.setAttribute("src", src);
				img.setAttribute("alt", token.text || "");
				if (token.title) img.setAttribute("title", token.title);
				this.setMarkdownSourceAttribute(img, raw, formulas);
				return [img];
			}
			case "br":
				return [doc.createElementNS(this.HTML_NS, "br")];
			case "html":
				return [doc.createTextNode(token.text || raw)];
			default:
				if (Array.isArray(token.tokens) && token.tokens.length) {
					return this.renderInlineMarkdownTokens(doc, token.tokens, formulas, token.text || "");
				}
				return this.buildTextNodesWithFormulaPlaceholders(doc, text || raw, formulas);
		}
	},

	restoreFormulaPlaceholders(text, formulas = []) {
		return String(text || "")
			.replace(/@@MATHBLOCK(\d+)@@/g, (_match, index) => {
				let formula = formulas[parseInt(index, 10)];
				return formula ? `${formula.openDelimiter}${formula.expr}${formula.closeDelimiter}` : "";
			})
			.replace(/@@MATHINLINE(\d+)@@/g, (_match, index) => {
				let formula = formulas[parseInt(index, 10)];
				return formula ? `${formula.openDelimiter}${formula.expr}${formula.closeDelimiter}` : "";
			});
	},

	setMarkdownSourceAttribute(node, source, formulas = []) {
		if (!node || node.nodeType !== 1) return;
		let restored = this.restoreFormulaPlaceholders(source, formulas);
		if (restored) {
			node.setAttribute("data-md-source", restored);
		}
	},

	getFormulaPlaceholder(formulas = [], kind, index) {
		let formula = formulas[parseInt(index, 10)];
		if (!formula) return null;
		return {
			expr: formula.expr,
			openDelimiter: formula.openDelimiter,
			closeDelimiter: formula.closeDelimiter,
			displayMode: kind === "BLOCK" || !!formula.displayMode
		};
	},

	matchFormulaPlaceholderSource(source, formulas = []) {
		let match = String(source || "").trim().match(/^@@MATH(INLINE|BLOCK)(\d+)@@$/);
		if (!match) return null;
		return this.getFormulaPlaceholder(formulas, match[1], match[2]);
	},

	buildTextNodesWithFormulaPlaceholders(doc, text, formulas = []) {
		let source = String(text || "");
		let nodes = [];
		let lastIndex = 0;
		let pattern = /@@MATH(INLINE|BLOCK)(\d+)@@/g;
		for (let match of source.matchAll(pattern)) {
			if (match.index > lastIndex) {
				nodes.push(doc.createTextNode(source.slice(lastIndex, match.index)));
			}
			let formula = this.getFormulaPlaceholder(formulas, match[1], match[2]);
			if (formula) {
				nodes.push(this.buildFormulaNode(doc, formula.expr, formula.displayMode, formula.openDelimiter, formula.closeDelimiter));
			}
			else {
				nodes.push(doc.createTextNode(match[0]));
			}
			lastIndex = match.index + match[0].length;
		}
		if (lastIndex < source.length) {
			nodes.push(doc.createTextNode(source.slice(lastIndex)));
		}
		return this.mergeAdjacentTextNodes(doc, nodes);
	},

	tokenizeFormulaPlaceholders(text) {
		let formulas = [];
		let push = (expr, openDelimiter, closeDelimiter, displayMode) => {
			let index = formulas.push({
				expr: String(expr || ""),
				openDelimiter,
				closeDelimiter,
				displayMode: !!displayMode
			}) - 1;
			return displayMode ? `@@MATHBLOCK${index}@@` : `@@MATHINLINE${index}@@`;
		};
		let protectedCode = this.protectMarkdownCodeSegments(String(text || ""));
		let out = protectedCode.text;
		out = out.replace(/^\s*\$\$([\s\S]+?)\$\$\s*$/gm, (_m, expr) => push(expr, "$$", "$$", true));
		out = out.replace(/^\s*\\\[([\s\S]+?)\\\]\s*$/gm, (_m, expr) => push(expr, "\\[", "\\]", true));
		out = out.replace(/\\\((.+?)\\\)/g, (_m, expr) => push(expr, "\\(", "\\)", false));
		out = this.replaceInlineDollarMath(out, (expr) => push(expr, "$", "$", false));
		out = this.restoreMarkdownCodeSegments(out, protectedCode.segments);
		return { text: out, formulas };
	},

	protectMarkdownCodeSegments(text) {
		let segments = [];
		let pushSegment = (value) => `\u0000CODETOKEN${segments.push(String(value || "")) - 1}\u0000`;
		let out = String(text || "");
		out = out.replace(/(^|\n)(```[^\n]*\n[\s\S]*?\n```)(?=\n|$)/g, (_match, prefix, block) => `${prefix}${pushSegment(block)}`);
		out = out.replace(/`[^`\n]*`/g, (segment) => pushSegment(segment));
		return { text: out, segments };
	},

	restoreMarkdownCodeSegments(text, segments = []) {
		return String(text || "").replace(/\u0000CODETOKEN(\d+)\u0000/g, (_match, index) => segments[parseInt(index, 10)] || "");
	},

	matchInlineParenFormula(source, startIndex) {
		if (!source.startsWith("\\(", startIndex)) return null;
		let end = source.indexOf("\\)", startIndex + 2);
		if (end === -1) return null;
		return {
			kind: "formula",
			start: startIndex,
			end: end + 2,
			content: source.slice(startIndex + 2, end),
			openDelimiter: "\\(",
			closeDelimiter: "\\)"
		};
	},

	matchInlineDollarFormula(source, startIndex) {
		if (source[startIndex] !== "$" || source[startIndex + 1] === "$") return null;
		for (let i = startIndex + 1; i < source.length; i++) {
			if (source[i] === "\\" && i + 1 < source.length) {
				i += 1;
				continue;
			}
			if (source[i] === "$" && source[i - 1] !== "\\") {
				let content = source.slice(startIndex + 1, i);
				if (!content.trim() || content.includes("\n")) return null;
				return {
					kind: "formula",
					start: startIndex,
					end: i + 1,
					content,
					openDelimiter: "$",
					closeDelimiter: "$"
				};
			}
		}
		return null;
	},

	buildFormulaNode(doc, expr, displayMode, openDelimiter, closeDelimiter) {
		let safeExpr = this.sanitizeDOMString(expr);
		let raw = `${openDelimiter}${safeExpr}${closeDelimiter}`;
		let trimmedExpr = String(safeExpr || "").trim();
		let katex = this.getKatexRenderer(doc);
		let fallbackReason = katex ? "render-empty" : "katex-missing";
		if (trimmedExpr && katex) {
			try {
				let renderedNode = this.buildRenderedFormulaNode(doc, trimmedExpr, displayMode, raw, openDelimiter, closeDelimiter, katex);
				if (renderedNode) return renderedNode;
			}
			catch (e) {
				fallbackReason = `katex-error:${e?.message || e}`;
				Zotero.logError?.(e);
			}
		}
		return this.createFormulaFallbackNode(doc, raw, displayMode, fallbackReason);
	},

	buildRenderedFormulaNode(doc, expr, displayMode, raw, openDelimiter, closeDelimiter, katex) {
		if (katex?.renderToString) {
			let html = this.renderFormulaHTML(expr, displayMode, openDelimiter, closeDelimiter, katex);
			let parsed = this.parseHTMLToNodes(doc, html);
			let node = parsed[0] || null;
			return this.annotateFormulaTree(node, raw, displayMode);
		}
		if (katex?.render) {
			let host = doc.createElementNS(this.HTML_NS, displayMode ? "div" : "span");
			host.setAttribute("class", displayMode ? "zc-formula zc-formula-block" : "zc-formula zc-formula-inline");
			host.setAttribute("data-md-formula", raw);
			host.setAttribute("data-md-formula-display", displayMode ? "block" : "inline");
			host.setAttribute("data-md-formula-status", "katex-rendered");
			katex.render(expr, host, {
				displayMode: !!displayMode,
				throwOnError: false,
				output: "htmlAndMathml",
				trust: false,
				strict: "ignore"
			});
			return this.annotateFormulaTree(host, raw, displayMode);
		}
		return null;
	},

	createFormulaFallbackNode(doc, raw, displayMode, fallbackReason = "katex-missing") {
		this.log(`Formula fallback [${displayMode ? "block" : "inline"}]: ${fallbackReason}`);
		let fallback = doc.createElementNS(this.HTML_NS, displayMode ? "div" : "span");
		fallback.setAttribute("class", displayMode ? "zc-formula zc-formula-block zc-formula-fallback" : "zc-formula zc-formula-inline zc-formula-fallback");
		fallback.setAttribute("data-md-formula", raw);
		fallback.setAttribute("data-md-formula-display", displayMode ? "block" : "inline");
		fallback.setAttribute("data-md-formula-status", fallbackReason);
		fallback.setAttribute("title", `Formula fallback: ${fallbackReason}`);
		fallback.textContent = raw;
		return fallback;
	},

	annotateFormulaTree(node, raw, displayMode) {
		if (!node || node.nodeType !== 1) return node;
		let formula = String(raw || "").trim();
		if (!formula) return node;
		let mode = displayMode ? "block" : "inline";
		for (let el of [node, ...Array.from(node.querySelectorAll?.("*") || [])]) {
			el.setAttribute?.("data-md-formula", formula);
			el.setAttribute?.("data-md-formula-display", mode);
		}
		return node;
	},

	mergeAdjacentTextNodes(doc, nodes) {
		let merged = [];
		for (let node of nodes || []) {
			if (!node) continue;
			let last = merged[merged.length - 1];
			if (last?.nodeType === 3 && node.nodeType === 3) {
				last.nodeValue += node.nodeValue || "";
			}
			else {
				merged.push(node.nodeType === 3 ? doc.createTextNode(node.nodeValue || "") : node);
			}
		}
		return merged;
	},

	renderMarkdownHTML(markdownText) {
		let text = this.sanitizeDOMString(markdownText).replace(/\r\n?/g, "\n");
		let tokens = [];
		let pushToken = (html) => `\u0000MDTOKEN${tokens.push(html) - 1}\u0000`;
		text = text.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_match, lang, code) => {
			let safeLang = String(lang || "").trim();
			let safeCode = String(code || "").replace(/\n$/, "");
			let langAttr = safeLang ? ` data-language="${this.escapeHTML(safeLang)}"` : "";
			return pushToken(`<pre><code${langAttr}>${this.escapeHTML(safeCode)}</code></pre>`);
		});
		text = text.replace(/^\$\$([\s\S]+?)\$\$$/gm, (_match, expr) => pushToken(this.renderFormulaHTML(expr, true, "$$", "$$")));
		text = text.replace(/^\\\[([\s\S]+?)\\\]$/gm, (_match, expr) => pushToken(this.renderFormulaHTML(expr, true, "\\[", "\\]")));
		text = this.renderInlineMarkdown(text, tokens);
		let marked = this.getMarkedRenderer();
		let html = marked?.parse ? marked.parse(text, {
			async: false,
			breaks: true,
			gfm: true
		}) : text.replace(/\n/g, "<br>");
		return this.restoreMarkdownTokens(String(html || ""), tokens);
	},

	renderInlineMarkdown(text, tokens = []) {
		let pushToken = (html) => `\u0000MDTOKEN${tokens.push(html) - 1}\u0000`;
		let raw = String(text || "");
		raw = raw.replace(/\\\((.+?)\\\)/g, (_match, expr) => pushToken(this.renderFormulaHTML(expr, false, "\\(", "\\)")));
		raw = this.replaceInlineDollarMath(raw, (expr) => pushToken(this.renderFormulaHTML(expr, false, "$", "$")));
		return raw;
	},

	restoreMarkdownTokens(text, tokens = []) {
		return String(text || "").replace(/\u0000MDTOKEN(\d+)\u0000/g, (_match, index) => tokens[parseInt(index, 10)] || "");
	},

	replaceInlineDollarMath(text, render) {
		let source = String(text || "");
		let result = "";
		for (let i = 0; i < source.length; i++) {
			let char = source[i];
			if (char === "\\" && i + 1 < source.length) {
				result += source.slice(i, i + 2);
				i += 1;
				continue;
			}
			if (char !== "$" || source[i + 1] === "$") {
				result += char;
				continue;
			}
			let end = -1;
			for (let j = i + 1; j < source.length; j++) {
				if (source[j] === "\\" && j + 1 < source.length) {
					j += 1;
					continue;
				}
				if (source[j] === "$" && source[j - 1] !== "\\" && source[j + 1] !== "$") {
					end = j;
					break;
				}
			}
			if (end > i + 1) {
				let expr = source.slice(i + 1, end);
				if (expr.trim() && !expr.includes("\n")) {
					result += render(expr);
					i = end;
					continue;
				}
			}
			result += char;
		}
		return result;
	},

	resolveKatexRuntime(...scopes) {
		let candidates = [
			globalThis.ZoteroCopilotKaTeX,
			globalThis.katex
		];
		for (let scope of scopes) {
			candidates.push(
				scope,
				scope?.default,
				scope?.katex,
				scope?.default?.katex,
				scope?.module?.exports,
				scope?.module?.exports?.default,
				scope?.module?.exports?.katex,
				scope?.exports,
				scope?.exports?.default,
				scope?.exports?.katex
			);
		}
		for (let candidate of candidates) {
			if (candidate?.renderToString || candidate?.render) {
				return candidate;
			}
		}
		return null;
	},

	getContextWindow(context) {
		if (!context) return null;
		if (context.window === context) return context;
		return context.defaultView || context.ownerGlobal || context.ownerDocument?.defaultView || null;
	},

	ensureKatexRuntime(context = null) {
		let win = this.getContextWindow(context);
		let existing = this.resolveKatexRuntime(
			globalThis.ZoteroCopilotKaTeX,
			globalThis.katex,
			win?.ZoteroCopilotKaTeX,
			win?.katex,
			win
		);
		if (existing) {
			if (win) {
				win.ZoteroCopilotKaTeX = existing;
			}
			globalThis.ZoteroCopilotKaTeX = existing;
			return existing;
		}
		try {
			if (this.rootURI && typeof Services !== "undefined" && Services.scriptloader?.loadSubScript) {
				if (win) {
					Services.scriptloader.loadSubScript(this.rootURI + "vendor/katex/katex.min.js", win);
					let loadedInWindow = this.resolveKatexRuntime(win);
					if (loadedInWindow) {
						win.ZoteroCopilotKaTeX = loadedInWindow;
						globalThis.ZoteroCopilotKaTeX = loadedInWindow;
						return loadedInWindow;
					}
				}
				let scope = {
					module: { exports: {} },
					exports: {}
				};
				Services.scriptloader.loadSubScript(this.rootURI + "vendor/katex/katex.min.js", scope);
				let loaded = this.resolveKatexRuntime(scope);
				if (loaded) {
					globalThis.ZoteroCopilotKaTeX = loaded;
					return loaded;
				}
			}
		}
		catch (_e) {}
		return null;
	},

	getKatexRenderer(context = null) {
		let katex = this.ensureKatexRuntime(context);
		return katex?.renderToString || katex?.render ? katex : null;
	},

	getMarkedRenderer() {
		return globalThis.ZoteroCopilotMarked?.parse ? globalThis.ZoteroCopilotMarked : (globalThis.ZoteroCopilotMarked?.marked || globalThis.marked || null);
	},

	renderFormulaHTML(expr, displayMode, openDelimiter, closeDelimiter, katexOverride = null) {
		let safeExpr = this.sanitizeDOMString(expr);
		let source = `${openDelimiter}${safeExpr}${closeDelimiter}`;
		let dataAttr = this.escapeHTML(source);
		let katex = katexOverride || this.getKatexRenderer();
		try {
			if (katex?.renderToString) {
				let rendered = katex.renderToString(String(safeExpr || "").trim(), {
					displayMode: !!displayMode,
					throwOnError: false,
					output: "htmlAndMathml",
					trust: false,
					strict: "ignore"
				});
				let className = displayMode ? "zc-formula zc-formula-block" : "zc-formula zc-formula-inline";
				let tag = displayMode ? "div" : "span";
				return `<${tag} class="${className}" data-md-formula="${dataAttr}" data-md-formula-status="katex-rendered">${rendered}</${tag}>`;
			}
		}
		catch (_e) {}
		let fallbackClass = displayMode ? "zc-formula zc-formula-block zc-formula-fallback" : "zc-formula zc-formula-inline zc-formula-fallback";
		let tag = displayMode ? "div" : "span";
		return `<${tag} class="${fallbackClass}" data-md-formula="${dataAttr}" data-md-formula-status="katex-missing">${this.escapeHTML(source)}</${tag}>`;
	},

	sanitizeURL(url) {
		let raw = String(url || "").trim();
		if (!raw) return "";
		if (!/^(https?:|mailto:|#|\/)/i.test(raw)) return "";
		return this.escapeHTML(raw);
	},

	escapeHTML(text) {
		return this.sanitizeDOMString(text)
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;");
	},

	serializeFragmentToMarkdown(fragment) {
		return this.normalizeCopiedMarkdown(Array.from(fragment.childNodes || []).map((node) => this.serializeMarkdownNode(node)).join(""));
	},

	isBlockFormulaSource(source) {
		let raw = String(source || "").trim();
		return /^\$\$[\s\S]*\$\$$/.test(raw) || /^\\\[[\s\S]*\\\]$/.test(raw);
	},

	formatCopiedFormula(source, displayMode = false) {
		let raw = String(source || "").trim();
		if (!raw) return "";
		return displayMode ? `\n\n${raw}\n\n` : raw;
	},

	getSerializedFormulaSource(node) {
		if (!node || node.nodeType !== 1) return "";
		let rawFormula = node.getAttribute?.("data-md-formula");
		if (rawFormula) {
			let displayMode = String(node.getAttribute?.("data-md-formula-display") || "").toLowerCase() === "block" || this.isBlockFormulaSource(rawFormula);
			return this.formatCopiedFormula(rawFormula, displayMode);
		}
		let tag = String(node.nodeName || "").toLowerCase();
		if (tag === "annotation" && String(node.getAttribute?.("encoding") || "").toLowerCase() === "application/x-tex") {
			let expr = this.sanitizeDOMString(node.textContent || "").trim();
			if (!expr) return "";
			let displayMode = String(node.getAttribute?.("data-md-formula-display") || "").toLowerCase() === "block" || !!node.closest?.(".zc-formula-block, .katex-display");
			return this.formatCopiedFormula(`${displayMode ? "$$" : "$"}${expr}${displayMode ? "$$" : "$"}`, displayMode);
		}
		if (node.classList?.contains("katex") || node.classList?.contains("katex-display") || node.classList?.contains("katex-mathml") || tag === "math") {
			let annotation = node.querySelector?.('annotation[encoding="application/x-tex"]');
			let expr = this.sanitizeDOMString(annotation?.textContent || "").trim();
			if (!expr) return "";
			let displayMode = String(node.getAttribute?.("data-md-formula-display") || "").toLowerCase() === "block" || node.classList?.contains("katex-display") || !!node.closest?.(".zc-formula-block, .katex-display");
			return this.formatCopiedFormula(`${displayMode ? "$$" : "$"}${expr}${displayMode ? "$$" : "$"}`, displayMode);
		}
		return "";
	},

	serializeMarkdownNode(node, context = {}) {
		if (!node) return "";
		if (node.nodeType === 3) {
			return node.textContent || "";
		}
		if (node.nodeType !== 1 && node.nodeType !== 11) {
			return "";
		}
		if (node.nodeType === 11) {
			return Array.from(node.childNodes || []).map((child) => this.serializeMarkdownNode(child, context)).join("");
		}
		let serializedFormula = this.getSerializedFormulaSource(node);
		if (serializedFormula) {
			return serializedFormula;
		}
		let tag = String(node.nodeName || "").toLowerCase();
		let children = Array.from(node.childNodes || []).map((child) => this.serializeMarkdownNode(child, context)).join("");
		switch (tag) {
			case "br":
				return "\n";
			case "strong":
			case "b":
				return `**${children}**`;
			case "em":
			case "i":
				return `*${children}*`;
			case "del":
			case "s":
				return `~~${children}~~`;
			case "code":
				if (String(node.parentNode?.nodeName || "").toLowerCase() === "pre") {
					return node.textContent || "";
				}
				return `\`${children}\``;
			case "pre":
				return `\n\`\`\`\n${(node.textContent || "").replace(/\n+$/, "")}\n\`\`\`\n\n`;
			case "a": {
				let href = node.getAttribute?.("href") || "";
				let label = children || href;
				return href ? `[${label}](${href})` : label;
			}
			case "img": {
				let alt = node.getAttribute?.("alt") || "";
				let src = node.getAttribute?.("src") || "";
				return src ? `![${alt}](${src})` : alt;
			}
			case "input":
				return String(node.getAttribute?.("type") || "").toLowerCase() === "checkbox"
					? (node.getAttribute?.("checked") != null ? "[x]" : "[ ]")
					: "";
			case "p":
				return `${children}\n\n`;
			case "h1":
			case "h2":
			case "h3":
			case "h4":
			case "h5":
			case "h6":
				return `${"#".repeat(parseInt(tag.slice(1), 10))} ${children}\n\n`;
			case "blockquote": {
				let quote = this.normalizeCopiedMarkdown(children).split("\n").map((line) => line ? `> ${line}` : ">").join("\n");
				return `${quote}\n\n`;
			}
			case "ul":
				return `${Array.from(node.children || []).map((child) => `- ${this.normalizeCopiedMarkdown(this.serializeMarkdownNode(child)).replace(/\n/g, "\n  ")}`).join("\n")}\n\n`;
			case "ol":
				return `${Array.from(node.children || []).map((child, index) => `${index + 1}. ${this.normalizeCopiedMarkdown(this.serializeMarkdownNode(child)).replace(/\n/g, "\n   ")}`).join("\n")}\n\n`;
			case "li":
				return this.normalizeCopiedMarkdown(children);
			case "hr":
				return "\n---\n\n";
			case "summary":
				return "";
			default:
				return children;
		}
	},

	normalizeCopiedMarkdown(text) {
		return String(text || "")
			.replace(/\r\n?/g, "\n")
			.replace(/[ \t]+\n/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
	},

	rangeIntersectsNode(range, node) {
		if (!range || !node) return false;
		let END_TO_START = range.END_TO_START ?? globalThis.Range?.END_TO_START ?? 3;
		let START_TO_END = range.START_TO_END ?? globalThis.Range?.START_TO_END ?? 1;
		try {
			let nodeRange = node.ownerDocument?.createRange?.();
			if (!nodeRange) return false;
			try {
				nodeRange.selectNode(node);
			}
			catch (_e) {
				nodeRange.selectNodeContents(node);
			}
			return range.compareBoundaryPoints(END_TO_START, nodeRange) < 0
				&& range.compareBoundaryPoints(START_TO_END, nodeRange) > 0;
		}
		catch (_e) {
			return false;
		}
	},

	isRangeFullySelectingNodeContents(range, node) {
		if (!range || !node) return false;
		let START_TO_START = range.START_TO_START ?? globalThis.Range?.START_TO_START ?? 0;
		let END_TO_END = range.END_TO_END ?? globalThis.Range?.END_TO_END ?? 2;
		try {
			let nodeRange = node.ownerDocument?.createRange?.();
			if (!nodeRange) return false;
			nodeRange.selectNodeContents(node);
			return range.compareBoundaryPoints(START_TO_START, nodeRange) <= 0
				&& range.compareBoundaryPoints(END_TO_END, nodeRange) >= 0;
		}
		catch (_e) {
			return false;
		}
	},

	getIntersectingMarkdownRoots(state, range) {
		if (!state?.messages || !range) return [];
		return Array.from(state.messages.querySelectorAll?.(".zc-markdown") || [])
			.filter((root) => this.rangeIntersectsNode(range, root));
	},

	getSelectedMarkdownRootSource(root) {
		return this.normalizeCopiedMarkdown(root?.dataset?.markdownSource || "");
	},

	getBoundaryElementNode(container) {
		if (!container) return null;
		if (container.nodeType === 1) return container;
		if (container.nodeType === 3) return container.parentElement || container.parentNode || null;
		return container.parentElement || container.parentNode || null;
	},

	getContainingFormulaNode(node) {
		let current = this.getBoundaryElementNode(node);
		while (current) {
			if (current.nodeType === 1 && current.getAttribute?.("data-md-formula")) {
				return this.getOutermostFormulaNode(current);
			}
			current = current.parentElement || current.parentNode || null;
		}
		return null;
	},

	getOutermostFormulaNode(node) {
		if (!node || node.nodeType !== 1 || !node.getAttribute?.("data-md-formula")) return null;
		let rawFormula = node.getAttribute("data-md-formula");
		let displayMode = String(node.getAttribute("data-md-formula-display") || "").toLowerCase();
		let current = node;
		let parent = current.parentElement;
		while (parent?.nodeType === 1 && parent.getAttribute?.("data-md-formula") === rawFormula) {
			let parentDisplayMode = String(parent.getAttribute("data-md-formula-display") || "").toLowerCase();
			if (parentDisplayMode !== displayMode) break;
			current = parent;
			parent = current.parentElement;
		}
		return current;
	},

	normalizeRangeForCopy(range) {
		if (!range?.cloneRange) return range;
		let normalized = range.cloneRange();
		try {
			let startFormula = this.getContainingFormulaNode(range.startContainer);
			if (startFormula && this.rangeIntersectsNode(range, startFormula)) {
				normalized.setStartBefore(startFormula);
			}
			let endFormula = this.getContainingFormulaNode(range.endContainer);
			if (endFormula && this.rangeIntersectsNode(range, endFormula)) {
				normalized.setEndAfter(endFormula);
			}
		}
		catch (_e) {}
		return normalized;
	},

	isRangeFullySelectingNode(range, node) {
		if (!range || !node) return false;
		let START_TO_START = range.START_TO_START ?? globalThis.Range?.START_TO_START ?? 0;
		let END_TO_END = range.END_TO_END ?? globalThis.Range?.END_TO_END ?? 2;
		try {
			let nodeRange = node.ownerDocument?.createRange?.();
			if (!nodeRange) return false;
			nodeRange.selectNode(node);
			return range.compareBoundaryPoints(START_TO_START, nodeRange) <= 0
				&& range.compareBoundaryPoints(END_TO_END, nodeRange) >= 0;
		}
		catch (_e) {
			return false;
		}
	},

	getNodeMarkdownSource(node) {
		if (!node || node.nodeType !== 1) return "";
		return node.getAttribute?.("data-md-source")
			|| node.getAttribute?.("data-md-block-source")
			|| "";
	},

	getSelectedMarkdownNodeSource(node, range) {
		if (!node || !range || !this.rangeIntersectsNode(range, node)) return "";
		if (!this.isRangeFullySelectingNode(range, node) && !this.isRangeFullySelectingNodeContents(range, node)) {
			return "";
		}
		return this.getNodeMarkdownSource(node);
	},

	getSelectedTextFromNode(node, range) {
		if (!node || node.nodeType !== 3 || !this.rangeIntersectsNode(range, node)) return "";
		let value = node.nodeValue || "";
		let start = 0;
		let end = value.length;
		if (range.startContainer === node) {
			start = Math.max(0, Math.min(value.length, range.startOffset));
		}
		if (range.endContainer === node) {
			end = Math.max(0, Math.min(value.length, range.endOffset));
		}
		if (range.startContainer === node && range.endContainer === node) {
			start = Math.max(0, Math.min(value.length, Math.min(range.startOffset, range.endOffset)));
			end = Math.max(0, Math.min(value.length, Math.max(range.startOffset, range.endOffset)));
		}
		if (end <= start) return "";
		return value.slice(start, end);
	},

	serializeSelectedMarkdownChildren(node, range) {
		return Array.from(node?.childNodes || [])
			.map((child) => this.serializeSelectedMarkdownNode(child, range))
			.join("");
	},

	serializeSelectedMarkdownNode(node, range, assumeIntersecting = false) {
		if (!node || (!assumeIntersecting && !this.rangeIntersectsNode(range, node))) return "";
		if (node.nodeType === 3) {
			return this.getSelectedTextFromNode(node, range);
		}
		if (node.nodeType === 11) {
			return this.serializeSelectedMarkdownChildren(node, range);
		}
		if (node.nodeType !== 1) {
			return "";
		}
		let formulaNode = this.getOutermostFormulaNode(node);
		if (formulaNode) {
			return formulaNode === node ? this.getSerializedFormulaSource(formulaNode) : "";
		}
		let source = this.getSelectedMarkdownNodeSource(node, range);
		if (source) {
			return source;
		}
		let tag = String(node.nodeName || "").toLowerCase();
		let children = this.serializeSelectedMarkdownChildren(node, range);
		switch (tag) {
			case "br":
				return "\n";
			case "strong":
			case "b":
				return children ? `**${children}**` : "";
			case "em":
			case "i":
				return children ? `*${children}*` : "";
			case "del":
			case "s":
				return children ? `~~${children}~~` : "";
			case "code":
				if (String(node.parentNode?.nodeName || "").toLowerCase() === "pre") {
					return children;
				}
				return children ? `\`${children}\`` : "";
			case "a": {
				let href = node.getAttribute?.("href") || "";
				if (!children) return "";
				return href ? `[${children}](${href})` : children;
			}
			case "img": {
				let alt = node.getAttribute?.("alt") || "";
				let src = node.getAttribute?.("src") || "";
				return src ? `![${alt}](${src})` : alt;
			}
			case "input":
				return String(node.getAttribute?.("type") || "").toLowerCase() === "checkbox"
					? (node.getAttribute?.("checked") != null ? "[x]" : "[ ]")
					: "";
			case "p":
				return children ? `${children}\n\n` : "";
			case "h1":
			case "h2":
			case "h3":
			case "h4":
			case "h5":
			case "h6":
				return children ? `${"#".repeat(parseInt(tag.slice(1), 10))} ${children}\n\n` : "";
			case "blockquote": {
				if (!children) return "";
				let quote = this.normalizeCopiedMarkdown(children).split("\n").map((line) => line ? `> ${line}` : ">").join("\n");
				return `${quote}\n\n`;
			}
			case "ul":
				return `${Array.from(node.children || [])
					.map((child) => this.normalizeCopiedMarkdown(this.serializeSelectedMarkdownNode(child, range)))
					.filter(Boolean)
					.map((child) => `- ${child.replace(/\n/g, "\n  ")}`)
					.join("\n")}\n\n`;
			case "ol":
				return `${Array.from(node.children || [])
					.map((child, index) => ({
						index,
						text: this.normalizeCopiedMarkdown(this.serializeSelectedMarkdownNode(child, range))
					}))
					.filter((entry) => entry.text)
					.map((entry) => `${entry.index + 1}. ${entry.text.replace(/\n/g, "\n   ")}`)
					.join("\n")}\n\n`;
			case "li":
				return this.normalizeCopiedMarkdown(children);
			case "pre":
				return children || node.textContent || "";
			case "hr":
				return "\n---\n\n";
			case "summary":
				return "";
			default:
				return children;
		}
	},

	serializeSelectedMarkdownRoot(root, range, selection = null) {
		if (!root || !range || !this.rangeIntersectsNode(range, root)) return "";
		if (this.isRangeFullySelectingNodeContents(range, root)) {
			let source = this.getSelectedMarkdownRootSource(root);
			if (source) return source;
		}
		return this.normalizeCopiedMarkdown(this.serializeSelectedMarkdownChildren(root, range));
	},

	serializeMarkdownSelection(state, range, selection = null) {
		let roots = this.getIntersectingMarkdownRoots(state, range);
		if (!roots.length) return "";
		let parts = [];
		for (let root of roots) {
			let serialized = this.serializeSelectedMarkdownRoot(root, range, selection);
			if (serialized) {
				parts.push(serialized);
			}
		}
		return this.normalizeCopiedMarkdown(parts.join("\n\n"));
	},

	sanitizeDOMString(text) {
		let source = String(text || "");
		let out = "";
		for (let i = 0; i < source.length; i++) {
			let code = source.charCodeAt(i);
			if (code >= 0xD800 && code <= 0xDBFF) {
				let next = source.charCodeAt(i + 1);
				if (next >= 0xDC00 && next <= 0xDFFF) {
					out += source[i] + source[i + 1];
					i += 1;
				}
				continue;
			}
			if (code >= 0xDC00 && code <= 0xDFFF) continue;
			if ((code >= 0 && code < 0x20 && ![0x09, 0x0A, 0x0D].includes(code)) || code === 0xFFFE || code === 0xFFFF) {
				continue;
			}
			out += source[i];
		}
		return out;
	},

	normalizeHTMLForXHTML(html) {
		return String(html || "")
			.replace(/<br(?=[\s>])(?![^>]*\/>)/gi, "<br />")
			.replace(/<hr(?=[\s>])(?![^>]*\/>)/gi, "<hr />")
			.replace(/<img([^>]*?)(?<!\/)>/gi, "<img$1 />")
			.replace(/<input([^>]*?)(?<!\/)>/gi, "<input$1 />");
	},

	parseHTMLToNodes(doc, html) {
		let source = String(html || "");
		let DOMParserCtor = doc.defaultView?.DOMParser || globalThis.DOMParser;
		if (!DOMParserCtor) {
			throw new Error("DOMParser unavailable");
		}
		let parser = new DOMParserCtor();
		let wrappedHTML = `<body>${source}</body>`;
		let parsed = parser.parseFromString(wrappedHTML, "text/html");
		let body = parsed?.body;
		if (!body) {
			throw new Error("Failed to parse markdown HTML");
		}
		let nodes = [];
		for (let child of Array.from(body.childNodes || [])) {
			let converted = this.cloneHTMLNodeIntoDocument(doc, child);
			if (converted) nodes.push(converted);
		}
		return nodes;
	},

	cloneHTMLNodeIntoDocument(doc, node) {
		if (!node) return null;
		switch (node.nodeType) {
			case node.TEXT_NODE:
				return doc.createTextNode(node.nodeValue || "");
			case node.ELEMENT_NODE: {
				let tag = String(node.localName || node.nodeName || "").toLowerCase();
				if (!tag) return null;
				let ns = this.getNodeNamespace(node);
				let el = doc.createElementNS(ns, tag);
				for (let attrName of node.getAttributeNames?.() || []) {
					let attrNS = node.getAttributeNode(attrName)?.namespaceURI || null;
					if (attrNS) {
						el.setAttributeNS(attrNS, attrName, node.getAttribute(attrName));
					}
					else {
						el.setAttribute(attrName, node.getAttribute(attrName));
					}
				}
				for (let child of Array.from(node.childNodes || [])) {
					let clonedChild = this.cloneHTMLNodeIntoDocument(doc, child);
					if (clonedChild) el.appendChild(clonedChild);
				}
				return el;
			}
			default:
				return null;
		}
	},

	getNodeNamespace(node) {
		let ns = node?.namespaceURI || "";
		if (ns === this.MATHML_NS || ns === this.SVG_NS || ns === this.HTML_NS) {
			return ns;
		}
		let tag = String(node?.localName || node?.nodeName || "").toLowerCase();
		if (["math", "semantics", "mrow", "mi", "mn", "mo", "msup", "msub", "msubsup", "mfrac", "msqrt", "mroot", "mtext", "mspace", "mtable", "mtr", "mtd", "mstyle", "annotation", "annotation-xml"].includes(tag)) {
			return this.MATHML_NS;
		}
		if (["svg", "path", "g", "line", "rect", "circle", "ellipse", "polyline", "polygon", "text", "defs", "clippath"].includes(tag)) {
			return this.SVG_NS;
		}
		return this.HTML_NS;
	},

	getViewCSS() {
		return `
			#zotero-copilot-panel {
				min-width: 340px;
				width: auto;
				max-width: 840px;
				overflow: hidden;
				border-left: 1px solid rgba(127, 127, 127, 0.28);
				background: var(--material-sidepane, #f6f6f6);
				position: relative;
				z-index: auto;
				flex: 0 0 auto;
			}
			#zotero-copilot-splitter {
				border-left: 1px solid rgba(127,127,127,0.14);
				border-right: 1px solid rgba(127,127,127,0.14);
				background: rgba(127,127,127,0.06);
				cursor: ew-resize;
			}
			.zotero-copilot-toolbar-button {
				display: inline-flex;
				align-items: center;
			}
			toolbarseparator.zotero-copilot-toolbar-separator,
			.zotero-copilot-toolbar-separator {
				display:inline-block;
				width:1px;
				height:16px;
				margin:0 6px;
				background:rgba(127,127,127,0.28);
				vertical-align:middle;
			}
			.zotero-copilot-toolbar-button.is-checked {
				opacity: 1;
			}
			.zc-toolbar-icon {
				width: 16px;
				height: 16px;
				display: inline-block;
				vertical-align: middle;
			}
			.zc-pane-root {
				--zc-bg-1: #f6f6f6;
				--zc-bg-2: #efefef;
				--zc-accent-glow: rgba(0,0,0,0);
				--zc-text: #222426;
				--zc-subtle: #5f6873;
				--zc-muted: #6d7680;
				--zc-border: rgba(127,127,127,0.34);
				--zc-soft-border: rgba(127,127,127,0.20);
				--zc-surface: rgba(255,255,255,0.72);
				--zc-surface-strong: #ffffff;
				--zc-drop: rgba(255,255,255,0.62);
				--zc-chip: rgba(64,101,161,0.10);
				--zc-user: rgba(64,101,161,0.12);
				--zc-user-border: rgba(64,101,161,0.20);
				--zc-assistant: rgba(127,127,127,0.08);
				--zc-assistant-border: rgba(127,127,127,0.16);
				--zc-error: rgba(196,64,64,0.10);
				--zc-error-border: rgba(196,64,64,0.18);
				--zc-shadow: none;
				display:flex;
				flex-direction:column;
				height:100%;
				min-height:0;
				padding:8px;
				box-sizing:border-box;
				overflow-x:hidden;
				background: linear-gradient(180deg, var(--zc-bg-1) 0%, var(--zc-bg-2) 100%);
				color:var(--zc-text);
				font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
			}
			:root[lwtheme-brighttext] .zc-pane-root,
			:root[brighttext] .zc-pane-root {
				--zc-bg-1: #2b2d30;
				--zc-bg-2: #25272a;
				--zc-accent-glow: rgba(0,0,0,0);
				--zc-text: #e7e9ec;
				--zc-subtle: #a7b0bb;
				--zc-muted: #8e98a4;
				--zc-border: rgba(255,255,255,0.14);
				--zc-soft-border: rgba(255,255,255,0.10);
				--zc-surface: rgba(255,255,255,0.04);
				--zc-surface-strong: rgba(255,255,255,0.06);
				--zc-drop: rgba(255,255,255,0.03);
				--zc-chip: rgba(110,168,255,0.14);
				--zc-user: rgba(110,168,255,0.14);
				--zc-user-border: rgba(110,168,255,0.22);
				--zc-assistant: rgba(255,255,255,0.04);
				--zc-assistant-border: rgba(255,255,255,0.10);
				--zc-error: rgba(255,107,107,0.12);
				--zc-error-border: rgba(255,107,107,0.20);
				--zc-shadow: none;
			}
			@media (prefers-color-scheme: dark) {
				.zc-pane-root {
					--zc-bg-1: #2b2d30;
					--zc-bg-2: #25272a;
					--zc-accent-glow: rgba(0,0,0,0);
					--zc-text: #e7e9ec;
					--zc-subtle: #a7b0bb;
					--zc-muted: #8e98a4;
					--zc-border: rgba(255,255,255,0.14);
					--zc-soft-border: rgba(255,255,255,0.10);
					--zc-surface: rgba(255,255,255,0.04);
					--zc-surface-strong: rgba(255,255,255,0.06);
					--zc-drop: rgba(255,255,255,0.03);
					--zc-chip: rgba(110,168,255,0.14);
					--zc-user: rgba(110,168,255,0.14);
					--zc-user-border: rgba(110,168,255,0.22);
					--zc-assistant: rgba(255,255,255,0.04);
					--zc-assistant-border: rgba(255,255,255,0.10);
					--zc-error: rgba(255,107,107,0.12);
					--zc-error-border: rgba(255,107,107,0.20);
					--zc-shadow: none;
				}
			}
			.zc-pane-header, .zc-pane-session-row, .zc-composer-profile-row, .zc-composer-footer, .zc-composer-submit, .zc-composer-secondary-actions, .zc-message-top, .zc-message-actions, .zc-input-wrap { display:flex; align-items:center; gap:8px; }
			.zc-pane-header { flex-direction:column; align-items:stretch; gap:8px; margin-bottom:8px; }
			.zc-pane-root [hidden] { display:none !important; }
			.zc-reading-controls, .zc-reading-actions { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
			.zc-mode-bar { display:flex; align-items:center; gap:5px; }
			.zc-mode-row { flex:1; min-width:0; display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:5px; }
			.zc-mode-row .zc-btn { padding:4px 3px; min-height:26px; }
			.zc-mode-row .zc-btn[aria-pressed="true"] { background:var(--zc-surface-strong); border-color:var(--zc-user-border); }
			.zc-reading-document, .zc-reading-title { color:var(--zc-text); font-weight:600; overflow-wrap:anywhere; }
			.zc-reading-document { flex:1; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
			.zc-reading-manager { display:flex; flex:1 1 auto; flex-direction:column; gap:10px; min-height:0; }
			.zc-reading-controls input { min-width:100px; flex:1; }
			.zc-reading-controls input, .zc-reading-controls select { border:1px solid var(--zc-border); border-radius:6px; padding:5px 7px; background:var(--zc-surface); color:var(--zc-text); }
			.zc-reading-list { min-height:0; flex:1 1 auto; overflow:auto; list-style:none; margin:0; padding:0; }
			.zc-reading-note { display:grid; gap:5px; padding:9px 2px; border-bottom:1px solid var(--zc-border); }
			.zc-reading-meta { color:var(--zc-muted); font-size:11px; }
			.zc-reading-source { flex:none; max-width:100%; white-space:nowrap; }
			.zc-earlier-messages { display:block; margin:0 auto 10px; }
			.zc-pane-session-row { width:100%; min-width:0; gap:5px; }
			.zc-profile-settings-button, .zc-new-chat-button, .zc-session-settings-button { position:relative; appearance:none; box-sizing:border-box; flex:none; width:28px; height:28px; padding:0; }
			.zc-profile-settings-button::before, .zc-new-chat-button svg, .zc-session-settings-button svg { position:absolute; inset:0; margin:auto; display:block; width:14px; height:14px; pointer-events:none; }
			.zc-session-actions { position:relative; flex:none; }
			.zc-session-actions-menu { position:absolute; inset-block-start:calc(100% + 4px); inset-inline-end:0; z-index:8; display:grid; gap:2px; min-width:110px; padding:4px; border:1px solid var(--zc-border); border-radius:9px; background:var(--zc-bg-1); box-shadow:0 6px 18px rgba(0,0,0,.18); }
			.zc-session-actions-menu .zc-btn { text-align:start; border-color:transparent; white-space:nowrap; }
			.zc-pane-subtitle, .zc-helper { display:none; }
			.zc-btn { border:1px solid var(--zc-border); border-radius:6px; padding:5px 10px; cursor:pointer; background:var(--zc-surface); color:var(--zc-text); font:600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; transition:background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease, transform 100ms ease; }
			.zc-btn:hover { background:color-mix(in srgb, var(--zc-surface-strong) 88%, rgba(64,101,161,0.10)); border-color:color-mix(in srgb, var(--zc-user-border) 78%, var(--zc-border)); box-shadow:0 0 0 1px color-mix(in srgb, var(--zc-user-border) 34%, transparent), 0 3px 10px rgba(0,0,0,0.08); }
			.zc-btn:active { transform:translateY(1px) scale(0.98); background:color-mix(in srgb, var(--zc-surface) 84%, rgba(64,101,161,0.16)); box-shadow:inset 0 1px 2px rgba(0,0,0,0.12); }
			.zc-btn:focus-visible { outline:none; border-color:var(--zc-user-border); box-shadow:0 0 0 2px color-mix(in srgb, var(--zc-user-border) 42%, transparent), 0 3px 10px rgba(0,0,0,0.08); }
			.zc-btn-primary { background: rgba(64,101,161,0.12); color: var(--zc-text); border-color: rgba(64,101,161,0.28); }
			.zc-btn-primary:hover { background:rgba(64,101,161,0.20); border-color:rgba(64,101,161,0.40); box-shadow:0 0 0 1px rgba(64,101,161,0.16), 0 4px 12px rgba(64,101,161,0.14); }
			.zc-btn-primary:active { background:rgba(64,101,161,0.24); box-shadow:inset 0 1px 2px rgba(0,0,0,0.14); }
			.zc-btn-danger { border-color: rgba(179,81,81,0.35); color: #b35151; }
			.zc-btn-danger:hover { background: rgba(179,81,81,0.12); border-color: rgba(179,81,81,0.52); box-shadow:0 0 0 1px rgba(179,81,81,0.18), 0 3px 10px rgba(179,81,81,0.08); }
			.zc-btn-danger:active { background: rgba(179,81,81,0.16); box-shadow: inset 0 1px 2px rgba(0,0,0,0.12); }
			.zc-btn:disabled { opacity:0.6; cursor:not-allowed; }
			.zc-btn:disabled:hover, .zc-btn:disabled:active { transform:none; box-shadow:none; background:var(--zc-surface); border-color:var(--zc-border); }
			.zc-session-select { flex:1 1 0; min-width:0; min-height:28px; box-sizing:border-box; border:1px solid var(--zc-border); border-radius:14px; padding:2px 8px 2px 10px; background-color:var(--zc-surface); color:var(--zc-text); font:600 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; appearance:auto; -moz-appearance:menulist; background-image:none; text-overflow:ellipsis; }
			.zc-session-select:hover { border-color:var(--zc-user-border); background:var(--zc-surface-strong); }
			.zc-session-select:focus { outline:none; border-color:var(--zc-user-border); box-shadow: 0 0 0 1px color-mix(in srgb, var(--zc-user-border) 55%, transparent); }
			.zc-profile-controls, .zc-prompt-controls { display:flex; flex-direction:row; align-items:center; gap:8px; min-width:0; width:auto; max-width:100%; }
			.zc-prompt-controls { margin-left:auto; justify-content:flex-end; }
			.zc-profile-select, .zc-prompt-select { flex:0 1 180px; width:180px; max-width:180px; min-width:120px; min-height:28px; box-sizing:border-box; border:1px solid var(--zc-border); border-radius:14px; padding:2px 28px 2px 10px; background-color:var(--zc-surface); color:var(--zc-text); font:600 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; appearance:auto; -moz-appearance:menulist; background-image:none; }
			.zc-profile-select:hover, .zc-prompt-select:hover { border-color:var(--zc-user-border); background:var(--zc-surface-strong); }
			.zc-profile-select:focus, .zc-prompt-select:focus { outline:none; border-color:var(--zc-user-border); box-shadow: 0 0 0 1px color-mix(in srgb, var(--zc-user-border) 55%, transparent); }
			.zc-profile-settings-button::before { content:""; display:block; width:14px; height:14px; margin:auto; background-color:currentColor; -webkit-mask-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.14 7.14 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.8a.5.5 0 0 0-.49.42l-.36 2.54c-.58.23-1.12.54-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.48a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.31.6.22l2.39-.96c.51.4 1.05.72 1.63.94l.36 2.54c.04.24.25.42.49.42h3.8c.24 0 .45-.18.49-.42l.36-2.54c.58-.23 1.12-.54 1.63-.94l2.39.96c.22.09.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8a3.5 3.5 0 0 1 0 7.5Z'/%3E%3C/svg%3E"); mask-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.14 7.14 0 0 0-1.63-.94l-.36-2.54A.5.5 0 0 0 13.9 2h-3.8a.5.5 0 0 0-.49.42l-.36 2.54c-.58.23-1.12.54-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.48a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.31.6.22l2.39-.96c.51.4 1.05.72 1.63.94l.36 2.54c.04.24.25.42.49.42h3.8c.24 0 .45-.18.49-.42l.36-2.54c.58-.23 1.12-.54 1.63-.94l2.39.96c.22.09.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8a3.5 3.5 0 0 1 0 7.5Z'/%3E%3C/svg%3E"); -webkit-mask-repeat:no-repeat; mask-repeat:no-repeat; -webkit-mask-position:center; mask-position:center; -webkit-mask-size:14px 14px; mask-size:14px 14px; }
			.zc-input { width:100%; box-sizing:border-box; border:1px solid var(--zc-border); border-radius:6px; background:var(--zc-surface-strong); color:var(--zc-text); }
			.zc-source-list { display:flex; align-items:flex-start; gap:6px; min-width:0; position:relative; }
			.zc-composer-sources { margin-bottom:8px; }
			.zc-source-chips { display:flex; flex:1 1 auto; flex-wrap:nowrap; gap:6px; min-width:0; overflow:hidden; }
			.zc-source-more { display:inline-flex; align-items:center; flex:none; gap:6px; padding:4px 9px; border-radius:999px; border-color:var(--zc-user-border); background:var(--zc-chip); white-space:nowrap; font-variant-numeric:tabular-nums; }
			.zc-source-more::after { content:""; width:5px; height:5px; border:solid currentColor; border-width:0 1.5px 1.5px 0; transform:translateY(-1px) rotate(45deg); }
			.zc-source-more[aria-expanded="true"]::after { transform:translateY(1px) rotate(225deg); }
			.zc-source-list[hidden], .zc-source-list [hidden] { display:none; }
			.zc-source-list.is-measuring > .zc-source-more { position:absolute; }
			.zc-source-list.is-expanded:not(.is-measuring) > .zc-source-chips { flex-wrap:wrap; align-content:flex-start; max-height:8rem; overflow-y:auto; }
			.zc-chip { display:inline-flex; flex:none; align-items:center; gap:6px; box-sizing:border-box; max-width:100%; padding:4px 8px; border-radius:999px; background:var(--zc-chip); border: 1px solid var(--zc-soft-border); font-size:12px; transition:background 120ms ease, border-color 120ms ease, transform 120ms ease, box-shadow 120ms ease; }
			.zc-source-jump { cursor:pointer; }
			.zc-source-jump:hover { background:color-mix(in srgb, var(--zc-chip) 62%, var(--zc-surface-strong)); border-color:var(--zc-user-border); box-shadow: 0 0 0 1px color-mix(in srgb, var(--zc-user-border) 50%, transparent), 0 3px 8px rgba(0,0,0,0.08); }
			.zc-source-jump:active { transform:translateY(1px) scale(0.985); background:color-mix(in srgb, var(--zc-chip) 78%, var(--zc-surface-strong)); box-shadow: inset 0 1px 2px rgba(0,0,0,0.12); }
			.zc-chip-label { max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
			.zc-chip-remove { display:inline-grid; place-items:center; width:16px; height:16px; min-width:16px; border:0; background:transparent; padding:0; margin-left:2px; font-size:11px; font-weight:700; line-height:1; cursor:pointer; color:var(--zc-subtle); border-radius:999px; transition:background 120ms ease, color 120ms ease, transform 120ms ease, box-shadow 120ms ease; }
			.zc-chip-remove:hover { background:color-mix(in srgb, var(--zc-surface-strong) 78%, rgba(64,101,161,0.12)); color:var(--zc-text); box-shadow: 0 0 0 1px color-mix(in srgb, var(--zc-user-border) 50%, transparent), 0 2px 6px rgba(0,0,0,0.08); }
			.zc-chip-remove:active { transform:translateY(1px) scale(0.9); background:color-mix(in srgb, var(--zc-surface) 82%, rgba(64,101,161,0.18)); box-shadow: inset 0 1px 2px rgba(0,0,0,0.12); }
			.zc-status { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11px; line-height:1.4; color:var(--zc-subtle); }
			.zc-composer-submit > .zc-status { flex:1 1 0; text-align:center; }
			.zc-pane-root > .zc-status { flex:none; }
			.zc-pane-root > .zc-status:not(:empty) { margin-top:4px; }
			.zc-status.is-error { color:#b91c1c; }
			.zc-messages-wrap { flex:1 1 auto; min-height:180px; min-width:0; position:relative; overflow-x:hidden; }
			.zc-empty-state, .zc-messages { height:100%; box-sizing:border-box; border-radius:8px; background:var(--zc-surface); border:1px solid var(--zc-soft-border); box-shadow:none; }
			.zc-empty-state { display:flex; align-items:center; justify-content:center; padding:18px; text-align:center; color:var(--zc-muted); }
			.zc-messages { display:none; min-width:0; overflow-y:auto; overflow-x:hidden; padding:8px; }
			.zc-messages.has-messages { display:flex; flex-direction:column; gap:10px; }
			.zc-message { display:flex; flex-direction:column; gap:6px; min-width:0; box-sizing:border-box; padding:8px 10px; border-radius:8px; max-width:95%; animation:zc-fade-in 140ms ease-out; transition:border-color 120ms ease, box-shadow 120ms ease, background 120ms ease; }
			.zc-message-top { justify-content:space-between; gap:12px; min-width:0; }
			.zc-message-user { align-self:flex-end; background:var(--zc-user); border:1px solid var(--zc-user-border); }
			.zc-message-assistant { align-self:flex-start; background:var(--zc-assistant); border:1px solid var(--zc-assistant-border); }
			.zc-message-error { align-self:flex-start; background:var(--zc-error); border:1px solid var(--zc-error-border); }
			.zc-message.is-editing { box-shadow: inset 0 0 0 1px rgba(64,101,161,0.24); border-color: rgba(64,101,161,0.46); background: color-mix(in srgb, var(--zc-user) 82%, var(--zc-surface-strong)); }
			.zc-message-role { font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; }
			.zc-message-actions { margin-left:auto; margin-top:-2px; gap:6px; min-width:0; flex:0 0 auto; justify-content:flex-end; opacity:1; pointer-events:auto; }
			.zc-message-action { display:inline-flex; align-items:center; justify-content:center; width:22px; height:22px; border:1px solid transparent; border-radius:999px; background:transparent; color:var(--zc-subtle); cursor:pointer; padding:0 0 2px; font: 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; transition:background 120ms ease, border-color 120ms ease, color 120ms ease, transform 100ms ease, box-shadow 120ms ease; }
			.zc-message-action:hover { color:var(--zc-text); background:color-mix(in srgb, var(--zc-surface-strong) 82%, rgba(64,101,161,0.10)); border-color:color-mix(in srgb, var(--zc-user-border) 45%, var(--zc-soft-border)); box-shadow:0 0 0 1px color-mix(in srgb, var(--zc-user-border) 28%, transparent), 0 2px 6px rgba(0,0,0,0.08); }
			.zc-message-action:active { transform:translateY(1px) scale(0.93); background:color-mix(in srgb, var(--zc-surface) 78%, rgba(64,101,161,0.16)); box-shadow: inset 0 1px 2px rgba(0,0,0,0.12); }
			.zc-message-action.is-active { color:var(--zc-text); background:color-mix(in srgb, var(--zc-surface-strong) 76%, rgba(64,101,161,0.18)); border-color:color-mix(in srgb, var(--zc-user-border) 68%, var(--zc-soft-border)); box-shadow:inset 0 1px 2px rgba(0,0,0,0.12), 0 0 0 1px color-mix(in srgb, var(--zc-user-border) 24%, transparent); }
			.zc-message-action.is-active:hover { background:color-mix(in srgb, var(--zc-surface-strong) 72%, rgba(64,101,161,0.22)); border-color:color-mix(in srgb, var(--zc-user-border) 74%, var(--zc-soft-border)); }
			.zc-message-reasoning { border:1px solid var(--zc-soft-border); border-radius:6px; padding:6px 8px; background:var(--zc-surface); overflow:visible; }
			.zc-message-reasoning-summary { cursor:pointer; color:var(--zc-subtle); }
			.zc-message-reasoning-body { margin-top:6px; color:var(--zc-subtle); font-size:12px; min-height:0; overflow:visible; }
			.zc-message-body { min-width:0; min-height:0; overflow:visible; }
			.zc-markdown { user-select:text; -moz-user-select:text; min-width:0; min-height:0; max-width:100%; white-space:normal; overflow:visible; }
			.zc-markdown.is-raw-markdown { user-select:text; -moz-user-select:text; white-space:pre-wrap; white-space:break-spaces; overflow-x:auto; overflow-y:visible; font-family:Consolas, "SFMono-Regular", monospace; font-size:12px; line-height:1.5; padding:8px 10px; border-radius:8px; background:color-mix(in srgb, var(--zc-surface) 88%, #000 4%); border:1px solid var(--zc-soft-border); }
			.zc-markdown-fallback { white-space:pre-wrap; }
			.zc-markdown p, .zc-markdown ul, .zc-markdown ol, .zc-markdown pre, .zc-markdown blockquote, .zc-markdown h1, .zc-markdown h2, .zc-markdown h3, .zc-markdown h4, .zc-markdown h5, .zc-markdown h6, .zc-markdown table, .zc-markdown hr { margin:0 0 8px; }
			.zc-markdown p:last-child, .zc-markdown ul:last-child, .zc-markdown ol:last-child, .zc-markdown pre:last-child, .zc-markdown blockquote:last-child, .zc-markdown table:last-child, .zc-markdown hr:last-child { margin-bottom:0; }
			.zc-markdown > :last-child, .zc-message-body > :last-child, .zc-message-reasoning-body > :last-child { margin-bottom:0 !important; }
			.zc-markdown h1, .zc-markdown h2, .zc-markdown h3, .zc-markdown h4, .zc-markdown h5, .zc-markdown h6 { line-height:1.3; font-weight:700; }
			.zc-markdown h1 { font-size:18px; }
			.zc-markdown h2 { font-size:16px; }
			.zc-markdown h3 { font-size:15px; }
			.zc-markdown ul, .zc-markdown ol { padding-left:18px; }
			.zc-markdown li + li { margin-top:4px; }
			.zc-markdown strong, .zc-markdown b { font-weight:700; }
			.zc-markdown em, .zc-markdown i { font-style:italic; }
			.zc-markdown del, .zc-markdown s { text-decoration:line-through; }
			.zc-markdown li input[type="checkbox"] { margin:0 6px 0 0; vertical-align:middle; }
			.zc-markdown blockquote { padding-left:10px; border-left:3px solid var(--zc-soft-border); color:var(--zc-subtle); }
			.zc-markdown code { font-family:Consolas, "SFMono-Regular", monospace; font-size:12px; padding:1px 4px; border-radius:4px; background:var(--zc-surface); border:1px solid var(--zc-soft-border); }
			.zc-markdown pre { overflow-x:auto; overflow-y:visible; padding:8px 10px; border-radius:8px; background:color-mix(in srgb, var(--zc-surface) 88%, #000 4%); border:1px solid var(--zc-soft-border); }
			.zc-markdown pre code { display:block; padding:0; border:0; background:transparent; }
			.zc-markdown a { color:inherit; text-decoration:underline; text-underline-offset:2px; }
			.zc-markdown img { max-width:100%; height:auto; }
			.zc-markdown hr { border:0; border-top:1px solid var(--zc-soft-border); }
			.zc-markdown table { display:block; overflow-x:auto; border-collapse:collapse; max-width:100%; }
			.zc-markdown th, .zc-markdown td { padding:6px 8px; border:1px solid var(--zc-soft-border); text-align:left; }
			.zc-markdown th { background:color-mix(in srgb, var(--zc-surface) 92%, #000 3%); font-weight:600; }
			.zc-stream-tail { white-space:pre-wrap; }
			.zc-formula-inline { display:inline-block; vertical-align:middle; max-width:100%; padding:0 1px; font-size:0.94em; }
			.zc-formula-block { display:block; box-sizing:border-box; max-width:100%; overflow-x:auto; overflow-y:visible; scrollbar-gutter:stable; margin:8px 0; padding:6px 12px 12px 10px; border-radius:8px; background:color-mix(in srgb, var(--zc-surface) 88%, rgba(64,101,161,0.04)); border:1px solid var(--zc-soft-border); font-size:0.92em; }
			.zc-formula-block:last-child { margin-bottom:0; }
			.zc-formula-block .katex-display { margin:0; font-size:1em; }
			.zc-formula-fallback { font-family:Consolas, "SFMono-Regular", monospace; white-space:pre-wrap; }
			.zc-composer { margin-top:0; min-width:0; }
			.zc-input-wrap { position:relative; align-items:flex-start; }
			.zc-config-button-wrap, .zc-tool-button-wrap, .zc-context-button-wrap { position:relative; flex:0 0 auto; }
			.zc-config-button-wrap[hidden], .zc-tool-button-wrap[hidden], .zc-context-button-wrap[hidden] { display:none; }
			.zc-context-button { width:28px; min-width:28px; min-height:28px; padding:0; border-radius:999px; display:inline-flex; align-items:center; justify-content:center; text-align:center; line-height:0; }
			.zc-context-button-glyph { display:block; width:14px; height:14px; color:currentColor; transform:translate(0.5px, -0.5px); pointer-events:none; }
			.zc-config-button-glyph { display:block; font-size:13px; line-height:1; transform:translateY(-0.5px); pointer-events:none; }
			.zc-tool-button-glyph { display:block; font:700 10px/1 "Segoe UI", sans-serif; letter-spacing:0.02em; transform:translateY(-0.5px); pointer-events:none; }
			.zc-config-button.is-active, .zc-tool-button.is-active { background:color-mix(in srgb, var(--zc-surface) 72%, rgba(64,101,161,0.12)); border-color:color-mix(in srgb, var(--zc-user-border) 32%, transparent); box-shadow:0 0 0 1px color-mix(in srgb, var(--zc-user-border) 18%, transparent); }
			.zc-config-menu, .zc-tool-menu, .zc-context-menu { position:absolute; left:0; bottom:calc(100% + 8px); min-width:220px; max-width:280px; padding:4px; border:1px solid var(--zc-soft-border); border-radius:10px; background:color-mix(in srgb, var(--zc-bg-1) 96%, #fff 4%); box-shadow:0 8px 18px rgba(0,0,0,0.12); z-index:30; backdrop-filter:none; opacity:1; }
			.zc-config-menu { width:240px; padding:6px; }
			.zc-config-menu[hidden], .zc-tool-menu[hidden], .zc-context-menu[hidden] { display:none; }
			.zc-config-menu-title { padding:4px 8px 6px; font:700 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
			.zc-config-menu-list { display:flex; flex-direction:column; gap:4px; }
			.zc-config-menu-row { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:7px 8px; border-radius:8px; background:transparent; cursor:default; }
			.zc-config-menu-row:hover { background:color-mix(in srgb, var(--zc-surface) 72%, rgba(64,101,161,0.08)); }
			.zc-config-label { color:var(--zc-text); font-size:12px; font-weight:600; }
			.zc-config-input { width:88px; box-sizing:border-box; min-height:28px; border:1px solid var(--zc-border); border-radius:8px; padding:4px 8px; background:color-mix(in srgb, var(--zc-bg-1) 92%, #fff 8%); color:var(--zc-text); font:600 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; text-align:right; opacity:1; }
			.zc-config-select { width:120px; text-align:left; }
			.zc-config-menu-helper { padding:6px 8px 0; color:var(--zc-subtle); font-size:11px; line-height:1.4; }
			.zc-config-menu-actions { display:flex; justify-content:flex-end; gap:8px; margin-top:8px; padding:0 4px 4px; }
			.zc-tool-menu-list { display:flex; flex-direction:column; gap:8px; padding:2px 0; }
			.zc-tool-menu-row { display:grid; grid-template-columns:minmax(0, 1fr) auto; align-items:center; column-gap:14px; width:100%; min-height:56px; padding:10px 12px; border:0; border-radius:10px; background:transparent; color:inherit; text-align:left; cursor:pointer; }
			.zc-tool-toggle-row:hover { background:color-mix(in srgb, var(--zc-surface) 72%, rgba(64,101,161,0.08)); }
			.zc-tool-toggle-row.is-selected { background:color-mix(in srgb, var(--zc-surface) 68%, rgba(64,101,161,0.12)); box-shadow:0 0 0 1px color-mix(in srgb, var(--zc-user-border) 22%, transparent); }
			.zc-tool-menu-row.is-disabled { opacity:0.65; cursor:not-allowed; }
			.zc-tool-menu-text { display:flex; flex:1 1 auto; flex-direction:column; gap:4px; min-width:0; overflow:hidden; padding-right:2px; }
			.zc-tool-menu-name { color:var(--zc-text); font-size:12px; line-height:1.4; font-weight:600; }
			.zc-tool-menu-desc { color:var(--zc-subtle); font-size:11px; line-height:1.5; white-space:normal; overflow-wrap:anywhere; word-break:break-word; }
			.zc-tool-switch { position:relative; justify-self:center; align-self:center; width:34px; min-width:34px; height:20px; border-radius:999px; background:color-mix(in srgb, var(--zc-surface-strong) 88%, #000 6%); border:1px solid var(--zc-soft-border); transition:background 120ms ease, border-color 120ms ease; }
			.zc-tool-switch.is-on { background:color-mix(in srgb, var(--zc-user) 78%, rgba(64,101,161,0.28)); border-color:color-mix(in srgb, var(--zc-user-border) 70%, transparent); }
			.zc-tool-switch-thumb { position:absolute; top:1px; left:1px; width:16px; height:16px; border-radius:999px; background:#fff; box-shadow:0 1px 3px rgba(0,0,0,0.18); transition:transform 120ms ease; }
			.zc-tool-switch.is-on .zc-tool-switch-thumb { transform:translateX(14px); }
			.zc-context-menu-list { display:flex; flex-direction:column; gap:2px; }
			.zc-context-menu-item { display:flex; align-items:center; width:100%; padding:7px 10px; border:0; border-radius:8px; background:transparent; color:var(--zc-text); text-align:left; font:600 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; cursor:pointer; transition:background 120ms ease, color 120ms ease, transform 100ms ease, box-shadow 120ms ease; }
			.zc-context-menu-item:hover { background:color-mix(in srgb, var(--zc-surface) 72%, rgba(64,101,161,0.12)); box-shadow:0 0 0 1px color-mix(in srgb, var(--zc-user-border) 26%, transparent); }
			.zc-context-menu-item:active { transform:translateX(1px); background:color-mix(in srgb, var(--zc-surface) 64%, rgba(64,101,161,0.18)); box-shadow:inset 0 1px 2px rgba(0,0,0,0.10); }
			.zc-composer-resizebar { height:10px; margin:6px 0 3px; cursor:ns-resize; border-radius:999px; background:linear-gradient(180deg, transparent 0 40%, var(--zc-soft-border) 40% 60%, transparent 60% 100%); }
			.zc-composer-resizebar:hover { background:linear-gradient(180deg, transparent 0 35%, var(--zc-border) 35% 65%, transparent 65% 100%); }
			.zc-input { min-height:96px; height:96px; max-height:min(45vh, 320px); padding:8px 10px; resize:none; overflow-y:auto; font:13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
			.zc-input.is-dragging { outline: 2px solid rgba(64,101,161,0.28); background: color-mix(in srgb, var(--zc-surface-strong) 88%, rgba(64,101,161,0.12)); }
			.zc-composer-profile-row { justify-content:space-between; width:100%; min-width:0; margin-bottom:6px; }
			.zc-composer-footer { justify-content:space-between; align-items:center; gap:8px; flex-wrap:nowrap; min-width:0; margin-top:8px; }
			.zc-composer-submit { flex:1 1 auto; min-width:0; justify-content:flex-end; flex-wrap:nowrap; }
			.zc-composer-secondary-actions { flex:0 1 auto; min-width:0; justify-content:flex-end; flex-wrap:wrap; }
			.zc-composer-submit > .zc-btn-primary { flex:0 0 auto; min-height:28px; }
			.zc-send-label { display:inline-block; min-width:72px; text-align:center; }
			@keyframes zc-fade-in { from { opacity:0; transform:translateY(4px); } to { opacity:1; transform:translateY(0); } }
		`;
	},

	async refreshSessions(state, { targetSessionID = null, requestID = null } = {}) {
		if (state.sessionMode === "reading") {
			if (state.currentSession?.data.sessionID === targetSessionID) this.renderCurrentSession(state);
			return;
		}
		const load = state.sessionLoad = {};
		this.updateReadingControls?.(state);
		try {
			const sessions = await this.getAllSessions();
			if (state.disposed || load !== state.sessionLoad || (requestID && state.activeRequestID !== requestID)) return;
			if (state.sessionMode === "reading") return;
			state.sessions = sessions;
			state.sessionsReady = true;
			if (state.sessionMode === "manager") return;
			const sessionID = targetSessionID || state.independentSessionID || state.currentSession?.data?.sessionID;
			await this.switchToSession(state, sessionID, requestID);
		}
		finally {
			if (state.sessionLoad === load) {
				state.sessionLoad = null;
				if (!state.disposed) this.updateReadingControls?.(state);
			}
		}
	},

	async switchToSession(state, sessionID, requestID = null) {
		const selection = state.sessionSelection = {};
		const header = state.sessions.find(entry => entry.data.sessionID === sessionID) || state.sessions[0];
		const current = state.currentSession;
		if (state.isSending && header?.data.sessionID !== current?.data.sessionID) return;
		let session = null;
		if (header) {
			const sameRevision = current?.data.sessionID === header.data.sessionID && current.revision === header.revision;
			if (sameRevision) session = current;
			else {
				state.sessionReading = selection;
				this.updateReadingControls?.(state);
				try {
					session = await this.loadStoredSession(header.data.sessionID);
				}
				finally {
					if (state.sessionReading === selection) {
						state.sessionReading = null;
						if (!state.disposed) this.updateReadingControls?.(state);
					}
				}
			}
		}
		if (state.disposed || selection !== state.sessionSelection || (requestID && state.activeRequestID !== requestID)
			|| state.sessionMode === "reading" || state.sessionMode === "manager") return;
		let previousSessionID = state.currentSession?.data?.sessionID || null;
		if (session?.data.sessionID !== previousSessionID) this.resetSessionComposer(state);
		state.currentSession = session;
		state.independentSessionID = session?.data.sessionID || null;
		this.renderCurrentSession(state);
	},

	resetSessionComposer(state) {
		state.visibleMessageCount = null;
		state.editTargetMessageID = null;
		state.editTargetRole = null;
		state.pendingSourceRefs = [];
		state.rawMarkdownMessageIDs?.clear?.();
		state.input.value = "";
		this.renderPendingSources(state);
	},

	renderCurrentSession(state) {
		this.updateSendButton(state);
		this.renderSessionMenu(state);
		this.renderProfileMenu(state);
		this.renderPromptMenu(state);
		this.renderMessages(state, state.currentSession?.data.messages || []);
		this.setStatus(state, "");
	},

	renderSessionMenu(state) {
		let selectedSessionID = state.currentSession?.data?.sessionID || "";
		state.sessionSelect.setAttribute("title", selectedSessionID ? this.getSessionTitle(state.currentSession.data) : "选择会话");
		state.sessionSelect.textContent = "";
		const sessions = state.sessions || [];
		if (!sessions.some(session => session.data.sessionID === selectedSessionID)) {
			state.sessionSelect.appendChild(this.createSelectOption(state.doc, this.getSessionTitle(state.currentSession?.data), selectedSessionID));
		}
		for (let session of sessions) {
			state.sessionSelect.appendChild(this.createSelectOption(state.doc, this.getSessionTitle(session.data), session.data.sessionID));
		}
		state.sessionSelect.value = selectedSessionID;
	},

	rememberIndependentSession(state, session) {
		if (session.data.document || session.revision === null) return;
		const sessions = state.sessions || [];
		const { messages: _messages, ...data } = session.data;
		if (!sessions.some(entry => entry.data.sessionID === data.sessionID)) {
			state.sessions = [{ data, revision: session.revision }, ...sessions];
		}
		if (state.currentSession === session) state.independentSessionID = data.sessionID;
	},

	setSessionActionsOpen(state, open) {
		const expanded = open && !state.sessionSettingsButton.disabled;
		state.sessionActionsMenu.hidden = !expanded;
		state.sessionSettingsButton.setAttribute("aria-expanded", String(expanded));
	},

	toggleSessionMenu(state) {
		state.sessionSelect?.focus?.();
		state.sessionSelect?.click?.();
	},

	hideSessionMenu(state) {
		state.isSessionMenuOpen = false;
	},

	renderProfileMenu(state) {
		let profiles = this.getLLMProfiles();
		let activeID = this.getActiveLLMProfileID();
		state.profileSelect.textContent = "";
		for (let profile of profiles) {
			let providerName = profile.provider?.name || profile.providerName || "";
			let label = `${providerName ? providerName + " · " : ""}${profile.name || profile.model || "未命名模型"}${profile.id === activeID ? " (当前)" : ""}`;
			state.profileSelect.appendChild(this.createSelectOption(state.doc, label, profile.id));
		}
		state.profileSelect.value = activeID || state.profileSelect.value || state.profileSelect.options?.[0]?.value || "";
	},

	renderPromptMenu(state) {
		let prompts = this.getSystemPromptProfiles();
		let activeID = this.getActiveSystemPromptID();
		state.promptSelect.textContent = "";
		for (let prompt of prompts) {
			let label = `${prompt.name}${prompt.id === activeID ? " (当前)" : ""}`;
			state.promptSelect.appendChild(this.createSelectOption(state.doc, label, prompt.id));
		}
		state.promptSelect.value = activeID || state.promptSelect.value || state.promptSelect.options?.[0]?.value || "";
	},

	toggleProfileMenu(state) {
		state.profileSelect?.focus?.();
		state.profileSelect?.click?.();
	},

	hideProfileMenu(state) {
		state.isProfileMenuOpen = false;
	},

	selectProfile(state, profileID) {
		if (!this.setActiveLLMProfileID(profileID)) {
			this.setStatus(state, "模型配置不存在", true);
			return;
		}
		this.renderProfileMenu(state);
		let activeProfile = this.getActiveLLMProfile();
		let providerName = activeProfile?.provider?.name ? `${activeProfile.provider.name} / ` : "";
		this.setStatus(state, `已切换到模型：${providerName}${activeProfile?.name || activeProfile?.model || profileID}`);
	},

	selectSystemPrompt(state, promptID) {
		if (!this.setActiveSystemPromptID(promptID)) {
			this.setStatus(state, "系统提示词配置不存在", true);
			return;
		}
		this.renderPromptMenu(state);
		let prompt = this.getActiveSystemPrompt();
		this.setStatus(state, `已切换到系统提示词：${prompt?.name || "未命名提示词"}`);
	},

	resolveAPIEndpoint(baseURL, path = "") {
		let normalizedBase = String(baseURL || "").trim().replace(/\/+$/, "");
		let normalizedPath = String(path || "").trim();
		if (!normalizedBase) return normalizedPath;
		if (!normalizedPath) return normalizedBase;
		if (/^https?:\/\//i.test(normalizedPath)) return normalizedPath;
		return normalizedBase + (normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`);
	},

	openSettingsPane(state) {
		this.hideProfileMenu(state);
		let attempts = [
			() => {
				if (typeof Zotero.PreferencePanes?.open !== "function") return false;
				Zotero.PreferencePanes.open({ pluginID: this.id, id: this.PREF_PANE_ID });
				return true;
			},
			() => {
				if (typeof Zotero.PreferencePanes?.open !== "function") return false;
				Zotero.PreferencePanes.open({ pluginID: this.id });
				return true;
			},
			() => {
				if (typeof Zotero.PreferencePanes?.open !== "function") return false;
				Zotero.PreferencePanes.open({ id: this.PREF_PANE_ID });
				return true;
			},
			() => {
				if (typeof Zotero.PreferencePanes?.open !== "function") return false;
				Zotero.PreferencePanes.open(this.PREF_PANE_ID);
				return true;
			},
			() => {
				if (typeof Zotero.PreferencePanes?.open !== "function") return false;
				Zotero.PreferencePanes.open(this.id);
				return true;
			},
			() => {
				if (typeof state.window.ZoteroPane?.openPreferences !== "function") return false;
				state.window.ZoteroPane.openPreferences(this.PREF_PANE_ID);
				return true;
			},
			() => {
				if (typeof state.window.ZoteroPane?.openPreferences !== "function") return false;
				state.window.ZoteroPane.openPreferences(this.id);
				return true;
			},
			() => {
				if (typeof state.window.ZoteroPane?.openPreferences !== "function") return false;
				state.window.ZoteroPane.openPreferences();
				return true;
			},
			() => {
				if (typeof Zotero.Utilities?.Internal?.openPreferences !== "function") return false;
				Zotero.Utilities.Internal.openPreferences(this.id);
				return true;
			}
		];
		for (let attempt of attempts) {
			try {
				if (attempt()) return;
			}
			catch (_e) {}
		}
		this.setStatus(state, "无法打开设置，请从 Zotero 插件设置页手动进入", true);
	},

	getSessionTitle(sessionData) {
		if (!sessionData) return this.DEFAULT_SESSION_TITLE;
		let base = String(sessionData.title || "").trim();
		if (base) return base;
		let number = Number(sessionData.number);
		return Number.isFinite(number) && number > 0 ? `会话 ${number}` : this.DEFAULT_SESSION_TITLE;
	},

	makeDuplicatedSessionTitle(sessionData) {
		let title = this.getSessionTitle(sessionData);
		return /副本$/.test(title) ? title : `${title} 副本`;
	},

	cloneSessionData(session) {
		let sessionData = session?.data || session || {};
		let now = new Date().toISOString();
		let cloned = JSON.parse(JSON.stringify(sessionData || {}));
		cloned.sessionID = this.makeSessionStorageKey(now);
		cloned.title = this.makeDuplicatedSessionTitle(sessionData);
		cloned.createdAt = now;
		cloned.updatedAt = now;
		cloned.version = 1;
		delete cloned.number;
		return this.normalizeSessionData(cloned);
	},

	handleMessagesCopy(state, event) {
		let selection = state.doc.defaultView?.getSelection?.() || state.doc.getSelection?.();
		if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
		let anchorRoot = selection.anchorNode?.nodeType === 1 ? selection.anchorNode : selection.anchorNode?.parentElement;
		let focusRoot = selection.focusNode?.nodeType === 1 ? selection.focusNode : selection.focusNode?.parentElement;
		if (!anchorRoot?.closest?.(".zc-markdown") && !focusRoot?.closest?.(".zc-markdown")) return;
		let range = this.normalizeRangeForCopy(selection.getRangeAt(0));
		let markdown = this.serializeMarkdownSelection(state, range, selection);
		if (!markdown) {
			let fragment = range.cloneContents();
			markdown = this.normalizeCopiedMarkdown(this.serializeFragmentToMarkdown(fragment));
		}
		if (!markdown) return;
		event.preventDefault();
		event.clipboardData?.setData("text/plain", markdown);
		event.clipboardData?.setData("text/markdown", markdown);
	},

	async handleCloneCurrentSession(state) {
		let session = state.currentSession;
		if (!session?.data.messages.length || session.revision === null || session.data.document || state.preparingTurn || this.changingSessionStorage) return;
		if (state.isSending) {
			this.setStatus(state, "生成过程中暂不允许复制会话", true);
			return;
		}
		const cloned = { data: this.cloneSessionData(session), revision: null, sessionStorageGeneration: this.sessionStorageGeneration };
		await this.saveSession(cloned);
		await this.refreshSessions(state, { targetSessionID: cloned.data.sessionID });
		this.setStatus(state, `已创建会话副本：${this.getSessionTitle(cloned.data)}`);
	},

	buildSourceList(doc, className) {
		const list = this.html(doc, "div", { className: `zc-source-list ${className}` });
		const chips = this.html(doc, "div", { className: "zc-source-chips" });
		const more = this.html(doc, "button", {
			className: "zc-btn zc-source-more", type: "button",
			hidden: "hidden", "aria-expanded": "false"
		});
		more.addEventListener("click", () => {
			more.setAttribute("aria-expanded", String(more.getAttribute("aria-expanded") !== "true"));
			this.layoutSourceList(list);
		});
		list.append(chips, more);
		return list;
	},

	layoutSourceList(list) {
		const [chips, more] = list.children;
		const count = chips.childElementCount;
		if (!count) {
			more.hidden = true;
			more.setAttribute("aria-expanded", "false");
			list.classList.remove("is-expanded");
			return;
		}
		if (!list.clientWidth) return;
		list.classList.add("is-measuring");
		for (const chip of chips.children) chip.hidden = false;
		const hasOverflow = chips.scrollWidth > chips.clientWidth;
		const expanded = hasOverflow && more.getAttribute("aria-expanded") === "true";
		more.hidden = !hasOverflow;
		more.setAttribute("aria-expanded", String(expanded));
		list.classList.remove("is-measuring");
		list.classList.toggle("is-expanded", expanded);
		if (!hasOverflow) return;
		more.title = expanded ? "收起文献列表" : "展开已折叠的文献";
		more.textContent = expanded ? "收起文献" : `还有 ${count} 条`;
		if (expanded) return;
		// Reserve space for the largest possible count before deciding which chips fit.
		const { left, right } = chips.getBoundingClientRect();
		const hiddenChips = Array.from(chips.children).filter(chip => {
			const bounds = chip.getBoundingClientRect();
			return bounds.left < left - 0.5 || bounds.right > right + 0.5;
		});
		for (const chip of hiddenChips) chip.hidden = true;
		more.textContent = `还有 ${hiddenChips.length} 条`;
	},

	renderPendingSources(state) {
		let sourceRefs = state.pendingSourceRefs || [];
		state.composerSourceChips.textContent = "";
		for (let sourceRef of sourceRefs) {
			let chip = this.html(state.doc, "div", { className: "zc-chip zc-source-jump" });
			chip.dataset.libraryId = String(sourceRef.libraryID || "");
			chip.dataset.itemKey = String(sourceRef.itemKey || "");
			chip.dataset.parentItemKey = String(sourceRef.parentItemKey || "");
			chip.appendChild(this.html(state.doc, "span", { className: "zc-chip-label", textContent: sourceRef.label || sourceRef.itemKey || sourceRef.sourceID }));
			let remove = this.html(state.doc, "button", { className: "zc-chip-remove", type: "button", textContent: "✕" });
			remove.addEventListener("click", () => this.removePendingSource(state, sourceRef.sourceID));
			chip.appendChild(remove);
			state.composerSourceChips.appendChild(chip);
		}
		this.renderReadingSourceChip?.(state);
		state.composerSources.hidden = !state.composerSourceChips.childElementCount;
		this.layoutSourceList(state.composerSources);
		this.updateSendButton(state);
		this.setComposerInputHeight(state, state.input?.offsetHeight || 96);
	},

	renderMessages(state, messages, { preserveScroll = false } = {}) {
		let previousScrollTop = preserveScroll ? state.messages.scrollTop : 0;
		state.messages.textContent = "";
		if (!messages.length) {
			state.emptyState.style.display = "";
			state.messages.classList.remove("has-messages");
			return;
		}
		state.emptyState.style.display = "none";
		state.messages.classList.add("has-messages");
		const count = state.visibleMessageCount || 40;
		if (messages.length > count) {
			const earlier = this.html(state.doc, "button", { type: "button", className: "zc-btn zc-btn-ghost zc-earlier-messages", textContent: "显示更早的消息" });
			earlier.addEventListener("click", () => {
				const oldHeight = state.messages.scrollHeight;
				const oldScroll = state.messages.scrollTop;
				state.visibleMessageCount = count + 40;
				this.renderMessages(state, state.currentSession?.data.messages || [], { preserveScroll: true });
				state.messages.scrollTop = oldScroll + state.messages.scrollHeight - oldHeight;
			});
			state.messages.appendChild(earlier);
		}
		for (let message of messages.slice(-count)) {
			state.messages.appendChild(this.buildMessageNode(state.doc, message, {
				isEditing: state.editTargetMessageID === message.messageID
			}));
		}
		for (let list of state.messages.querySelectorAll(".zc-source-list")) this.layoutSourceList(list);
		state.messages.scrollTop = preserveScroll ? previousScrollTop : state.messages.scrollHeight;
	},

	buildMessageNode(doc, message, { isEditing = false } = {}) {
		let wrap = this.html(doc, "div", { className: `zc-message ${message.error ? "zc-message-error" : (message.role === "user" ? "zc-message-user" : "zc-message-assistant")}${isEditing ? " is-editing" : ""}` });
		let top = this.html(doc, "div", { className: "zc-message-top" });
		let state = this.windows.get(doc.defaultView);
		let isRawMarkdown = state?.rawMarkdownMessageIDs?.has?.(message.messageID);
		let lastMessageID = state?.currentSession?.data?.messages?.[state.currentSession.data.messages.length - 1]?.messageID || "";
		let isLastMessage = message.messageID === lastMessageID;
		top.appendChild(this.html(doc, "div", { className: "zc-message-role", textContent: message.error ? "error" : message.role }));
		let actions = this.html(doc, "div", { className: "zc-message-actions" });
		if (!message.error && (message.role === "user" || message.role === "assistant")) {
			if (isLastMessage) {
				let deleteButton = this.html(doc, "button", { className: "zc-message-action", type: "button", textContent: "✕" });
				deleteButton.dataset.action = "delete-last-message";
				deleteButton.dataset.messageId = message.messageID;
				deleteButton.setAttribute("title", "删除最后一条消息");
				actions.appendChild(deleteButton);
			}
			let copyButton = this.html(doc, "button", { className: "zc-message-action", type: "button", textContent: "⧉" });
			copyButton.dataset.action = "copy-message";
			copyButton.dataset.messageId = message.messageID;
			copyButton.setAttribute("title", "复制原文");
			actions.appendChild(copyButton);
			let rawToggleButton = this.html(doc, "button", { className: "zc-message-action", type: "button", textContent: "<>" });
			rawToggleButton.dataset.action = "toggle-raw-markdown";
			rawToggleButton.dataset.messageId = message.messageID;
			rawToggleButton.setAttribute("title", isRawMarkdown ? "恢复渲染视图" : "显示原始 Markdown");
			rawToggleButton.setAttribute("aria-pressed", isRawMarkdown ? "true" : "false");
			rawToggleButton.classList.toggle("is-active", !!isRawMarkdown);
			actions.appendChild(rawToggleButton);
			let editButton = this.html(doc, "button", { className: "zc-message-action", type: "button", textContent: "✎" });
			editButton.dataset.action = message.role === "user" ? "edit-user" : "edit-assistant";
			editButton.dataset.messageId = message.messageID;
			editButton.setAttribute("title", message.role === "user" ? "编辑消息" : "编辑回答");
			actions.appendChild(editButton);
		}
		if (actions.childElementCount) {
			top.appendChild(actions);
		}
		wrap.appendChild(top);
		if (Array.isArray(message.sourceRefs) && message.sourceRefs.length) {
			let sources = this.buildSourceList(doc, "zc-message-sources");
			for (let sourceRef of message.sourceRefs) {
				let chip = this.html(doc, "div", { className: "zc-chip zc-source-jump" });
				chip.dataset.libraryId = String(sourceRef.libraryID || "");
				chip.dataset.itemKey = String(sourceRef.itemKey || "");
				chip.dataset.parentItemKey = String(sourceRef.parentItemKey || "");
				chip.appendChild(this.html(doc, "span", { className: "zc-chip-label", textContent: sourceRef.label || sourceRef.itemKey || sourceRef.sourceID }));
				sources.firstElementChild.appendChild(chip);
			}
			wrap.appendChild(sources);
		}
		if (message.reasoning) {
			let reasoningWrap = this.html(doc, "details", { className: "zc-message-reasoning" });
			if (message.reasoningCollapsed !== false) {
				reasoningWrap.removeAttribute("open");
			}
			else {
				reasoningWrap.setAttribute("open", "open");
			}
			reasoningWrap.appendChild(this.html(doc, "summary", { className: "zc-message-reasoning-summary", textContent: "Thought process" }));
			let reasoningBody = this.html(doc, "div", { className: `zc-message-reasoning-body zc-markdown${isRawMarkdown ? " is-raw-markdown" : ""}` });
			if (isRawMarkdown) {
				reasoningBody.textContent = message.reasoning || "";
				reasoningBody.dataset.markdownSource = message.reasoning || "";
			}
			else {
				this.setMarkdownContent(reasoningBody, message.reasoning);
			}
			reasoningWrap.appendChild(reasoningBody);
			wrap.appendChild(reasoningWrap);
		}
		let body = this.html(doc, "div", { className: `zc-message-body zc-markdown${isRawMarkdown ? " is-raw-markdown" : ""}` });
		if (isRawMarkdown) {
			body.textContent = message.error || message.content || "";
			body.dataset.markdownSource = message.error || message.content || "";
		}
		else {
			this.setMarkdownContent(body, message.error || message.content || "");
		}
		wrap.appendChild(body);
		return wrap;
	},

	ensureReasoningNode(streaming) {
		if (streaming.reasoningWrapEl && streaming.reasoningBodyEl) return;
		let reasoningWrap = this.html(streaming.node.ownerDocument, "details", {
			className: "zc-message-reasoning"
		});
		reasoningWrap.setAttribute("open", "open");
		reasoningWrap.appendChild(this.html(streaming.node.ownerDocument, "summary", {
			className: "zc-message-reasoning-summary",
			textContent: "Thought process"
		}));
		let reasoningBody = this.html(streaming.node.ownerDocument, "div", {
			className: "zc-message-reasoning-body zc-markdown",
			textContent: ""
		});
		reasoningWrap.appendChild(reasoningBody);
		streaming.node.insertBefore(reasoningWrap, streaming.bodyEl);
		streaming.reasoningWrapEl = reasoningWrap;
		streaming.reasoningBodyEl = reasoningBody;
		streaming.reasoningRender = this.createStreamingRenderState(reasoningBody);
	},

	appendStreamingAssistantMessage(state) {
		state.emptyState.style.display = "none";
		state.messages.classList.add("has-messages");
		let message = { messageID: this.makeID("assistant"), role: "assistant", content: "", reasoning: "", reasoningCollapsed: false, createdAt: new Date().toISOString() };
		let node = this.buildMessageNode(state.doc, message);
		state.messages.appendChild(node);
		let bodyEl = node.querySelector(".zc-message-body");
		bodyEl.textContent = "。";
		let tick = 0;
		let waitTimer = state.window.setInterval(() => {
			tick = (tick + 1) % 3;
			bodyEl.textContent = "。".repeat(tick + 1);
		}, 400);
		return {
			message,
			node,
			bodyEl,
			contentRender: this.createStreamingRenderState(bodyEl),
			reasoningWrapEl: node.querySelector(".zc-message-reasoning"),
			reasoningBodyEl: node.querySelector(".zc-message-reasoning-body"),
			reasoningRender: node.querySelector(".zc-message-reasoning-body") ? this.createStreamingRenderState(node.querySelector(".zc-message-reasoning-body")) : null,
			stopWaiting: () => {
				if (waitTimer) {
					state.window.clearInterval(waitTimer);
					waitTimer = null;
				}
			}
		};
	},

	async handleNewChat(state) {
		if (state.isSending || state.preparingTurn || this.changingSessionStorage || state.sessionMode === "reading" || state.sessionMode === "manager") return;
		state.sessionSelection = null;
		state.currentSession = null;
		state.independentSessionID = null;
		this.resetSessionComposer(state);
		this.renderCurrentSession(state);
	},

	canAcceptDrop(window, event, options = {}) {
		return this.extractDroppedItems(window, event, options).length > 0;
	},

	extractDroppedItems(window, event, { allowSelectionFallback = false } = {}) {
		let dt = event?.dataTransfer;
		if (!dt) return [];
		let items = [];
		let seen = new Set();
		for (let typeName of ["application/x-zotero-item", "zotero/item", "text/x-zotero-item", "text/x-zotero-items"]) {
			try {
				let raw = dt.getData(typeName);
				if (!raw) continue;
				for (let match of raw.matchAll(/\d+/g)) {
					let id = parseInt(match[0], 10);
					if (!Number.isFinite(id) || seen.has(id)) continue;
					let item = Zotero.Items.get(id);
					if (item) {
						seen.add(id);
						items.push(item);
					}
				}
			}
			catch (_e) {}
		}
		if (items.length) return items;
		if (allowSelectionFallback) {
			try {
				if (dt.mozSourceNode?.ownerDocument === window.document) {
					return window.ZoteroPane?.getSelectedItems?.() || [];
				}
			}
			catch (_e) {}
		}
		return [];
	},

	async handleDrop(state, event) {
		await this.addPendingItemsToComposer(state, this.extractDroppedItems(state.window, event, { allowSelectionFallback: true }));
	},

	async addPendingItemsToComposer(state, items, regularItemMode = this.getConversationRuntimeConfig(state).regularItemContextMode) {
		if (!items.length) return;
		let addedCount = 0;
		let skipped = [];
		for (let item of items) {
			let pending = this.getPendingDocumentSource(item, regularItemMode);
			let result = pending ? { ok: true, sourceRef: pending }
				: await this.resolveContextSource(item, state.window).catch((e) => ({ ok: false, reason: e.message || String(e) }));
			if (!result?.ok) {
				skipped.push(result?.reason || "无法解析该条目");
				continue;
			}
			const sourceID = this.getComposerSourceID(result.sourceRef);
			if (state.pendingSourceRefs.some((entry) => this.getComposerSourceID(entry) === sourceID)) {
				continue;
			}
			state.pendingSourceRefs.push(result.sourceRef);
			addedCount += 1;
		}
		this.renderPendingSources(state);
		let parts = [];
		if (addedCount) parts.push(`已添加 ${addedCount} 个上下文`);
		if (skipped.length) parts.push(`跳过 ${skipped.length} 个：${skipped[0]}`);
		this.setStatus(state, parts.join("；") || "没有可添加的上下文", skipped.length > 0 && !addedCount);
	},

	getComposerSourceID(source) {
		return String(source.sourceID || "").replace(/:regular-markdown$/, ":regular-pdf");
	},

	getPendingDocumentSource(item, regularItemMode) {
		const regular = item?.isRegularItem?.();
		const pdf = item?.isPDFAttachment?.();
		if (!regular && !pdf) return null;
		const parent = regular ? item : item.parentItemID ? Zotero.Items.get(item.parentItemID) : null;
		const mode = regular ? this.normalizeRegularItemContextMode(regularItemMode) : "pdf";
		const kind = regular ? mode === "summary" ? "regular-summary" : "regular-pdf" : "pdf";
		return {
			sourceID: `${item.libraryID}:${item.key}:${kind}`,
			libraryID: item.libraryID,
			itemKey: item.key,
			parentItemKey: parent?.key || null,
			label: this.getItemLabel(parent || item),
			pendingResolution: mode
		};
	},

	async resolvePendingDocumentSource(source, window, mineruConfirmation) {
		try {
			const item = Zotero.Items.getByLibraryAndKey(source.libraryID, source.itemKey);
			if (!item || item.deleted) return { ok: false, reason: "原条目不可用" };
			return await this.resolveContextSource(item, window, mineruConfirmation, source.pendingResolution);
		}
		catch (error) {
			return { ok: false, reason: error.message || String(error) };
		}
	},

	async resolvePendingChatSources(state, messages, mineruConfirmation) {
		const pending = this.getChatMessageHistory(messages).filter(message => message.sourceRefs?.some(source => source.pendingResolution));
		if (!pending.length) return null;
		this.setStatus(state, "正在准备文献上下文...");
		const updated = [...messages];
		const resolved = new Map();
		const skipped = new Set();
		let from = messages.length;
		for (const message of pending) {
			const sources = new Map();
			for (const source of message.sourceRefs) {
				if (mineruConfirmation.isCanceled()) return null;
				const sourceID = this.getComposerSourceID(source);
				if (!source.pendingResolution) {
					sources.set(sourceID, source);
					continue;
				}
				if (!resolved.has(sourceID)) {
					resolved.set(sourceID, await this.resolvePendingDocumentSource(source, state.window, mineruConfirmation));
				}
				const result = resolved.get(sourceID);
				if (result.ok) sources.set(sourceID, result.sourceRef);
				else skipped.add(`${source.label}：${result.reason}`);
			}
			const position = messages.indexOf(message);
			updated[position] = { ...message, sourceRefs: [...sources.values()] };
			from = Math.min(from, position);
		}
		if (skipped.size) state.requestContextNotice = `（跳过 ${skipped.size} 个上下文：${skipped.values().next().value}）`;
		return { messages: updated, from };
	},

	normalizeItemsToParentRegularItems(items) {
		let parents = [];
		let seenParentIDs = new Set();
		for (let item of items || []) {
			let parentItem = null;
			if (item?.isRegularItem?.()) {
				parentItem = item;
			}
			else if (item?.isAttachment?.() || item?.isNote?.()) {
				let parentID = item.parentItemID || item.parentID || null;
				parentItem = parentID ? Zotero.Items.get(parentID) : null;
			}
			if (!parentItem?.isRegularItem?.()) continue;
			if (seenParentIDs.has(parentItem.id)) continue;
			seenParentIDs.add(parentItem.id);
			parents.push(parentItem);
		}
		return parents;
	},

	async addPendingSummariesToComposer(state, items) {
		let parentItems = this.normalizeItemsToParentRegularItems(items);
		if (!parentItems.length) {
			this.setStatus(state, "多选中没有可总结的文献条目", true);
			return;
		}
		await this.addPendingItemsToComposer(state, parentItems, "summary");
	},

	removePendingSource(state, sourceID) {
		state.pendingSourceRefs = (state.pendingSourceRefs || []).filter((entry) => entry.sourceID !== sourceID);
		this.renderPendingSources(state);
		this.setStatus(state, "已移除上下文");
	},

	getEditTargetMessage(state) {
		let session = state.currentSession;
		if (!session || !state.editTargetMessageID) return null;
		let index = this.findMessageIndex(session.data.messages, state.editTargetMessageID);
		if (index < 0) return null;
		return {
			session,
			index,
			message: session.data.messages[index]
		};
	},

	async saveEditedMessage(state) {
		let editTarget = this.getEditTargetMessage(state);
		if (!editTarget) return;
		let nextContent = String(state.input.value || "").trim();
		if (!nextContent) {
			this.setStatus(state, "消息内容不能为空", true);
			return;
		}
		let updatedMessage = {
			...editTarget.message,
			content: nextContent,
			editedAt: new Date().toISOString()
		};
		if (updatedMessage.role === "user") {
			updatedMessage.sourceRefs = (state.pendingSourceRefs || []).map((entry) => ({ ...entry }));
		}
		editTarget.session.data.messages[editTarget.index] = updatedMessage;
		editTarget.session.data.updatedAt = new Date().toISOString();
		await this.saveSession(editTarget.session, { from: editTarget.index, to: editTarget.index + 1 });
		let sessionID = editTarget.session.data.sessionID;
		this.cancelEdit(state);
		await this.refreshSessions(state, { targetSessionID: sessionID });
		this.setStatus(state, updatedMessage.role === "assistant" ? "已保存回答修改" : "已保存消息修改");
	},

	async handleSend(state) {
		if (state.isSending || state.preparingTurn || state.readingLoad || this.changingSessionStorage || state.sessionMode === "manager") return;
		if (state.sessionMode === "independent" && (state.sessionLoad || state.sessionReading)) return;
		if (state.editTargetMessageID) {
			await this.saveEditedMessage(state);
			return;
		}
		let prompt = String(state.input.value || "").trim();
		if (!prompt) return;
		if (state.sessionMode === "reading" && !state.readingDocument) return;
		let session;
		let pendingSources;
		let mineruConfirmation = { fromChat: true };
		state.preparingTurn = true;
		this.updateSendButton(state);
		try {
			pendingSources = (state.pendingSourceRefs || []).map(entry => ({ ...entry }));
			if (state.sessionMode === "reading") pendingSources = await this.withReadingSource(state, pendingSources, mineruConfirmation);
			if (state.disposed) return;
			session = state.currentSession;
			if (!session && state.readingDocument) session = await this.loadReadingSession(state.readingDocument);
			session ||= this.createSession(state.readingDocument);
		}
		finally {
			state.preparingTurn = false;
			this.updateSendButton(state);
		}
		if (state.disposed) return;
		state.currentSession = session;
		let userMessage = {
			messageID: state.editTargetMessageID || this.makeID("user"),
			role: "user",
			content: prompt,
			sourceRefs: pendingSources,
			createdAt: new Date().toISOString(),
			editedAt: state.editTargetMessageID ? new Date().toISOString() : undefined
		};
		let replaceFromMessageID = state.editTargetMessageID;
		state.pendingSourceRefs = [];
		state.editTargetMessageID = null;
		this.renderPendingSources(state);
		state.input.value = "";
		await this.runUserTurn(state, {
			session,
			userMessage,
			mineruConfirmation,
			replaceFromMessageID,
			regenerateExistingUser: !!replaceFromMessageID
		});
	},

	async handleRegenerate(state) {
		if (state.isSending || state.preparingTurn || this.changingSessionStorage) return;
		if (!state.editTargetMessageID || state.editTargetRole !== "user") return;
		let prompt = String(state.input.value || "").trim();
		if (!prompt) return;
		let session = state.currentSession;
		if (!session) return;
		let pendingSources = (state.pendingSourceRefs || []).map((entry) => ({ ...entry }));
		let userMessage = {
			messageID: state.editTargetMessageID,
			role: "user",
			content: prompt,
			sourceRefs: pendingSources,
			createdAt: new Date().toISOString(),
			editedAt: new Date().toISOString()
		};
		let replaceFromMessageID = state.editTargetMessageID;
		state.pendingSourceRefs = [];
		state.editTargetMessageID = null;
		state.editTargetRole = null;
		this.renderPendingSources(state);
		state.input.value = "";
		await this.runUserTurn(state, {
			session,
			userMessage,
			replaceFromMessageID,
			regenerateExistingUser: true
		});
	},

	makeSessionTitle(prompt) {
		let text = String(prompt || "").replace(/\s+/g, " ").trim();
		return !text ? this.DEFAULT_SESSION_TITLE : (text.length > 50 ? text.slice(0, 50) + "…" : text);
	},

	buildAutoTitleMessages(userPrompt, sourceRefs = []) {
		let firstUser = String(userPrompt || "").trim();
		let sourceNames = Array.from(new Set((sourceRefs || []).map((entry) => String(entry?.label || "").trim()).filter(Boolean)));
		let sourceBlock = sourceNames.length ? `Context source titles:\n- ${sourceNames.join("\n- ")}\n\n` : "";
		return [
			{
				role: "system",
				content: "You generate concise chat titles for Zotero conversations. Use the conversation language. Return only the title text, with no quotes, labels, markdown, or explanation. Keep it short and specific."
			},
			{
				role: "user",
				content: `${sourceBlock}First user message:\n${firstUser}\n\nGenerate one concise title for this conversation.`
			}
		];
	},

	normalizeGeneratedSessionTitle(rawTitle, fallbackPrompt = "") {
		let text = String(rawTitle || "").replace(/\r\n?/g, "\n").trim();
		if (text.startsWith("```")) {
			text = text.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "").trim();
		}
		text = text.split("\n").map((line) => line.trim()).filter(Boolean)[0] || "";
		text = text
			.replace(/^#+\s*/, "")
			.replace(/^[-*]\s+/, "")
			.replace(/^(title|标题)\s*[:：]\s*/i, "")
			.replace(/^["'“”‘’]+/, "")
			.replace(/["'“”‘’]+$/, "")
			.replace(/\s+/g, " ")
			.trim();
		return text ? this.makeSessionTitle(text) : this.makeSessionTitle(fallbackPrompt);
	},

	async generateSessionTitle({ userPrompt, sourceRefs = [], signal = null }) {
		let llm = this.getTitleLLMSettings();
		let title = await this.requestMessagesCompletion({
			llm,
			messages: this.buildAutoTitleMessages(userPrompt, sourceRefs),
			signal,
			allowStream: false
		});
		return this.normalizeGeneratedSessionTitle(title, userPrompt);
	},

	async handleRenameCurrentSession(state) {
		let session = state.currentSession;
		if (!session || session.revision === null || session.data.document || state.preparingTurn || this.changingSessionStorage) return;
		if (state.isSending) {
			this.setStatus(state, "生成过程中暂不允许重命名会话", true);
			return;
		}
		let nextTitle = state.window.prompt("输入新的会话标题", this.getSessionTitle(session.data));
		if (nextTitle === null) return;
		nextTitle = String(nextTitle || "").trim();
		session.data.title = nextTitle;
		session.data.updatedAt = new Date().toISOString();
		await this.saveSession(session);
		await this.refreshSessions(state, { targetSessionID: session.data.sessionID });
		this.setStatus(state, "已重命名会话");
	},

	async handleDeleteCurrentSession(state) {
		let session = state.currentSession;
		if (!session || session.revision === null || state.preparingTurn || this.changingSessionStorage) return;
		if (state.isSending) {
			this.setStatus(state, "生成过程中暂不允许删除会话", true);
			return;
		}
		let title = this.getSessionTitle(session.data);
		let confirmed = state.window.confirm(`确定删除会话“${title}”吗？此操作不可撤销。`);
		if (!confirmed) return;
		let deletedSessionID = session.data.sessionID;
		let nextSessionID = (state.sessions || []).find((entry) => entry.data.sessionID !== deletedSessionID)?.data?.sessionID || null;
		await this.deleteStoredSession(session);
		state.currentSession = null;
		state.pendingSourceRefs = [];
		state.editTargetMessageID = null;
		state.editTargetRole = null;
		state.input.value = "";
		this.renderPendingSources(state);
		if (state.sessionMode === "reading") await this.showReadingDocument(state, state.readingDocument);
		else await this.refreshSessions(state, { targetSessionID: nextSessionID });
		this.setStatus(state, `已删除会话：${title}`);
	},

	findMessageIndex(messages, messageID) {
		return (messages || []).findIndex((entry) => entry.messageID === messageID);
	},

	findPreviousUserMessage(messages, assistantMessageID) {
		let index = this.findMessageIndex(messages, assistantMessageID);
		if (index < 0) return null;
		for (let i = index - 1; i >= 0; i--) {
			if (messages[i]?.role === "user") return messages[i];
		}
		return null;
	},

	getMessageRawText(message) {
		return String(message?.error || message?.content || "");
	},

	toggleMessageRawMarkdown(state, messageID) {
		if (!state?.rawMarkdownMessageIDs) {
			state.rawMarkdownMessageIDs = new Set();
		}
		if (state.rawMarkdownMessageIDs.has(messageID)) {
			state.rawMarkdownMessageIDs.delete(messageID);
		}
		else {
			state.rawMarkdownMessageIDs.add(messageID);
		}
		this.renderMessages(state, state.currentSession?.data?.messages || [], { preserveScroll: true });
	},

	async handleMessageAction(state, action, messageID) {
		let session = state.currentSession;
		if (!session) return;
		if (action === "delete-last-message") {
			await this.deleteLastMessage(state, messageID);
			return;
		}
		if (action === "copy-message" || action === "toggle-raw-markdown") {
			let index = this.findMessageIndex(session.data.messages, messageID);
			if (index < 0) return;
			let message = session.data.messages[index];
			if (action === "copy-message") {
				let text = this.getMessageRawText(message);
				if (!text) return;
				let copied = this.writeMarkdownToClipboard?.(text) || false;
				this.setStatus(state, copied ? "已复制原文" : "复制失败", !copied);
				return;
			}
			this.toggleMessageRawMarkdown(state, messageID);
			this.setStatus(state, state.rawMarkdownMessageIDs?.has?.(messageID) ? "已切换到原始 Markdown 视图" : "已恢复渲染视图");
			return;
		}
		if (action === "edit-user" || action === "edit-assistant") {
			let index = this.findMessageIndex(session.data.messages, messageID);
			if (index < 0) return;
			let message = session.data.messages[index];
			state.input.value = message.content || "";
			state.pendingSourceRefs = action === "edit-user" ? (message.sourceRefs || []).map((entry) => ({ ...entry })) : [];
			state.editTargetMessageID = messageID;
			state.editTargetRole = message.role || null;
			this.renderPendingSources(state);
			this.renderMessages(state, session.data.messages || []);
			this.inputFocus(state);
			this.setStatus(state, action === "edit-assistant" ? "已载入回答，修改后点击 Save" : "已载入该轮消息，可点击 Save 或 Regenerate");
		}
	},

	async deleteLastMessage(state, messageID) {
		let session = state.currentSession;
		if (!session) return;
		if (state.isSending) {
			this.setStatus(state, "生成过程中暂不允许删除最后一条消息", true);
			return;
		}
		let messages = Array.isArray(session.data.messages) ? session.data.messages : [];
		let lastMessage = messages[messages.length - 1] || null;
		if (!lastMessage || lastMessage.messageID !== messageID) {
			this.setStatus(state, "只能删除当前会话的最后一条消息", true);
			return;
		}
		let confirmed = state.window?.confirm?.(messages.length === 1 ? "确定删除这条消息及空白会话吗？" : "确定删除最后一条消息吗？");
		if (!confirmed) return;
		if (messages.length === 1) {
			if (session.revision !== null) await this.deleteStoredSession(session);
			state.sessions = (state.sessions || []).filter(entry => entry.data.sessionID !== session.data.sessionID);
			if (state.currentSession !== session) {
				if (!state.disposed) this.renderSessionMenu(state);
				return;
			}
			if (state.sessionMode === "reading") await this.showReadingDocument(state, state.readingDocument);
			else await this.handleNewChat(state);
			this.setStatus(state, "已删除最后一条消息和空白会话");
			return;
		}
		session.data.messages = messages.slice(0, -1);
		session.data.updatedAt = new Date().toISOString();
		state.rawMarkdownMessageIDs?.delete?.(messageID);
		if (state.editTargetMessageID === messageID) {
			this.cancelEdit(state);
		}
		await this.saveSession(session, { from: session.data.messages.length });
		await this.refreshSessions(state, { targetSessionID: session.data.sessionID });
		this.setStatus(state, "已删除最后一条消息");
	},

	async runUserTurn(state, { session, userMessage, replaceFromMessageID = null, mineruConfirmation = { fromChat: true } }) {
		let requestID = this.makeID("request");
		let AbortCtor = typeof AbortController !== "undefined" ? AbortController : state.window?.AbortController;
		let controller = AbortCtor ? new AbortCtor() : null;
		let active = { requestID, session, streaming: null, finalized: false, stopped: false };
		let streaming = null;
		let titleTask = null;
		let fallbackTitle = "";
		let initialSaved = false;
		let replyAdded = false;
		let phase = "保存会话";
		state.isSending = true;
		state.requestAbortController = controller;
		state.stopRequested = false;
		state.currentStreamReader = null;
		state.activeRequestID = requestID;
		state.currentStreaming = active;
		const isCanceled = () => active.finalized || state.activeRequestID !== requestID || state.stopRequested || state.disposed;
		mineruConfirmation.isCanceled = isCanceled;
		state.requestContextNotice = "";
		state.sendButton.disabled = true;
		state.input.disabled = true;
		try {
			this.updateSendButton(state);
			let messages = Array.isArray(session.data.messages) ? [...session.data.messages] : [];
			if (replaceFromMessageID) {
				let replaceIndex = this.findMessageIndex(messages, replaceFromMessageID);
				if (replaceIndex >= 0) {
					let replaceMessage = messages[replaceIndex];
					if (replaceMessage.role === "assistant") {
						let previousUser = this.findPreviousUserMessage(messages, replaceFromMessageID);
						let previousUserIndex = previousUser ? this.findMessageIndex(messages, previousUser.messageID) : replaceIndex;
						messages = messages.slice(0, Math.max(previousUserIndex, 0));
					}
					else {
						messages = messages.slice(0, replaceIndex);
					}
				}
			}
			let shouldAutoTitle = (
				userMessage.role === "user"
				&& !replaceFromMessageID
				&& !session.data.autoTitleLocked
				&& !messages.some((entry) => entry?.role === "user")
			);
			const changedPosition = messages.length;
			messages.push(userMessage);
			session.data.messages = messages;
			if (shouldAutoTitle) {
				fallbackTitle = this.makeSessionTitle(userMessage.content || "");
				session.data.title = fallbackTitle;
				session.data.autoTitleLocked = true;
			}
			session.data.updatedAt = new Date().toISOString();
			this.renderCurrentSession(state);
			await this.saveSession(session, { from: changedPosition });
			initialSaved = true;
			this.rememberIndependentSession(state, session);
			if (isCanceled()) return;
			phase = "准备文献上下文";
			const prepared = await this.resolvePendingChatSources(state, messages, mineruConfirmation);
			if (isCanceled()) return;
			if (prepared) {
				session.data.messages = prepared.messages;
				await this.saveSession(session, { from: prepared.from });
				if (isCanceled()) return;
				this.renderCurrentSession(state);
			}

			streaming = this.appendStreamingAssistantMessage(state);
			active.streaming = streaming;
			if (shouldAutoTitle) {
				// Only the title result runs in parallel. Its save waits until this turn has finished.
				titleTask = this.generateSessionTitle({
					userPrompt: userMessage.content || "",
					sourceRefs: session.data.messages[changedPosition].sourceRefs || [],
					signal: controller?.signal || null
				}).catch((error) => {
					if (error?.name !== "AbortError") this.log(`Auto title generation failed: ${error}`);
					return null;
				});
			}
			phase = "请求模型";
			this.setStatus(state, "正在请求模型...");
			let reply = await this.requestChatCompletion({
				session: session.data,
				signal: controller?.signal,
				state,
				mineruConfirmation,
				onReader: (reader) => {
					if (active.finalized || state.activeRequestID !== requestID) {
						Promise.resolve(reader?.cancel?.()).catch((e) => this.log(`Stream cancellation failed: ${e}`));
						return;
					}
					state.currentStreamReader = reader || null;
				},
				onDelta: ({ type, text }) => {
					if (state.stopRequested || state.activeRequestID !== requestID) return;
					if (type === "reasoning") {
						streaming.stopWaiting();
						this.ensureReasoningNode(streaming);
						streaming.message.reasoning += text;
						this.updateStreamingText(state, streaming.reasoningRender, streaming.message.reasoning);
						if (!streaming.message.content) {
							this.finalizeStreamingText(state, streaming.contentRender, "");
						}
						return;
					}
					streaming.stopWaiting();
					streaming.message.content += text;
					streaming.message.reasoningCollapsed = true;
					if (streaming.reasoningWrapEl) {
						streaming.reasoningWrapEl.removeAttribute("open");
					}
					this.updateStreamingText(state, streaming.contentRender, streaming.message.content || "。。。");
				}
			});
			if (state.activeRequestID !== requestID || state.stopRequested) {
				return;
			}
			streaming.stopWaiting();
			streaming.message.content = reply;
			this.finalizeStreamingText(state, streaming.contentRender, reply, { forceScroll: true });
			if (streaming.reasoningRender) {
				this.finalizeStreamingText(state, streaming.reasoningRender, streaming.message.reasoning || "");
			}
			session.data.messages.push(streaming.message);
			replyAdded = true;
			session.data.updatedAt = new Date().toISOString();
			phase = "保存回答";
			await this.saveSession(session, { from: session.data.messages.length - 1 });
			if (active.finalized || state.activeRequestID !== requestID) return;
			phase = "刷新会话";
			await this.refreshSessions(state, { targetSessionID: session.data.sessionID, requestID });
			if (!active.finalized && state.activeRequestID === requestID) {
				this.setStatus(state, "已完成" + state.requestContextNotice);
			}
		}
		catch (e) {
			if (active.finalized || state.activeRequestID !== requestID || state.stopRequested) {
				return;
			}
			streaming?.stopWaiting?.();
			this.cancelStreamingRender(state, streaming?.contentRender);
			this.cancelStreamingRender(state, streaming?.reasoningRender);
			streaming?.node?.remove();
			if (e?.name === "AbortError") {
				await this.finalizeStoppedRequest(state);
				return;
			}
			Zotero.logError(e);
			let failure = `${phase}失败：${e.message || e}`;
			if (initialSaved && !replyAdded) {
				const changedPosition = session.data.messages.length;
				if (streaming?.message && (streaming.message.content || streaming.message.reasoning)) {
					session.data.messages.push(streaming.message);
				}
				session.data.messages.push({
					messageID: this.makeID("assistant-error"),
					role: "assistant",
					content: "",
					error: e.message || String(e),
					createdAt: new Date().toISOString()
				});
				session.data.updatedAt = new Date().toISOString();
				try {
					await this.saveSession(session, { from: changedPosition });
				}
				catch (saveError) {
					Zotero.logError(saveError);
					failure += `；保存会话失败：${saveError.message || saveError}`;
				}
			}
			this.renderCurrentSession(state);
			this.setStatus(state, failure, true);
		}
		finally {
			if (active.finalizingPromise) {
				await active.finalizingPromise.catch(() => {});
			}
			else {
				this.finishUserTurn(state, active);
			}
			if (titleTask) {
				titleTask.then((title) => {
					if (!title || active.stopped || state.disposed) return;
					return this.applyGeneratedSessionTitle(state, session, userMessage.messageID, fallbackTitle, title);
				}).catch((error) => this.log(`Auto title save failed: ${error}`));
			}
		}
	},

	async applyGeneratedSessionTitle(state, session, firstMessageID, fallbackTitle, title) {
		return this.queueSessionSave(session, async () => {
			if (session.deleted || state.disposed || this.changingSessionStorage || session.sessionStorageGeneration !== this.sessionStorageGeneration) return;
			let sessionID = session.data.sessionID;
			let liveSessions = () => [session, state.currentSession, ...(state.sessions || [])]
				.filter((entry) => entry?.data?.sessionID === sessionID);
			if (liveSessions().some((entry) => entry.data.title !== fallbackTitle)) return;
			// Reload before patching only the title, so a later turn cannot be overwritten.
			let latest = await this.loadStoredSession(sessionID, true);
			if (!latest || latest.data.title !== fallbackTitle
				|| latest.data.messages.find((entry) => entry.role === "user")?.messageID !== firstMessageID) return;
			if (session.deleted || state.disposed || this.changingSessionStorage
				|| session.sessionStorageGeneration !== this.sessionStorageGeneration
				|| liveSessions().some((entry) => entry.data.title !== fallbackTitle)) return;
			const revision = latest.revision;
			latest.data.title = title;
			await this.writeSession(latest);
			for (let entry of liveSessions()) {
				if (entry.data.title === fallbackTitle) entry.data.title = title;
				if (entry.revision === revision) entry.revision = latest.revision;
			}
			if (state.currentSession?.data?.sessionID === sessionID && state.currentSession.data.title === title && !state.disposed) {
				this.renderSessionMenu(state);
			}
		});
	},

	getLLMSettingsForProfile(profileID = "") {
		let profile = profileID ? this.getLLMProfiles().find((entry) => entry.id === profileID) : null;
		if (!profile) {
			profile = this.getActiveLLMProfile();
		}
		return {
			apiBaseURL: String(profile?.provider?.apiBaseURL || "").trim().replace(/\/+$/, ""),
			apiKey: String(profile?.provider?.apiKey || "").trim().replace(/^Bearer\s+/i, ""),
			model: String(profile?.model || "").trim(),
			requestJSON: String(profile?.requestJSON || "").trim(),
			profileID: profile?.id || "",
			profileName: profile?.name || "",
			providerID: profile?.provider?.id || profile?.providerID || "",
			providerName: profile?.provider?.name || "",
			chatPath: String(profile?.provider?.chatPath || "/chat/completions").trim() || "/chat/completions"
		};
	},

	getLLMSettings() {
		return this.getLLMSettingsForProfile(this.getActiveLLMProfileID());
	},

	getStoredTitleLLMProfileID() {
		return String(Zotero.Prefs.get(this.PREF_BRANCH + "titleLLMProfileID", true) || "").trim();
	},

	resolveTitleLLMProfileID() {
		let storedID = this.getStoredTitleLLMProfileID();
		if (!storedID) return this.getActiveLLMProfileID();
		let matched = this.getLLMProfiles().find((profile) => profile.id === storedID);
		if (matched) return matched.id;
		this.setStringPref("titleLLMProfileID", "");
		return this.getActiveLLMProfileID();
	},

	getTitleLLMSettings() {
		return this.getLLMSettingsForProfile(this.resolveTitleLLMProfileID());
	},

	getLegacyLLMSettings() {
		return {
			apiBaseURL: String(Zotero.Prefs.get(this.PREF_BRANCH + "llmApiBaseURL", true) || "").trim().replace(/\/+$/, ""),
			apiKey: String(Zotero.Prefs.get(this.PREF_BRANCH + "llmApiKey", true) || "").trim().replace(/^Bearer\s+/i, ""),
			model: String(Zotero.Prefs.get(this.PREF_BRANCH + "llmModel", true) || "").trim(),
			requestJSON: String(Zotero.Prefs.get(this.PREF_BRANCH + "llmRequestJSON", true) || "").trim()
		};
	},

	readJSONPrefArray(name) {
		let raw = String(Zotero.Prefs.get(this.PREF_BRANCH + name, true) || "").trim();
		if (!raw) return [];
		try {
			let parsed = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed : [];
		}
		catch (e) {
			this.log(`Invalid ${name}: ${e}`);
			return [];
		}
	},

	inferProviderName(apiBaseURL, fallback = "") {
		let normalizedURL = String(apiBaseURL || "").trim();
		if (normalizedURL) {
			try {
				let host = new URL(normalizedURL).hostname.replace(/^www\./i, "");
				let known = [
					["api.openai.com", "OpenAI"],
					["openrouter.ai", "OpenRouter"],
					["api.deepseek.com", "DeepSeek"],
					["generativelanguage.googleapis.com", "Google AI"],
					["api.anthropic.com", "Anthropic"],
					["dashscope.aliyuncs.com", "DashScope"],
					["api.moonshot.cn", "Moonshot"],
					["api.siliconflow.cn", "SiliconFlow"],
					["ark.cn-beijing.volces.com", "Volcengine Ark"]
				];
				for (let [domain, label] of known) {
					if (host === domain) return label;
				}
				return host;
			}
			catch (_e) {}
		}
		return String(fallback || "供应商").trim() || "供应商";
	},

	makeLLMProviderID() {
		return `provider-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	},

	makeLLMModelID() {
		return `model-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	},

	normalizeLLMProvider(provider, index = 0) {
		if (!provider || typeof provider !== "object") return null;
		let id = String(provider.id || `provider-${index + 1}`).trim() || `provider-${index + 1}`;
		let apiBaseURL = String(provider.apiBaseURL || "").trim().replace(/\/+$/, "");
		let fallbackName = provider.name || this.inferProviderName(apiBaseURL, `供应商 ${index + 1}`);
		return {
			id,
			name: String(fallbackName || "").trim() || `供应商 ${index + 1}`,
			apiBaseURL,
			apiKey: String(provider.apiKey || "").trim().replace(/^Bearer\s+/i, ""),
			modelsPath: String(provider.modelsPath || "/models").trim() || "/models",
			chatPath: String(provider.chatPath || "/chat/completions").trim() || "/chat/completions"
		};
	},

	getLLMProfiles() {
		let { providers, profiles } = this.ensureLLMConfigStore();
		let providersByID = new Map(providers.map((provider) => [provider.id, provider]));
		return profiles.map((profile) => ({
			...profile,
			provider: providersByID.get(profile.providerID) || null
		}));
	},

	normalizeLLMProfile(profile, index = 0) {
		if (!profile || typeof profile !== "object") return null;
		let id = String(profile.id || `model-${index + 1}`).trim();
		if (!id) id = `model-${index + 1}`;
		return {
			id,
			providerID: String(profile.providerID || "").trim(),
			name: String(profile.name || profile.model || `模型 ${index + 1}`).trim(),
			model: String(profile.model || "").trim(),
			requestJSON: String(profile.requestJSON || "").trim()
		};
	},

	makeSystemPromptID() {
		return `prompt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	},

	normalizeSystemPrompt(prompt, index = 0) {
		if (!prompt || typeof prompt !== "object") return null;
		let id = String(prompt.id || `prompt-${index + 1}`).trim() || `prompt-${index + 1}`;
		let content = String(prompt.content || "").trim();
		return {
			id,
			name: String(prompt.name || `提示词 ${index + 1}`).trim() || `提示词 ${index + 1}`,
			content: content || this.DEFAULT_SYSTEM_PROMPT_CONTENT
		};
	},

	migrateLegacyLLMConfig(rawProviders = [], rawProfiles = []) {
		let providers = (rawProviders || []).map((provider, index) => this.normalizeLLMProvider(provider, index)).filter(Boolean);
		let profiles = [];
		let providersByLegacyKey = new Map();
		let getOrCreateProvider = (entry, index) => {
			if (String(entry.providerID || "").trim()) {
				let existing = providers.find((provider) => provider.id === entry.providerID);
				if (existing) return existing;
			}
			let apiBaseURL = String(entry.apiBaseURL || "").trim().replace(/\/+$/, "");
			let apiKey = String(entry.apiKey || "").trim().replace(/^Bearer\s+/i, "");
			let legacyKey = `${apiBaseURL}\n${apiKey}`;
			let existing = providersByLegacyKey.get(legacyKey);
			if (existing) return existing;
			let provider = this.normalizeLLMProvider({
				id: this.makeLLMProviderID(),
				name: this.inferProviderName(apiBaseURL, entry.providerName || entry.name || `供应商 ${providers.length + 1}`),
				apiBaseURL,
				apiKey,
				modelsPath: String(entry.modelsPath || "/models").trim() || "/models",
				chatPath: String(entry.chatPath || "/chat/completions").trim() || "/chat/completions"
			}, index);
			if (!provider) return null;
			providers.push(provider);
			providersByLegacyKey.set(legacyKey, provider);
			return provider;
		};
		let entries = Array.isArray(rawProfiles) ? rawProfiles : [];
		for (let [index, entry] of entries.entries()) {
			if (!entry || typeof entry !== "object") continue;
			let isNewShape = String(entry.providerID || "").trim() && !("apiBaseURL" in entry) && !("apiKey" in entry);
			if (isNewShape) {
				let normalized = this.normalizeLLMProfile(entry, profiles.length);
				if (normalized) profiles.push(normalized);
				continue;
			}
			let provider = getOrCreateProvider(entry, index);
			if (!provider) continue;
			let normalized = this.normalizeLLMProfile({
				id: String(entry.id || "").trim() || this.makeLLMModelID(),
				providerID: provider.id,
				name: String(entry.name || entry.model || `模型 ${profiles.length + 1}`).trim(),
				model: String(entry.model || "").trim(),
				requestJSON: String(entry.requestJSON || "").trim()
			}, profiles.length);
			if (normalized) profiles.push(normalized);
		}
		if (!providers.length || !profiles.length) {
			let legacy = this.getLegacyLLMSettings();
			let provider = this.normalizeLLMProvider({
				id: "default-provider",
				name: this.inferProviderName(legacy.apiBaseURL, "Default Provider"),
				apiBaseURL: legacy.apiBaseURL,
				apiKey: legacy.apiKey
			}, 0);
			let profile = this.normalizeLLMProfile({
				id: "default-model",
				providerID: provider.id,
				name: legacy.model || "Default Model",
				model: legacy.model,
				requestJSON: legacy.requestJSON
			}, 0);
			providers = [provider];
			profiles = [profile];
		}
		return { providers, profiles };
	},

	ensureLLMConfigStore() {
		let rawProviders = this.readJSONPrefArray("llmProvidersJSON");
		let rawProfiles = this.readJSONPrefArray("llmProfilesJSON");
		let providers = rawProviders.map((provider, index) => this.normalizeLLMProvider(provider, index)).filter(Boolean);
		let profiles = rawProfiles.map((profile, index) => this.normalizeLLMProfile(profile, index)).filter(Boolean);
		let providerIDs = new Set(providers.map((provider) => provider.id));
		let needsMigration = !providers.length
			|| !profiles.length
			|| rawProfiles.some((entry) => entry && typeof entry === "object" && (!String(entry.providerID || "").trim() || "apiBaseURL" in entry || "apiKey" in entry))
			|| profiles.some((profile) => !providerIDs.has(profile.providerID));
		if (needsMigration) {
			let migrated = this.migrateLegacyLLMConfig(rawProviders, rawProfiles);
			providers = migrated.providers;
			profiles = migrated.profiles;
			this.saveLLMProviders(providers);
			this.saveLLMProfiles(profiles);
		}
		let activeID = String(Zotero.Prefs.get(this.PREF_BRANCH + "activeLLMProfileID", true) || "").trim();
		if (!profiles.some((profile) => profile.id === activeID) && profiles[0]?.id) {
			this.setStringPref("activeLLMProfileID", profiles[0].id);
		}
		return { providers, profiles };
	},

	getLLMProviders() {
		return this.ensureLLMConfigStore().providers;
	},

	saveLLMProviders(providers) {
		let normalized = (providers || []).map((provider, index) => this.normalizeLLMProvider(provider, index)).filter(Boolean);
		Zotero.Prefs.set(this.PREF_BRANCH + "llmProvidersJSON", JSON.stringify(normalized, null, 2), true);
		return normalized;
	},

	saveLLMProfiles(profiles) {
		let normalized = (profiles || []).map((profile, index) => this.normalizeLLMProfile(profile, index)).filter(Boolean);
		Zotero.Prefs.set(this.PREF_BRANCH + "llmProfilesJSON", JSON.stringify(normalized, null, 2), true);
		return normalized;
	},

	ensureSystemPromptStore() {
		let rawPrompts = this.readJSONPrefArray("systemPromptsJSON");
		let prompts = rawPrompts.map((prompt, index) => this.normalizeSystemPrompt(prompt, index)).filter(Boolean);
		if (!prompts.length) {
			prompts = [this.normalizeSystemPrompt({
				id: "default-system-prompt",
				name: this.DEFAULT_SYSTEM_PROMPT_NAME,
				content: this.DEFAULT_SYSTEM_PROMPT_CONTENT
			}, 0)];
			this.saveSystemPromptProfiles(prompts);
		}
		let activeID = String(Zotero.Prefs.get(this.PREF_BRANCH + "activeSystemPromptID", true) || "").trim();
		if (!prompts.some((prompt) => prompt.id === activeID) && prompts[0]?.id) {
			this.setStringPref("activeSystemPromptID", prompts[0].id);
		}
		return prompts;
	},

	getSystemPromptProfiles() {
		return this.ensureSystemPromptStore();
	},

	saveSystemPromptProfiles(prompts) {
		let normalized = (prompts || []).map((prompt, index) => this.normalizeSystemPrompt(prompt, index)).filter(Boolean);
		if (!normalized.length) {
			normalized.push(this.normalizeSystemPrompt({
				id: "default-system-prompt",
				name: this.DEFAULT_SYSTEM_PROMPT_NAME,
				content: this.DEFAULT_SYSTEM_PROMPT_CONTENT
			}, 0));
		}
		Zotero.Prefs.set(this.PREF_BRANCH + "systemPromptsJSON", JSON.stringify(normalized, null, 2), true);
		return normalized;
	},

	getActiveSystemPromptID() {
		let activeID = String(Zotero.Prefs.get(this.PREF_BRANCH + "activeSystemPromptID", true) || "").trim();
		if (activeID) return activeID;
		let first = this.getSystemPromptProfiles()[0];
		if (first?.id) {
			this.setStringPref("activeSystemPromptID", first.id);
			return first.id;
		}
		return "";
	},

	getActiveSystemPrompt() {
		let prompts = this.getSystemPromptProfiles();
		let activeID = this.getActiveSystemPromptID();
		return prompts.find((prompt) => prompt.id === activeID) || prompts[0] || null;
	},

	setActiveSystemPromptID(promptID) {
		let prompts = this.getSystemPromptProfiles();
		let matched = prompts.find((prompt) => prompt.id === promptID) || prompts[0] || null;
		if (!matched) return false;
		this.setStringPref("activeSystemPromptID", matched.id);
		return true;
	},

	getActiveLLMProfileID() {
		let activeID = String(Zotero.Prefs.get(this.PREF_BRANCH + "activeLLMProfileID", true) || "").trim();
		if (activeID) return activeID;
		let first = this.getLLMProfiles()[0];
		if (first?.id) {
			this.setStringPref("activeLLMProfileID", first.id);
			return first.id;
		}
		return "";
	},

	getActiveLLMProfile() {
		let profiles = this.getLLMProfiles();
		let activeID = this.getActiveLLMProfileID();
		return profiles.find((profile) => profile.id === activeID) || profiles[0] || null;
	},

	setActiveLLMProfileID(profileID) {
		let profiles = this.getLLMProfiles();
		let matched = profiles.find((profile) => profile.id === profileID);
		if (!matched) return false;
		this.setStringPref("activeLLMProfileID", matched.id);
		return true;
	},

	parseOptionalJSONObject(rawValue, fieldLabel) {
		let normalized = String(rawValue || "").trim();
		if (!normalized) return {};
		let parsed;
		try {
			parsed = JSON.parse(normalized);
		}
		catch (e) {
			throw new Error(`${fieldLabel} 不是合法 JSON：${e.message || e}`);
		}
		if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
			throw new Error(`${fieldLabel} 必须是 JSON 对象`);
		}
		return parsed;
	},

	mergeRequestPayload(basePayload, extraPayload, reservedKeys = []) {
		let mergedPayload = { ...basePayload };
		for (let [key, value] of Object.entries(extraPayload || {})) {
			if (reservedKeys.includes(key)) {
				throw new Error(`额外 JSON 参数不能覆盖保留字段：${reservedKeys.join(", ")}`);
			}
			mergedPayload[key] = value;
		}
		return mergedPayload;
	},

	getRequestMessagesSize(messages) {
		// A provider-independent hard bound; this is serialized character size, not a token count.
		return JSON.stringify(messages).length;
	},

	trimRequestHistory(messages) {
		let result = [...messages];
		while (this.getRequestMessagesSize(result) > this.REQUEST_LIMIT_CHARS) {
			let firstUser = result.findIndex((entry) => entry.role === "user");
			let nextUser = result.findIndex((entry, index) => index > firstUser && entry.role === "user");
			if (firstUser < 0 || nextUser < 0) {
				throw new Error("当前问题、系统提示词或工具结果超过上下文上限，请缩短内容或减少引用文献");
			}
			// Keep whole turns, including any assistant/tool-call pairs in the newest turn.
			result.splice(firstUser, nextUser - firstUser);
		}
		return result;
	},

	assertRequestBudget(messages) {
		if (this.getRequestMessagesSize(messages) > this.REQUEST_LIMIT_CHARS) {
			throw new Error("请求上下文超过上限，请缩短内容或减少引用文献");
		}
	},

	getRequestTextSize(text) {
		return JSON.stringify(String(text)).length - 2;
	},

	truncateRequestText(text, maxChars) {
		let source = String(text || "");
		if (this.getRequestTextSize(source) <= maxChars) return source;
		let marker = "\n...[truncated]";
		if (maxChars <= this.getRequestTextSize(marker)) return "";
		let low = 0;
		let high = Math.min(source.length, Math.max(0, Math.floor(maxChars)));
		while (low < high) {
			let middle = Math.ceil((low + high) / 2);
			if (this.getRequestTextSize(source.slice(0, middle) + marker) <= maxChars) low = middle;
			else high = middle - 1;
		}
		// Avoid leaving half of a UTF-16 surrogate pair at the boundary.
		if (low > 0 && /[\uD800-\uDBFF]/.test(source[low - 1])) low--;
		return low ? source.slice(0, low) + marker : "";
	},

	getChatMessageHistory(messages) {
		const history = (messages || [])
			.filter((entry) => !entry.error && ["user", "assistant"].includes(entry.role))
			.slice(-this.getChatHistoryMessageCount());
		while (history[0]?.role === "assistant") history.shift();
		return history;
	},

	buildChatMessages(session, { onBudget = null } = {}) {
		let activePrompt = this.getActiveSystemPrompt();
		let systemMessage = {
			role: "system",
			content: String(activePrompt?.content || this.DEFAULT_SYSTEM_PROMPT_CONTENT).trim()
		};
		let history = this.getChatMessageHistory(session.messages);
		let bareMessages = history.map((entry) => ({ role: entry.role, content: String(entry.content || "") }));
		let sources = new Map(bareMessages.map((message, index) => [message, history[index].sourceRefs || []]));
		let messages = this.trimRequestHistory([systemMessage, ...bareMessages]);
		let stats = { droppedMessages: bareMessages.length + 1 - messages.length,
			truncatedSources: 0, omittedSources: 0, deduplicatedSources: 0 };
		let remaining = this.REQUEST_LIMIT_CHARS - this.getRequestMessagesSize(messages);
		let seenSources = new Set();
		let wrapper = "\n\nUser message:\n";
		// Reserve all retained conversation text first; spend the remaining source budget newest first.
		for (let index = messages.length - 1; index > 0; index--) {
			let message = messages[index];
			if (message.role !== "user") continue;
			let sourceBlock = this.buildSourceContextBlock(sources.get(message), {
				maxChars: Math.min(this.CONTEXT_LIMIT_CHARS, remaining - this.getRequestTextSize(wrapper)),
				seenSources,
				stats
			});
			if (sourceBlock) {
				message.content = sourceBlock + wrapper + message.content;
				remaining -= this.getRequestTextSize(sourceBlock + wrapper);
			}
		}
		this.assertRequestBudget(messages);
		onBudget?.(stats);
		return messages;
	},

	buildSourceContextBlock(sourceRefs = [], { maxChars = this.CONTEXT_LIMIT_CHARS, seenSources = new Set(), stats = null } = {}) {
		let block = "Context sources:";
		let used = this.getRequestTextSize(block);
		let included = 0;
		for (let [index, sourceRef] of sourceRefs.entries()) {
			let text = String(sourceRef.textSnapshot || "").trim();
			if (!text) continue;
			let identity = sourceRef.sourceID || [sourceRef.libraryID, sourceRef.itemKey, sourceRef.label, sourceRef.parser];
			let key = JSON.stringify([identity, text]);
			if (seenSources.has(key)) {
				if (stats) stats.deduplicatedSources++;
				continue;
			}
			let header = `\n\n[${index + 1}] ${sourceRef.label}\nkind=${sourceRef.resolutionKind}; parser=${sourceRef.parser}\n`;
			let available = maxChars - used - this.getRequestTextSize(header);
			let excerpt = this.truncateRequestText(text, Math.min(this.SOURCE_LIMIT_CHARS, available));
			if (!excerpt) {
				if (stats) stats.omittedSources++;
				continue;
			}
			if (stats && excerpt !== text) stats.truncatedSources++;
			block += header + excerpt;
			used += this.getRequestTextSize(header + excerpt);
			seenSources.add(key);
			included++;
		}
		return included ? block : "";
	},

	getToolExecutionWindow() {
		for (let window of Zotero.getMainWindows?.() || []) {
			if (window?.ZoteroPane) return window;
		}
		return null;
	},

	parseToolArguments(rawArguments) {
		let normalized = String(rawArguments || "").trim();
		if (!normalized) return {};
		try {
			let parsed = JSON.parse(normalized);
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
		}
		catch (e) {
			throw new Error(`工具参数不是合法 JSON：${e.message || e}`);
		}
	},

	normalizeChatMessageContent(content) {
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content.map((part) => {
				if (typeof part === "string") return part;
				if (part?.type === "text") return String(part.text || "");
				return String(part?.text || part?.content || "");
			}).join("");
		}
		return String(content || "");
	},

	async requestChatCompletionJSON({ endpoint, apiKey, payload, signal }) {
		this.assertRequestBudget(payload.messages);
		let response = await fetch(endpoint, {
			method: "POST",
			headers: {
				"Accept": "application/json",
				"Content-Type": "application/json",
				"Authorization": "Bearer " + apiKey
			},
			body: JSON.stringify(payload),
			signal
		});
		let text = await response.text();
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}: ${text.slice(0, 1000)}`);
		}
		try {
			return JSON.parse(text);
		}
		catch (_e) {
			throw new Error("LLM 返回了无法解析的 JSON");
		}
	},

	async requestMessagesCompletionWithTools({ llm, messages, signal, onDelta, window = null, state = null, mineruConfirmation = { fromChat: true } }) {
		if (!llm?.apiBaseURL || !llm?.apiKey || !llm?.model) {
			throw new Error("请先在设置中填写供应商 API Base URL、API Key 和模型名");
		}
		let tools = this.buildEnabledToolDefinitions(window, state);
		if (!tools.length) {
			return await this.requestMessagesCompletion({ llm, messages, signal, onDelta, allowStream: true });
		}
		let extraParams = this.parseOptionalJSONObject(llm.requestJSON, "额外 JSON 参数");
		let temperature = this.getLLMTemperature();
		let endpoint = this.resolveAPIEndpoint(llm.apiBaseURL, llm.chatPath || "/chat/completions");
		let conversation = (messages || []).map((message) => ({ ...message }));
		let requestID = state?.activeRequestID;
		let checkCancelled = () => {
			if (signal?.aborted || (state && (state.stopRequested || state.activeRequestID !== requestID))) {
				throw new DOMException("Aborted", "AbortError");
			}
		};
		for (let round = 0; round < this.MAX_TOOL_CALL_ROUNDS; round++) {
			checkCancelled();
			conversation = this.trimRequestHistory(conversation);
			let payload = this.mergeRequestPayload(
				{
					model: llm.model,
					messages: conversation,
					stream: false,
					temperature,
					tools,
					tool_choice: "auto"
				},
				extraParams,
				["model", "messages", "stream", "temperature", "tools", "tool_choice"]
			);
			let json = await this.requestChatCompletionJSON({
				endpoint,
				apiKey: llm.apiKey,
				payload,
				signal
			});
			checkCancelled();
			let assistantMessage = json?.choices?.[0]?.message;
			if (!assistantMessage) {
				throw new Error("模型返回为空");
			}
			let reasoning = this.normalizeChatMessageContent(
				assistantMessage.reasoning
				|| assistantMessage.reasoning_content
				|| assistantMessage.reasoningContent
			);
			if (reasoning) {
				onDelta?.({ type: "reasoning", text: reasoning });
			}
			let content = this.normalizeChatMessageContent(assistantMessage.content);
			let toolCalls = Array.isArray(assistantMessage.tool_calls) ? assistantMessage.tool_calls : [];
			conversation.push({
				role: "assistant",
				content: content || "",
				tool_calls: toolCalls
			});
			if (!toolCalls.length) {
				if (!content.trim()) throw new Error("模型返回为空");
				onDelta?.({ type: "content", text: content });
				return content;
			}
			for (let toolCall of toolCalls) {
				checkCancelled();
				let toolResult = await this.runToolCall(toolCall, { window, mineruConfirmation });
				checkCancelled();
				conversation.push({
					role: "tool",
					tool_call_id: String(toolCall?.id || ""),
					content: JSON.stringify(toolResult, null, 2)
				});
			}
		}
		throw new Error("工具调用轮数超过上限，已停止");
	},

	async runToolCall(toolCall, { window = null, mineruConfirmation } = {}) {
		let functionName = String(toolCall?.function?.name || "").trim();
		let args = this.parseToolArguments(toolCall?.function?.arguments || "");
		switch (functionName) {
			case "search_library_items":
				return await this.runSearchLibraryItemsTool(args, { window });
			case "get_article_content":
				return await this.runGetArticleContentTool(args, { window, mineruConfirmation });
			default:
				throw new Error(`未知工具：${functionName || "未命名工具"}`);
		}
	},

	getActiveLibraryID(window = null) {
		let candidateWindows = [];
		if (window?.ZoteroPane) candidateWindows.push(window);
		for (let nextWindow of Zotero.getMainWindows?.() || []) {
			if (nextWindow?.ZoteroPane && !candidateWindows.includes(nextWindow)) {
				candidateWindows.push(nextWindow);
			}
		}
		for (let candidate of candidateWindows) {
			let pane = candidate.ZoteroPane;
			let selectedItems = pane.getSelectedItems?.() || [];
			let libraryIDs = selectedItems.map((item) => item?.libraryID);
			if (!libraryIDs.length) {
				// Zotero 10 supports multiple collection rows; its singular getter can throw.
				libraryIDs = typeof pane.getSelectedLibraryIDs === "function"
					? pane.getSelectedLibraryIDs() || []
					: [pane.getSelectedLibraryID?.()];
			}
			libraryIDs = [...new Set(libraryIDs.filter((id) => Number.isFinite(id) && id > 0))];
			if (libraryIDs.length > 1) {
				throw new Error("当前选择涉及多个资料库，请先选择同一资料库中的条目或分类后再检索");
			}
			if (libraryIDs.length) return libraryIDs[0];
		}
		return Zotero.Libraries?.userLibraryID || 1;
	},

	makeItemRef(item) {
		return item ? `${item.libraryID}:${item.key}` : "";
	},

	resolveItemRef(itemRef) {
		let raw = String(itemRef || "").trim();
		let match = raw.match(/^(\d+):([A-Z0-9]+)$/i);
		if (!match) {
			throw new Error("itemRef 格式必须是 libraryID:key");
		}
		let libraryID = parseInt(match[1], 10);
		let key = match[2];
		let item = Zotero.Items.getByLibraryAndKey?.(libraryID, key);
		if (!item || item.deleted) {
			throw new Error(`找不到条目：${raw}`);
		}
		if (!item.isRegularItem?.()) {
			throw new Error("itemRef 必须指向文献父条目");
		}
		return item;
	},

	scoreLibrarySearchResult(item, { query = "", title = "", author = "", year = "" } = {}) {
		let score = 0;
		let normalizedQuery = String(query || "").trim().toLowerCase();
		let normalizedTitle = String(title || "").trim().toLowerCase();
		let normalizedAuthor = String(author || "").trim().toLowerCase();
		let normalizedYear = String(year || "").trim().toLowerCase();
		let itemTitle = String(item?.getField?.("title") || "").trim().toLowerCase();
		let itemYear = String(item?.getField?.("date") || "").trim().toLowerCase();
		let creators = (item?.getCreators?.() || []).map((creator) => `${creator.firstName || ""} ${creator.lastName || ""}`.trim().toLowerCase()).filter(Boolean);
		let joinedCreators = creators.join(" ");
		if (normalizedTitle) {
			if (itemTitle === normalizedTitle) score += 120;
			else if (itemTitle.includes(normalizedTitle)) score += 80;
		}
		if (normalizedAuthor && joinedCreators.includes(normalizedAuthor)) score += 40;
		if (normalizedYear && itemYear.includes(normalizedYear)) score += 20;
		if (normalizedQuery) {
			if (itemTitle === normalizedQuery) score += 100;
			else if (itemTitle.includes(normalizedQuery)) score += 60;
			if (joinedCreators.includes(normalizedQuery)) score += 30;
			if (itemYear.includes(normalizedQuery)) score += 10;
		}
		return score;
	},

	async searchRegularItemsInLibrary({ query = "", title = "", author = "", year = "", limit = 5 } = {}, window = null) {
		let search = new Zotero.Search();
		search.libraryID = this.getActiveLibraryID(window);
		let normalizedQuery = String(query || "").trim();
		let normalizedTitle = String(title || "").trim();
		let normalizedAuthor = String(author || "").trim();
		let normalizedYear = String(year || "").trim();
		if (!normalizedQuery && !normalizedTitle && !normalizedAuthor && !normalizedYear) {
			throw new Error("至少需要提供 query、title、author、year 中的一个");
		}
		if (normalizedQuery) {
			search.addCondition("quicksearch-titleCreatorYear", "contains", normalizedQuery);
		}
		if (normalizedTitle) {
			search.addCondition("title", "contains", normalizedTitle);
		}
		if (normalizedAuthor) {
			search.addCondition("creator", "contains", normalizedAuthor);
		}
		if (normalizedYear) {
			search.addCondition("date", "contains", normalizedYear);
		}
		let ids = await search.search();
		let items = ids
			.map((id) => Zotero.Items.get(id))
			.filter((item) => item && !item.deleted && item.isRegularItem?.());
		let scored = items
			.map((item) => ({
				item,
				score: this.scoreLibrarySearchResult(item, {
					query: normalizedQuery,
					title: normalizedTitle,
					author: normalizedAuthor,
					year: normalizedYear
				})
			}))
			.sort((a, b) => {
				if (b.score !== a.score) return b.score - a.score;
				return String(a.item.getField?.("title") || "").localeCompare(String(b.item.getField?.("title") || ""));
			})
			.slice(0, Math.max(1, Math.min(10, parseInt(limit, 10) || 5)));
		return scored.map(({ item }) => {
			let creators = (item.getCreators?.() || []).map((creator) => {
				let fullName = [creator.firstName || "", creator.lastName || ""].join(" ").trim();
				return fullName || creator.name || "";
			}).filter(Boolean);
			return {
				itemRef: this.makeItemRef(item),
				title: String(item.getField?.("title") || "").trim() || "Untitled",
				authors: creators,
				year: String(item.getField?.("date") || "").match(/\b\d{4}\b/)?.[0] || "",
				hasPDF: !!this.findFirstPDFAttachment(item),
				hasMineruParse: !!this.findMineruMarkdownAttachment(item),
				hasMineruSummary: !!this.findMineruSummaryNote(item)
			};
		});
	},

	async runSearchLibraryItemsTool(args, { window = null } = {}) {
		let results = await this.searchRegularItemsInLibrary(args, window);
		return {
			ok: true,
			count: results.length,
			results
		};
	},

	async runGetArticleContentTool(args, { window = null, mineruConfirmation } = {}) {
		let item = this.resolveItemRef(args?.itemRef);
		let markdownAttachment;
		try {
			markdownAttachment = await this.ensureMineruMarkdownAttachment(item, window || this.getToolExecutionWindow(), mineruConfirmation);
		}
		catch (error) {
			if (error?.code !== "MINERU_PARSE_DECLINED") throw error;
			return { ok: false, error: error.message };
		}
		let { markdown: rawText } = await this.readAttachmentMarkdown(markdownAttachment);
		let content = this.compactWhitespace(this.removeLocalImageReferences(rawText));
		if (!content) {
			throw new Error("文章内容为空");
		}
		let truncated = false;
		if (content.length > this.TOOL_CONTENT_LIMIT_CHARS) {
			content = this.limitText(content, this.TOOL_CONTENT_LIMIT_CHARS);
			truncated = true;
		}
		return {
			ok: true,
			itemRef: this.makeItemRef(item),
			title: this.getItemLabel(item),
			parser: "mineru-markdown",
			truncated,
			content
		};
	},

	async requestMessagesCompletion({ llm, messages, onDelta, signal, onReader, allowStream = true }) {
		if (!llm?.apiBaseURL || !llm?.apiKey || !llm?.model) {
			throw new Error("请先在设置中填写供应商 API Base URL、API Key 和模型名");
		}
		let extraParams = this.parseOptionalJSONObject(llm.requestJSON, "额外 JSON 参数");
		messages = this.trimRequestHistory(messages);
		let temperature = this.getLLMTemperature();
		let endpoint = this.resolveAPIEndpoint(llm.apiBaseURL, llm.chatPath || "/chat/completions");
		if (!allowStream) {
			return await this.requestChatCompletionNonStream({
				endpoint,
				apiKey: llm.apiKey,
				payload: this.mergeRequestPayload({ model: llm.model, messages, stream: false, temperature }, extraParams, ["model", "messages", "stream", "temperature"]),
				signal,
				onDelta
			});
		}
		let sawStreamChunk = false;
		try {
			return await this.requestChatCompletionStream({
				endpoint,
				apiKey: llm.apiKey,
				payload: this.mergeRequestPayload({ model: llm.model, messages, stream: true, temperature }, extraParams, ["model", "messages", "stream", "temperature"]),
				signal,
				onReader,
				onDelta: (chunk) => {
					sawStreamChunk = true;
					onDelta?.(chunk);
				}
			});
		}
		catch (streamError) {
			if (sawStreamChunk || signal?.aborted || streamError?.name === "AbortError") throw streamError;
			return await this.requestChatCompletionNonStream({
				endpoint,
				apiKey: llm.apiKey,
				payload: this.mergeRequestPayload({ model: llm.model, messages, stream: false, temperature }, extraParams, ["model", "messages", "stream", "temperature"]),
				signal,
				onDelta
			});
		}
	},

	async requestChatCompletion({ session, onDelta, signal, onReader, state = null, mineruConfirmation }) {
		let llm = this.getLLMSettings();
		let messages = this.buildChatMessages(session, { onBudget: (stats) => {
			if (!state) return;
			state.requestContextNotice += stats.droppedMessages || stats.truncatedSources || stats.omittedSources
				? "（部分历史或文献内容已裁剪）" : "";
			this.setStatus(state, "正在请求模型..." + state.requestContextNotice);
		} });
		let toolWindow = state?.window?.ZoteroPane ? state.window : this.getToolExecutionWindow();
		if (this.buildEnabledToolDefinitions(toolWindow, state).length) {
			return await this.requestMessagesCompletionWithTools({
				llm,
				messages,
				onDelta,
				signal,
				window: toolWindow,
				state,
				mineruConfirmation
			});
		}
		return await this.requestMessagesCompletion({
			llm,
			messages,
			onDelta,
			signal,
			onReader,
			allowStream: true
		});
	},

	extractStreamDelta(parsed) {
		let delta = parsed?.choices?.[0]?.delta;
		if (!delta) return [];
		let chunks = [];
		let reasoning = delta.reasoning || delta.reasoning_content || delta.reasoningContent;
		let content = delta.content;
		let normalize = (value) => {
			if (typeof value === "string") return value;
			if (Array.isArray(value)) {
				return value.map((part) => typeof part === "string" ? part : (part?.text || part?.content || "")).join("");
			}
			return "";
		};
		let reasoningText = normalize(reasoning);
		let contentText = normalize(content);
		if (reasoningText) chunks.push({ type: "reasoning", text: reasoningText });
		if (contentText) chunks.push({ type: "content", text: contentText });
		return chunks;
	},

	async requestChatCompletionStream({ endpoint, apiKey, payload, onDelta, signal, onReader }) {
		this.assertRequestBudget(payload.messages);
		let response = await fetch(endpoint, {
			method: "POST",
			headers: {
				"Accept": "text/event-stream, application/json",
				"Content-Type": "application/json",
				"Authorization": "Bearer " + apiKey
			},
			body: JSON.stringify(payload),
			signal
		});
		if (!response.ok) {
			let text = await response.text();
			throw new Error(`HTTP ${response.status}: ${text.slice(0, 1000)}`);
		}
		let contentType = String(response.headers.get("content-type") || "").toLowerCase();
		if (contentType.includes("application/json")) {
			let json = await response.json();
			let reasoning = json?.choices?.[0]?.message?.reasoning || json?.choices?.[0]?.message?.reasoning_content || json?.choices?.[0]?.message?.reasoningContent || "";
			let text = json?.choices?.[0]?.message?.content || "";
			if (reasoning) {
				onDelta?.({ type: "reasoning", text: String(reasoning) });
			}
			if (!text) throw new Error("模型返回为空");
			onDelta?.({ type: "content", text });
			return text;
		}
		let reader = response.body?.getReader?.();
		if (!reader) throw new Error("当前响应不支持流式读取");
		onReader?.(reader);
		let decoder = new TextDecoder("utf-8");
		let fullText = "";
		let pending = "";
		let finished = false;
		try {
			while (!finished) {
				if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
				let { done, value } = await reader.read();
				if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
				pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
				let lines = pending.split(/\r?\n/);
				// Flush the decoder and the final line even when the server omits its trailing newline.
				pending = done ? "" : (lines.pop() || "");
				for (let rawLine of lines) {
					let line = rawLine.trim();
					if (!line.startsWith("data:")) continue;
					let payloadText = line.slice(5).trim();
					if (payloadText === "[DONE]") {
						finished = true;
						break;
					}
					if (!payloadText) continue;
					let parsed;
					try { parsed = JSON.parse(payloadText); } catch (_e) { continue; }
					for (let chunk of this.extractStreamDelta(parsed)) {
						if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
						if (chunk.type === "content") fullText += chunk.text;
						onDelta?.(chunk);
					}
				}
				if (done) break;
			}
		}
		finally {
			if (finished) Promise.resolve(reader.cancel?.()).catch((e) => this.log(`Stream cancellation failed: ${e}`));
			reader.releaseLock?.();
			onReader?.(null);
		}
		if (!fullText.trim()) throw new Error("模型未返回任何文本");
		return fullText;
	},

	async requestChatCompletionNonStream({ endpoint, apiKey, payload, onDelta, signal }) {
		this.assertRequestBudget(payload.messages);
		let response = await fetch(endpoint, {
			method: "POST",
			headers: {
				"Accept": "application/json",
				"Content-Type": "application/json",
				"Authorization": "Bearer " + apiKey
			},
			body: JSON.stringify(payload),
			signal
		});
		let text = await response.text();
		if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 1000)}`);
		let json;
		try { json = JSON.parse(text); } catch (_e) { throw new Error("LLM 返回了无法解析的 JSON"); }
		let content = json?.choices?.[0]?.message?.content || "";
		let reasoning = json?.choices?.[0]?.message?.reasoning || json?.choices?.[0]?.message?.reasoning_content || "";
		if (reasoning) {
			onDelta?.({ type: "reasoning", text: String(reasoning) });
		}
		if (!content) throw new Error("模型返回为空");
		onDelta?.({ type: "content", text: content });
		return content;
	},

	async resolveContextSource(item, window, mineruConfirmation, regularItemMode) {
		if (!item) return { ok: false, reason: "缺少条目" };
		if (item.isNote?.()) {
			return await this.resolveNoteSource(item);
		}
		if (item.isAttachment?.()) {
			if (this.isImageAttachment(item)) {
				return { ok: false, reason: "图片附件暂不支持" };
			}
			if (this.isMarkdownAttachment(item) || this.isMineruParseAttachment(item)) {
				return await this.resolveMarkdownSource(item);
			}
			if (item.isPDFAttachment?.()) {
				return await this.resolvePDFAttachmentSource(item, window, mineruConfirmation);
			}
			return { ok: false, reason: "当前仅支持 Markdown 或 PDF 附件" };
		}
		if (item.isRegularItem?.()) {
			return await this.resolveRegularItemSource(item, window, mineruConfirmation, regularItemMode);
		}
		return { ok: false, reason: "不支持的条目类型" };
	},

	isImageAttachment(item) {
		let contentType = String(item?.attachmentContentType || item?.getField?.("contentType") || "").toLowerCase();
		return contentType.startsWith("image/");
	},

	isMarkdownAttachment(item) {
		if (!item?.isAttachment?.()) return false;
		let contentType = String(item.attachmentContentType || item.getField?.("contentType") || "").toLowerCase();
		if (contentType === "text/markdown") return true;
		let title = String(item.getField?.("title") || "").trim();
		return /\.(md|markdown)$/i.test(title);
	},

	isMineruParseAttachment(item) {
		if (!item?.isAttachment?.() || !item.getTags?.().some(tag => tag.tag === "#MinerU-Parse")) return false;
		let contentType = String(item.attachmentContentType || item.getField?.("contentType") || "").toLowerCase();
		let name = String(item.attachmentFilename || item.getField?.("title") || "").trim();
		return this.isMarkdownAttachment(item) || contentType === "text/html" || /\.(md|markdown|html?)$/i.test(name);
	},

	async readAttachmentMarkdown(attachment) {
		let filePath = await this.getAttachmentFilePath(attachment);
		if (!filePath) throw new Error("Markdown 附件文件不存在");
		let contentType = String(attachment.attachmentContentType || attachment.getField?.("contentType") || "").toLowerCase();
		let isHTML = /\.html?$/i.test(filePath) || contentType === "text/html";
		if (!isHTML) {
			let markdown = await IOUtils.readUTF8(filePath);
			if (!markdown.trim()) throw new Error("Markdown 附件没有可用文本");
			return { markdown, filePath, source: "markdown-file" };
		}
		if (!this.isMineruParseAttachment(attachment)) throw new Error("仅支持 MinerU 解析 HTML 附件");
		let companionPath = filePath.replace(/\.html?$/i, ".md");
		if (companionPath !== filePath) {
			try {
				let markdown = await IOUtils.readUTF8(companionPath);
				if (markdown.trim()) return { markdown, filePath: companionPath, source: "companion-markdown" };
			}
			catch (_error) { /* A synced HTML attachment may lack its companion file. */ }
		}
		try {
			let html = await IOUtils.readUTF8(filePath);
			// Read only inert JSON source metadata, never rendered HTML or executable scripts.
			for (let match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
				let attributes = new Map();
				for (let attribute of match[1].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
					attributes.set(attribute[1].toLowerCase(), attribute[2] ?? attribute[3] ?? attribute[4]);
				}
				if (attributes.get("id") !== "mineru-source" || attributes.get("type")?.toLowerCase() !== "application/json") continue;
				let source = JSON.parse(match[2]);
				if (typeof source?.markdown === "string" && source.markdown.trim()) {
					return { markdown: source.markdown, filePath, source: "html-embedded-markdown" };
				}
			}
		}
		catch (_error) { /* Report a single actionable error after both sources fail. */ }
		throw new Error("无法读取 MinerU 原始 Markdown：配套 .md 和 HTML 内嵌源文本均不可用，请重新解析 PDF。");
	},

	async resolveNoteSource(noteItem) {
		let rawHTML = noteItem.getNote?.() || "";
		let text = this.compactWhitespace(this.stripHTMLToPlainText(rawHTML));
		if (!text) return { ok: false, reason: "笔记没有可用文本" };
		let title = noteItem.getField?.("title") || this.firstTextLine(text) || "Note";
		return {
			ok: true,
			sourceRef: {
				sourceID: `${noteItem.libraryID}:${noteItem.key}:note`,
				libraryID: noteItem.libraryID,
				itemKey: noteItem.key,
				parentItemKey: noteItem.parentItem?.key || noteItem.parentKey || null,
				label: String(title).trim() || "Note",
				resolutionKind: "note",
				parser: "note-html",
				textSnapshot: this.limitText(text, this.SOURCE_LIMIT_CHARS),
				addedAt: new Date().toISOString()
			}
		};
	},

	async resolveMarkdownSource(attachment) {
		let rawText;
		try {
			({ markdown: rawText } = await this.readAttachmentMarkdown(attachment));
		}
		catch (error) {
			return { ok: false, reason: error.message || String(error) };
		}
		let text = this.compactWhitespace(this.removeLocalImageReferences(rawText));
		if (!text) return { ok: false, reason: "Markdown 附件没有可用文本" };
		return {
			ok: true,
			sourceRef: {
				sourceID: `${attachment.libraryID}:${attachment.key}:markdown`,
				libraryID: attachment.libraryID,
				itemKey: attachment.key,
				parentItemKey: attachment.parentItem?.key || attachment.parentKey || null,
				label: this.getItemLabel(attachment),
				resolutionKind: "markdown-attachment",
				parser: "markdown-file",
				textSnapshot: this.limitText(text, this.SOURCE_LIMIT_CHARS),
				addedAt: new Date().toISOString()
			}
		};
	},

	async resolvePDFAttachmentSource(attachment, window, mineruConfirmation) {
		let parentItem = attachment.parentItemID ? Zotero.Items.get(attachment.parentItemID) : null;
		let extracted = await this.extractPDFTextWithFallback(attachment, parentItem, window, mineruConfirmation);
		if (!extracted?.text) return { ok: false, reason: "PDF 无法提取文本" };
		return {
			ok: true,
			sourceRef: {
				sourceID: `${attachment.libraryID}:${attachment.key}:pdf`,
				libraryID: attachment.libraryID,
				itemKey: attachment.key,
				parentItemKey: parentItem?.key || null,
				label: this.getItemLabel(parentItem || attachment),
				resolutionKind: "pdf-attachment",
				parser: extracted.parser,
				textSnapshot: this.limitText(extracted.text, this.SOURCE_LIMIT_CHARS),
				addedAt: new Date().toISOString()
			}
		};
	},

	async resolveRegularItemSource(item, window, mineruConfirmation, regularItemMode = this.getWindowConversationRuntimeConfig(window).regularItemContextMode) {
		if (regularItemMode === "summary") {
			return await this.resolveSummaryContextSource(item, window, mineruConfirmation);
		}
		let mineruAttachment = this.findMineruMarkdownAttachment(item);
		if (mineruAttachment) {
			let markdownResult = await this.resolveMarkdownSource(mineruAttachment);
			if (markdownResult.ok) {
				markdownResult.sourceRef.sourceID = `${item.libraryID}:${item.key}:regular-markdown`;
				markdownResult.sourceRef.itemKey = item.key;
				markdownResult.sourceRef.parentItemKey = item.key;
				markdownResult.sourceRef.label = this.getItemLabel(item);
				markdownResult.sourceRef.resolutionKind = "regular-item-markdown";
				markdownResult.sourceRef.parser = "mineru-markdown";
				return markdownResult;
			}
		}

		let pdfAttachment = this.findMineruSourcePDF(item);
		if (!pdfAttachment) {
			return { ok: false, reason: "该文献下没有可用 PDF 附件" };
		}
		let extracted = await this.extractPDFTextWithFallback(pdfAttachment, item, window, mineruConfirmation);
		if (!extracted?.text) {
			return { ok: false, reason: "文献的 PDF 无法提取文本" };
		}
		return {
			ok: true,
			sourceRef: {
				sourceID: `${item.libraryID}:${item.key}:regular-pdf`,
				libraryID: item.libraryID,
				itemKey: item.key,
				parentItemKey: item.key,
				label: this.getItemLabel(item),
				resolutionKind: "regular-item-pdf",
				parser: extracted.parser,
				textSnapshot: this.limitText(extracted.text, this.SOURCE_LIMIT_CHARS),
				addedAt: new Date().toISOString()
			}
		};
	},

	findFirstPDFAttachment(parentItem) {
		if (!parentItem?.isRegularItem?.()) return null;
		let attachmentIDs = parentItem.getAttachments?.() || [];
		for (let attachmentID of attachmentIDs) {
			let attachment = Zotero.Items.get(attachmentID);
			if (attachment?.isPDFAttachment?.()) return attachment;
		}
		return null;
	},

	getMineruRelatedItems(item) {
		return (item?.relatedItems || []).map(key =>
			Zotero.Items.getByLibraryAndKey(item.libraryID, key)
		).filter(related => related && !related.deleted && related.libraryID === item.libraryID);
	},

	findLinkedMineruAttachment(pdf) {
		if (!pdf?.isPDFAttachment?.() || pdf.deleted) return null;
		return this.getMineruRelatedItems(pdf)
			.filter(item => this.isMineruParseAttachment(item))
			.sort((a, b) => b.id - a.id)[0] || null;
	},

	getMineruChildAttachments(parentItem) {
		if (!parentItem?.isRegularItem?.()) return [];
		return (parentItem.getAttachments?.() || []).map(id => Zotero.Items.get(id))
			.filter(item => item && !item.deleted && item.libraryID === parentItem.libraryID);
	},

	findMineruSourcePDF(parentItem) {
		let pdfs = this.getMineruChildAttachments(parentItem).filter(item => item.isPDFAttachment?.());
		return pdfs.find(pdf => this.findLinkedMineruAttachment(pdf)) || pdfs[0] || null;
	},

	findMineruMarkdownAttachment(parentItem, sourcePDF = null) {
		let pdf = sourcePDF || this.findMineruSourcePDF(parentItem);
		let linked = this.findLinkedMineruAttachment(pdf);
		if (linked) return linked;
		// Historical results are safe only when the parent has an unambiguous source.
		let children = this.getMineruChildAttachments(parentItem);
		let pdfs = children.filter(item => item.isPDFAttachment?.());
		if (pdfs.length > 1 || (pdf && (pdfs.length !== 1 || pdfs[0].id !== pdf.id))) return null;
		let results = children.filter(item => this.isMineruParseAttachment(item));
		if (results.length !== 1) return null;
		let result = results[0];
		if (this.getMineruRelatedItems(result).some(item => item.isPDFAttachment?.() && item.id !== pdf?.id)) return null;
		return result;
	},

	findMineruSummaryNote(parentItem) {
		if (!parentItem?.isRegularItem?.()) return null;
		let noteIDs = parentItem.getNotes?.() || [];
		for (let noteID of noteIDs) {
			let note = Zotero.Items.get(noteID);
			if (!note?.isNote?.()) continue;
			let tags = note.getTags?.() || [];
			if (tags.some((tag) => tag.tag === "#MinerU-Summary")) {
				return note;
			}
		}
		return null;
	},

	confirmMineruParse(window, item, confirmation) {
		if (!confirmation?.fromChat || confirmation.isCanceled?.()) return false;
		if (confirmation.approved === undefined) {
			let title = this.getItemLabel(item);
			try {
				confirmation.approved = window?.confirm?.(
					`允许将本次提问中需要解析的 PDF 原文件上传到 MinerU 吗？\n\n首份文献为「${title}」。这可能包括文献工具找到的其他文献。选择取消将跳过本次提问中的所有 MinerU 上传。`
				) === true;
			}
			catch (error) {
				this.log(`MinerU confirmation failed: ${error}`);
				confirmation.approved = false;
			}
		}
		return confirmation.approved;
	},

	async ensureMineruMarkdownAttachment(parentItem, window, mineruConfirmation) {
		let existing = this.findMineruMarkdownAttachment(parentItem);
		if (existing) return existing;
		let mineru = this.getMineruRuntime(window);
		if (!mineru) {
			throw new Error("需要先安装并启用 zotero-mineru 插件");
		}
		let settings = mineru.getSettings?.();
		if (!settings?.apiToken) {
			throw new Error("zotero-mineru 尚未配置 API Token");
		}
		let attachment = this.findMineruSourcePDF(parentItem);
		if (!attachment) {
			throw new Error("该文献下没有可用 PDF 附件");
		}
		if (typeof mineru.parseAttachmentWithMineru !== "function") {
			throw new Error("zotero-mineru 未暴露 PDF 解析接口");
		}
		if (typeof mineru.saveResultAsMarkdownAttachment !== "function") {
			throw new Error("zotero-mineru 未暴露保存 Markdown 的接口");
		}
		if (!this.confirmMineruParse(window, parentItem, mineruConfirmation)) {
			let error = new Error("已取消将 PDF 上传到 MinerU");
			error.code = "MINERU_PARSE_DECLINED";
			throw error;
		}
		let parsedResult = await mineru.parseAttachmentWithMineru(attachment, settings, {});
		let saveResult = await mineru.saveResultAsMarkdownAttachment({
			attachment,
			parentItem,
			parsedResult,
			settings
		});
		if (saveResult?.warning) this.log(`MinerU: ${saveResult.warning}`);
		let saved = saveResult?.attachment || this.findMineruMarkdownAttachment(parentItem, attachment);
		if (!saved) {
			throw new Error("MinerU 解析已完成，但未找到保存后的 Markdown 附件");
		}
		return saved;
	},

	async buildMineruSummaryPlainText(markdownAttachment) {
		let { markdown: plainText } = await this.readAttachmentMarkdown(markdownAttachment);
		if (plainText.length > 60000) {
			plainText = plainText.slice(0, 60000);
		}
		if (!plainText.trim()) {
			throw new Error("MinerU 解析内容为空");
		}
		return plainText;
	},

	async ensureMineruSummaryNote(parentItem, window, mineruConfirmation) {
		let existing = this.findMineruSummaryNote(parentItem);
		if (existing) return existing;
		let mineru = this.getMineruRuntime(window);
		if (!mineru) {
			throw new Error("需要先安装并启用 zotero-mineru 插件");
		}
		if (typeof mineru.getLLMSettings !== "function" || typeof mineru.callLLMForSummary !== "function" || typeof mineru.saveSummaryAsNote !== "function") {
			throw new Error("zotero-mineru 未暴露 AI 总结接口");
		}
		let llmSettings = mineru.getLLMSettings();
		if (!llmSettings?.apiBaseURL || !llmSettings?.apiKey || !llmSettings?.model) {
			throw new Error("zotero-mineru 尚未配置完整的 LLM 设置");
		}
		let markdownAttachment = await this.ensureMineruMarkdownAttachment(parentItem, window, mineruConfirmation);
		let plainText = await this.buildMineruSummaryPlainText(markdownAttachment);
		let summary = await mineru.callLLMForSummary(plainText, llmSettings, llmSettings.summaryLanguage);
		await mineru.saveSummaryAsNote({
			parentItem,
			summaryText: summary
		});
		let saved = this.findMineruSummaryNote(parentItem);
		if (!saved) {
			throw new Error("AI 总结已生成，但未找到保存后的总结笔记");
		}
		return saved;
	},

	async resolveSummaryContextSource(parentItem, window, mineruConfirmation) {
		if (!parentItem?.isRegularItem?.()) {
			return { ok: false, reason: "仅支持文献父条目总结" };
		}
		let note = this.findMineruSummaryNote(parentItem);
		if (!note) {
			note = await this.ensureMineruSummaryNote(parentItem, window, mineruConfirmation);
		}
		let noteResult = await this.resolveNoteSource(note);
		if (!noteResult?.ok) {
			return noteResult;
		}
		noteResult.sourceRef.sourceID = `${parentItem.libraryID}:${parentItem.key}:regular-summary`;
		noteResult.sourceRef.itemKey = parentItem.key;
		noteResult.sourceRef.parentItemKey = parentItem.key;
		noteResult.sourceRef.label = this.getItemLabel(parentItem);
		noteResult.sourceRef.resolutionKind = "regular-item-summary";
		noteResult.sourceRef.parser = "mineru-summary-note";
		noteResult.sourceRef.textSnapshot = this.limitText(noteResult.sourceRef.textSnapshot || "", this.SOURCE_LIMIT_CHARS);
		return noteResult;
	},

	async extractPDFTextWithFallback(attachment, parentItem, window, mineruConfirmation) {
		let markdownAttachment = this.findMineruMarkdownAttachment(parentItem, attachment);
		if (markdownAttachment) {
			let markdownResult = await this.resolveMarkdownSource(markdownAttachment);
			if (markdownResult.ok) {
				return {
					text: markdownResult.sourceRef.textSnapshot,
					parser: "mineru-markdown"
				};
			}
		}

		let mineru = this.getMineruRuntime(window);
		if (mineru) {
			try {
				let settings = mineru.getSettings?.();
				if (settings?.apiToken && typeof mineru.parseAttachmentWithMineru === "function"
					&& this.confirmMineruParse(window, parentItem || attachment, mineruConfirmation)) {
					let parsed = await mineru.parseAttachmentWithMineru(attachment, settings, {});
					let rawText = parsed?.rawMarkdownText || parsed?.markdownText || "";
					if (rawText.trim()) {
						if (typeof mineru.saveResultAsMarkdownAttachment === "function") {
							try {
								let saveResult = await mineru.saveResultAsMarkdownAttachment({
									attachment,
									parentItem,
									parsedResult: parsed,
									settings
								});
								if (saveResult?.warning) this.log(`MinerU: ${saveResult.warning}`);
								let saved = saveResult?.attachment || this.findMineruMarkdownAttachment(parentItem, attachment);
								if (saved) rawText = (await this.readAttachmentMarkdown(saved)).markdown;
							}
							catch (saveError) {
								this.log(`Failed to save or read MinerU markdown attachment: ${saveError}`);
							}
						}
						return {
							text: this.compactWhitespace(this.removeLocalImageReferences(rawText)),
							parser: "mineru-live"
						};
					}
				}
			}
			catch (e) {
				this.log(`MinerU extraction failed, falling back to Zotero fulltext: ${e}`);
			}
		}

		let text = "";
		try {
			text = await attachment.attachmentText;
		}
		catch (_e) {}
		if (!String(text || "").trim() && Zotero.Fulltext?.indexItems) {
			try {
				await Zotero.Fulltext.indexItems([attachment.id]);
				text = await attachment.attachmentText;
			}
			catch (e) {
				this.log(`Zotero fulltext indexing failed: ${e}`);
			}
		}
		text = this.compactWhitespace(text);
		if (!text) return null;
		return { text, parser: "zotero-fulltext" };
	},

	getMineruRuntime(window) {
		return window?.ZoteroMineru || globalThis.ZoteroMineru || null;
	},

	stripHTMLToPlainText(html) {
		return String(html || "")
			.replace(/<script[\s\S]*?<\/script>/gi, " ")
			.replace(/<style[\s\S]*?<\/style>/gi, " ")
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<\/p>/gi, "\n")
			.replace(/<\/div>/gi, "\n")
			.replace(/<[^>]+>/g, " ")
			.replace(/&nbsp;/gi, " ")
			.replace(/&amp;/gi, "&")
			.replace(/&lt;/gi, "<")
			.replace(/&gt;/gi, ">")
			.replace(/&quot;/gi, "\"")
			.replace(/&#39;/gi, "'")
			.replace(/\r/g, "");
	},

	removeLocalImageReferences(markdownText) {
		let result = String(markdownText || "").replace(
			/!\[([^\]]*)\]\(([^)]+)\)/g,
			(match, _alt, url) => /^(https?:|\/\/|#|data:)/i.test(String(url).trim()) ? match : ""
		);
		result = result.replace(
			/<img\b([^>]*?)\bsrc=(["'])([^"']+)\2([^>]*)>/gi,
			(match, _before, _quote, src) => /^(https?:|\/\/|#|data:)/i.test(String(src).trim()) ? match : ""
		);
		return result.replace(/\n{3,}/g, "\n\n");
	},

	compactWhitespace(text) {
		return String(text || "")
			.replace(/\u00a0/g, " ")
			.replace(/[ \t]+\n/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.replace(/[ \t]{2,}/g, " ")
			.trim();
	},

	limitText(text, limit) {
		let normalized = String(text || "").trim();
		if (normalized.length <= limit) return normalized;
		return normalized.slice(0, limit) + "\n...[truncated]";
	},

	firstTextLine(text) {
		return String(text || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) || "";
	},

	getItemLabel(item) {
		if (!item) return "Untitled";
		let title = item.getField?.("title") || "";
		if (String(title).trim()) return String(title).trim();
		if (item.isNote?.()) {
			let plain = this.compactWhitespace(this.stripHTMLToPlainText(item.getNote?.() || ""));
			return this.firstTextLine(plain) || "Note";
		}
		let filePath = item.getFilePath?.();
		if (typeof filePath === "string" && filePath) {
			return this.fileNameFromPath(filePath);
		}
		return item.itemType || "Untitled";
	},

	fileNameFromPath(path) {
		let normalized = String(path || "").replace(/\\/g, "/");
		let index = normalized.lastIndexOf("/");
		return index >= 0 ? normalized.slice(index + 1) : normalized;
	},

	async getAttachmentFilePath(attachment) {
		try {
			let path = attachment.getFilePath?.();
			if (path && typeof path.then === "function") {
				return await path;
			}
			return path || null;
		}
		catch (_e) {
			return null;
		}
	},

	getDefaultSessionStorageDirectory() {
		return PathUtils.join(Zotero.DataDirectory.dir, this.SESSION_STORAGE_DIRECTORY);
	},

	getSessionStorePath(directory) {
		const requested = directory || Zotero.Prefs.get(this.PREF_BRANCH + "sessionStorageDirectory", true);
		const folder = !requested || this.sameSessionPath(requested, Zotero.DataDirectory.dir)
			? this.getDefaultSessionStorageDirectory() : requested;
		return PathUtils.join(folder, this.SESSION_DATABASE_NAME);
	},

	sameSessionPath(first, second) {
		const normalize = path => {
			const normalized = PathUtils.normalize(path);
			return Zotero.isWin ? normalized.toLowerCase() : normalized;
		};
		return normalize(first) === normalize(second);
	},

	async prepareDefaultSessionStorage(dbPath) {
		const dataDirectory = Zotero.DataDirectory.dir;
		const destination = this.getDefaultSessionStorageDirectory();
		await IOUtils.makeDirectory(destination, { createAncestors: true });
		const legacyPath = PathUtils.join(dataDirectory, this.SESSION_DATABASE_NAME);
		if (!await IOUtils.exists(dbPath) && await IOUtils.exists(legacyPath)) {
			const old = new ZoteroCopilotSessionStore(new Zotero.DBConnection(legacyPath));
			try {
				await old.verify({ integrity: false });
				await old.checkpointForMove();
			}
			finally {
				await old.close();
			}
			for (const suffix of ["-wal", "-journal"]) {
				const companion = legacyPath + suffix;
				if (await IOUtils.exists(companion) && (await IOUtils.stat(companion)).size > 0) {
					throw new Error("旧对话数据库尚有未合并的日志，请重启 Zotero 后重试");
				}
			}
			await IOUtils.move(legacyPath, dbPath, { noOverwrite: true });
		}
		try {
			for (const file of await IOUtils.getChildren(dataDirectory)) {
				const name = PathUtils.filename(file);
				if (!/^zotero-copilot-before-restore-backup-\d+-[a-z0-9]+\.json$/i.test(name)) continue;
				const target = PathUtils.join(destination, name);
				if ((await IOUtils.stat(file)).type === "regular" && !await IOUtils.exists(target)) {
					await IOUtils.move(file, target, { noOverwrite: true }).catch(error => Zotero.logError(error));
				}
			}
		}
		catch (error) {
			Zotero.logError(error);
		}
	},

	getSessionStore() {
		if (!this.sessionStorePromise) {
			const opening = (async () => {
				const dbPath = this.getSessionStorePath();
				const custom = !this.sameSessionPath(PathUtils.parent(dbPath), this.getDefaultSessionStorageDirectory());
				if (custom) {
					if (!await IOUtils.exists(dbPath)) throw new Error(`对话数据库不可用：${dbPath}`);
				}
				else await this.prepareDefaultSessionStorage(dbPath);
				const store = new ZoteroCopilotSessionStore(new Zotero.DBConnection(dbPath));
				try {
					if (custom) await store.verify({ integrity: false });
					await store.initialize();
					await store.importLegacy(() => this.readLegacyConversations());
					return store;
				}
				catch (error) {
					await store.close().catch(e => Zotero.logError(e));
					throw error;
				}
			})().catch(error => {
				if (this.sessionStorePromise === opening) this.sessionStorePromise = null;
				throw error;
			});
			this.sessionStorePromise = opening;
		}
		return this.sessionStorePromise;
	},

	async changeSessionStorage(action, { reload = true } = {}) {
		const views = () => (Zotero.getMainWindows?.() || []).map(window => this.windows.get(window)).filter(view => view && !view.disposed);
		if (this.changingSessionStorage || this.sessionSaveQueues.size || views().some(view => view.isSending || view.preparingTurn)) {
			throw new Error("请等待各窗口中的回答和保存完成后再试");
		}
		this.changingSessionStorage = true;
		const operation = this.sessionStorageOperation = (async () => {
			try {
				views().forEach(view => this.updateReadingControls(view));
				const result = await action();
				if (!reload) return result;
				this.sessionStorageGeneration = (this.sessionStorageGeneration || 0) + 1;
				await Promise.all(views().map(async view => {
					view.sessionLoad = view.sessionSelection = view.sessionReading = null;
					view.readingLoad = view.managerLoad = null;
					view.currentSession = null;
					view.sessions = [];
					view.sessionsReady = false;
					view.readingSelectionID = undefined;
					view.pendingSourceRefs = [];
					view.editTargetMessageID = view.editTargetRole = null;
					view.input.value = "";
					if (!view.isOpen) return;
					try {
						if (view.sessionMode === "manager") await this.refreshReadingManager(view);
						else if (view.sessionMode === "reading") {
							view.readingSelectionID = this.getReadingDocument(view.window)?.id || null;
							await this.showReadingDocument(view, view.readingDocument);
						}
						else await this.refreshSessions(view);
					}
					catch (error) {
						this.handleStateError(view, "刷新会话失败", error);
					}
				}));
				return result;
			}
			finally {
				this.changingSessionStorage = false;
				views().forEach(view => this.updateReadingControls(view));
			}
		})();
		try {
			return await operation;
		}
		finally {
			if (this.sessionStorageOperation === operation) this.sessionStorageOperation = null;
		}
	},

	async setSessionStorageDirectory(directory, { openExisting = false } = {}) {
		const path = this.getSessionStorePath(directory);
		if (this.sameSessionPath(path, this.getSessionStorePath())) return false;
		return this.changeSessionStorage(async () => {
			const destination = PathUtils.parent(path);
			const useDefault = this.sameSessionPath(destination, this.getDefaultSessionStorageDirectory());
			const exists = await IOUtils.exists(path);
			if (exists !== openExisting) throw new Error("目标文件状态有变，请重新选择文件夹");
			if (!exists) {
				if (useDefault) await IOUtils.makeDirectory(destination, { createAncestors: true });
				const source = await this.getSessionStore();
				const temporary = `${path}.${this.makeID("copy")}.tmp`;
				try {
					await source.copyTo(temporary);
					await IOUtils.move(temporary, path, { noOverwrite: true });
				}
				finally {
					await IOUtils.remove(temporary, { ignoreAbsent: true }).catch(error => Zotero.logError(error));
				}
			}

			const previous = this.sessionStorePromise;
			const next = new ZoteroCopilotSessionStore(new Zotero.DBConnection(path));
			try {
				await next.verify();
				await next.initialize();
				this.setStringPref("sessionStorageDirectory", useDefault ? "" : destination);
			}
			catch (error) {
				await next.close().catch(closeError => Zotero.logError(closeError));
				throw error;
			}
			this.sessionStorePromise = Promise.resolve(next);
			await previous?.then(store => store.close()).catch(error => Zotero.logError(error));
			return true;
		}, { reload: openExisting });
	},

	normalizeSessionData(data, index = 0) {
		if (!data || typeof data !== "object" || Array.isArray(data)) return null;
		let normalized = { ...data };
		let number = Number(normalized.number);
		if (!Number.isFinite(number) || number < 1) {
			let fromID = String(normalized.sessionID || "").match(/(\d+)$/);
			number = fromID ? parseInt(fromID[1], 10) : (index + 1);
		}
		normalized.version = normalized.version || 1;
		if (Number.isFinite(number) && number > 0) {
			normalized.number = number;
		}
		else {
			delete normalized.number;
		}
		normalized.sessionID = String(normalized.sessionID || (Number.isFinite(number) && number > 0 ? `session-${number}` : this.makeSessionStorageKey(normalized.createdAt))).trim() || this.makeSessionStorageKey(normalized.createdAt);
		normalized.title = String(normalized.title || "").trim();
		normalized.createdAt = String(normalized.createdAt || new Date().toISOString());
		normalized.updatedAt = String(normalized.updatedAt || normalized.createdAt);
		normalized.sourceRefs = Array.isArray(normalized.sourceRefs) ? normalized.sourceRefs : [];
		normalized.messages = Array.isArray(normalized.messages)
			? normalized.messages.filter(message => message && typeof message === "object" && !Array.isArray(message)) : [];
		return normalized;
	},

	async *readLegacyConversations() {
		const libraryID = Zotero.Libraries.userLibraryID;
		const storedKey = Zotero.Prefs.get(this.PREF_BRANCH + "chatStoreItemKey", true);
		const stored = storedKey && Zotero.Items.getByLibraryAndKey?.(libraryID, storedKey);
		const search = new Zotero.Search();
		search.libraryID = libraryID;
		search.addCondition("itemType", "is", "document");
		search.addCondition("tag", "is", this.CHAT_TAG);
		const items = (await search.search()).map(id => Zotero.Items.get(id)).filter(item => item && !item.deleted);
		const stores = items.filter(item => item.getField("title") === this.STORE_ITEM_TITLE);
		if (stored && !stored.deleted && !stores.some(item => item.id === stored.id)) stores.unshift(stored);
		const storeIDs = new Set(stores.map(item => item.id));
		for (const item of stores) {
			for (const attachment of await this.getSessionAttachments(item)) {
				const session = await this.loadSessionAttachment(item, attachment);
				if (session) yield session.data;
			}
		}
		for (const item of stores) {
			const aggregate = await this.getConversationAttachment(item);
			if (aggregate) yield* (await this.loadLegacyAggregateStore(aggregate)).sessions;
		}
		for (const item of items) {
			if (storeIDs.has(item.id)) continue;
			const session = await this.loadLegacySession(item);
			if (session) yield session.data;
		}
	},

	async getAllSessions() {
		return (await this.getSessionStore()).list(false);
	},

	async loadStoredSession(sessionID, firstUserOnly = false) {
		const session = await (await this.getSessionStore()).load(sessionID, firstUserOnly);
		if (session) session.sessionStorageGeneration = this.sessionStorageGeneration;
		return session;
	},

	async loadReadingSession(document) {
		const session = await (await this.getSessionStore()).loadReading(document.id);
		if (session) session.sessionStorageGeneration = this.sessionStorageGeneration;
		return session;
	},

	createSession(document = null) {
		const now = new Date().toISOString();
		const data = {
			version: 1,
			sessionID: this.makeSessionStorageKey(now),
			title: document?.title || "",
			createdAt: now,
			updatedAt: now,
			...(document ? { document, autoTitleLocked: true } : {}),
			messages: []
		};
		return { data, revision: null, sessionStorageGeneration: this.sessionStorageGeneration };
	},

	parseSessionNumberFromAttachment(attachment) {
		let title = String(attachment?.getField?.("title") || "").trim();
		let match = title.match(/^session-(\d+)\.json$/i);
		return match ? parseInt(match[1], 10) : 0;
	},

	async getSessionAttachments(item) {
		let result = [];
		let attachmentIDs = item.getAttachments?.() || [];
		for (let attachmentID of attachmentIDs) {
			let attachment = Zotero.Items.get(attachmentID);
			if (!attachment) continue;
			let title = String(attachment.getField?.("title") || "").trim();
			let contentType = String(attachment.attachmentContentType || attachment.getField?.("contentType") || "").toLowerCase();
			if (contentType === "application/json" && (/^session-\d+\.json$/i.test(title) || /^[a-f0-9]{8}-\d{8}\.json$/i.test(title))) {
				result.push(attachment);
			}
		}
		result.sort((a, b) => String(b.getField?.("dateAdded") || "").localeCompare(String(a.getField?.("dateAdded") || "")));
		return result;
	},

	async loadSessionAttachment(storeItem, attachment) {
		let filePath = await this.getAttachmentFilePath(attachment);
		if (!filePath) return null;
		let rawText = await IOUtils.readUTF8(filePath).catch(() => "");
		if (!rawText) return null;
		try {
			let number = this.parseSessionNumberFromAttachment(attachment);
			let attachmentKey = String(attachment.getField?.("title") || "").replace(/\.json$/i, "");
			const parsed = JSON.parse(rawText);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			let data = this.normalizeSessionData({ ...parsed,
				sessionID: parsed.sessionID || attachmentKey, number: parsed.number || number });
			if (!String(data.title || "").trim()) {
				data.title = `会话 ${data.number || number || 1}`;
			}
			return { item: storeItem, attachment, data };
		}
		catch (e) {
			this.log(`Invalid session JSON for attachment ${attachment.id}: ${e}`);
			return null;
		}
	},

	async loadLegacyAggregateStore(attachment) {
		let filePath = await this.getAttachmentFilePath(attachment);
		if (!filePath) return { sessions: [] };
		let rawText = await IOUtils.readUTF8(filePath).catch(() => "");
		if (!rawText) return { sessions: [] };
		try {
			let parsed = JSON.parse(rawText);
			if (Array.isArray(parsed?.sessions)) {
				return { sessions: parsed.sessions.map((entry, index) => this.normalizeSessionData(entry, index)).filter(Boolean) };
			}
			let single = this.normalizeSessionData(parsed);
			return { sessions: single ? [single] : [] };
		}
		catch (_e) {
			return { sessions: [] };
		}
	},

	async loadLegacySession(item) {
		let attachment = await this.getConversationAttachment(item);
		if (!attachment) return null;
		let filePath = await this.getAttachmentFilePath(attachment);
		if (!filePath) return null;
		let rawText = await IOUtils.readUTF8(filePath).catch(() => "");
		if (!rawText) return null;
		let data;
		try {
			data = JSON.parse(rawText);
		}
		catch (e) {
			this.log(`Invalid conversation JSON for item ${item.id}: ${e}`);
			return null;
		}
		if (!data || typeof data !== "object" || Array.isArray(data)) return null;
		data = this.normalizeSessionData({
			...data,
			sessionID: data.sessionID || `legacy-${item.key || item.id}`,
			title: String(data.title || item.getField("title") || "").trim()
		});
		return { item, attachment, data };
	},

	queueSessionSave(session, task) {
		let key = session.data.sessionID || session.attachment?.id;
		let previous = this.sessionSaveQueues.get(key) || Promise.resolve();
		let queued = previous.catch(() => {}).then(task);
		this.sessionSaveQueues.set(key, queued);
		return queued.finally(() => {
			if (this.sessionSaveQueues.get(key) === queued) this.sessionSaveQueues.delete(key);
		});
	},

	saveSession(session, change = null) {
		return this.queueSessionSave(session, () => this.writeSession(session, change));
	},

	async writeSession(session, change) {
		const store = await this.getSessionStore();
		if (session.deleted || this.changingSessionStorage || session.sessionStorageGeneration !== this.sessionStorageGeneration) {
			throw new Error("会话已关闭，请重新打开后再试");
		}
		if (session.dirtyFrom !== undefined) change = { from: Math.min(session.dirtyFrom, change?.from ?? session.dirtyFrom) };
		try {
			if (session.revision === null) {
				const saved = await store.create(session.data);
				if (!saved) throw new Error("空白会话不能保存");
				if (saved.data.sessionID !== session.data.sessionID) throw new Error("请重新打开这篇文献的阅读笔记后再试");
				session.revision = saved.revision;
			}
			else session.revision = await store.save(session, change);
			delete session.dirtyFrom;
		}
		catch (error) {
			if (change) session.dirtyFrom = change.from;
			throw error;
		}
	},

	deleteStoredSession(session) {
		const generation = this.sessionStorageGeneration;
		return this.queueSessionSave(session, async () => {
			const store = await this.getSessionStore();
			if (this.changingSessionStorage || generation !== this.sessionStorageGeneration) throw new Error("对话存储位置已变更，请重试");
			await store.remove(session.data.sessionID, session.revision);
			session.deleted = true;
		});
	},

	async getConversationAttachment(item) {
		let attachmentIDs = item.getAttachments?.() || [];
		for (let attachmentID of attachmentIDs) {
			let attachment = Zotero.Items.get(attachmentID);
			if (!attachment) continue;
			let title = String(attachment.getField?.("title") || "").trim();
			if (title === this.CONVERSATION_FILE_NAME) {
				return attachment;
			}
		}
		return null;
	},

	makeID(prefix) {
		return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	},

	makeSessionStorageKey(dateLike = null) {
		let datePart = this.formatSessionDate(dateLike);
		let hash = "";
		while (hash.length < 8) {
			hash += Math.random().toString(16).slice(2);
		}
		return `${hash.slice(0, 8)}-${datePart}`;
	},

	formatSessionDate(dateLike = null) {
		let date = dateLike ? new Date(dateLike) : new Date();
		if (Number.isNaN(date.getTime())) {
			date = new Date();
		}
		let year = String(date.getFullYear());
		let month = String(date.getMonth() + 1).padStart(2, "0");
		let day = String(date.getDate()).padStart(2, "0");
		return `${year}${month}${day}`;
	},

	setStringPref(name, value) {
		Zotero.Prefs.set(this.PREF_BRANCH + name, String(value || ""), true);
	},

	getNumberPref(name, defaultValue = 0) {
		let raw = Zotero.Prefs.get(this.PREF_BRANCH + name, true);
		if (raw === undefined || raw === null || raw === "") {
			return Number(defaultValue) || 0;
		}
		let value = Number(raw);
		return Number.isFinite(value) ? value : (Number(defaultValue) || 0);
	},

	getBoolPref(name, defaultValue = false) {
		let value = Zotero.Prefs.get(this.PREF_BRANCH + name, true);
		if (value === undefined || value === null || value === "") {
			return !!defaultValue;
		}
		return !!value;
	},

	setBoolPref(name, value) {
		Zotero.Prefs.set(this.PREF_BRANCH + name, !!value, true);
	},

	createDefaultConversationRuntimeConfig() {
		return {
			enabledTools: {
				search_library_items: false,
				get_article_content: false
			},
			regularItemContextMode: this.DEFAULT_REGULAR_ITEM_CONTEXT_MODE
		};
	},

	cloneConversationRuntimeConfig(config = null) {
		let base = config || this.createDefaultConversationRuntimeConfig();
		return {
			enabledTools: {
				search_library_items: !!base?.enabledTools?.search_library_items,
				get_article_content: !!base?.enabledTools?.get_article_content
			},
			regularItemContextMode: this.normalizeRegularItemContextMode(base?.regularItemContextMode)
		};
	},

	getConversationRuntimeConfig(state, sessionID = null) {
		let resolvedSessionID = sessionID || state?.currentSession?.data?.sessionID || "";
		if (!resolvedSessionID) {
			return this.createDefaultConversationRuntimeConfig();
		}
		if (!state.sessionRuntimeOptions.has(resolvedSessionID)) {
			state.sessionRuntimeOptions.set(resolvedSessionID, this.createDefaultConversationRuntimeConfig());
		}
		return state.sessionRuntimeOptions.get(resolvedSessionID);
	},

	normalizeRegularItemContextMode(value) {
		return String(value || "").trim() === "summary" ? "summary" : this.DEFAULT_REGULAR_ITEM_CONTEXT_MODE;
	},

	getWindowConversationRuntimeConfig(window = null) {
		let state = window ? this.windows.get(window) : null;
		if (!state) return this.createDefaultConversationRuntimeConfig();
		return this.getConversationRuntimeConfig(state);
	},

	getPendingToolMenuConfig(state) {
		if (!state.pendingToolMenuConfig) {
			state.pendingToolMenuConfig = this.cloneConversationRuntimeConfig(this.getConversationRuntimeConfig(state));
		}
		return state.pendingToolMenuConfig;
	},

	getToolMenuEntries(window = null, state = null) {
		let mineru = this.getMineruRuntime(window);
		let config = state ? this.getConversationRuntimeConfig(state) : this.getWindowConversationRuntimeConfig(window);
		return [
			{
				id: "search_library_items",
				label: "搜索文章",
				description: "按关键词、标题、作者在当前 Zotero 库里检索文献。",
				enabled: !!config.enabledTools.search_library_items,
				available: true
			},
			{
				id: "get_article_content",
				label: "获取文章内容",
				description: "读取文章正文。缺少解析结果时，先确认是否上传 PDF 到 MinerU。",
				enabled: !!config.enabledTools.get_article_content,
				available: !!mineru,
				unavailableReason: "需要已加载 zotero-mineru 插件"
			}
		];
	},

	buildEnabledToolDefinitions(window = null, state = null) {
		return this.getToolMenuEntries(window, state)
			.filter((tool) => tool.available && tool.enabled)
			.map((tool) => {
				if (tool.id === "search_library_items") {
					return {
						type: "function",
						function: {
							name: tool.id,
							description: "Search Zotero library items by keywords, title, author, or year. Use this first when the user wants to find a paper in the local library.",
							parameters: {
								type: "object",
								properties: {
									query: { type: "string", description: "General keywords for title, author, or year." },
									title: { type: "string", description: "Paper title or part of a title." },
									author: { type: "string", description: "Author name." },
									year: { type: "string", description: "Publication year." },
									limit: { type: "integer", minimum: 1, maximum: 10, description: "Maximum number of results to return." }
								},
								additionalProperties: false
							}
						}
					};
				}
				return {
					type: "function",
					function: {
						name: tool.id,
						description: "Get the article text for one Zotero library item. If MinerU Markdown is missing, parse the first PDF with zotero-mineru first.",
						parameters: {
							type: "object",
							properties: {
								itemRef: { type: "string", description: "Stable item reference returned by search_library_items, in libraryID:key format." }
							},
							required: ["itemRef"],
							additionalProperties: false
						}
					}
				};
			});
	},

	clampChatHistoryMessageCount(value) {
		let normalized = Math.round(Number(value));
		if (!Number.isFinite(normalized)) normalized = this.DEFAULT_CHAT_HISTORY_MESSAGE_COUNT;
		return Math.max(this.MIN_CHAT_HISTORY_MESSAGE_COUNT, Math.min(this.MAX_CHAT_HISTORY_MESSAGE_COUNT, normalized));
	},

	getChatHistoryMessageCount() {
		return this.clampChatHistoryMessageCount(this.getNumberPref("chatHistoryMessageCount", this.DEFAULT_CHAT_HISTORY_MESSAGE_COUNT));
	},

	setChatHistoryMessageCount(value) {
		Zotero.Prefs.set(this.PREF_BRANCH + "chatHistoryMessageCount", this.clampChatHistoryMessageCount(value), true);
	},

	clampLLMTemperature(value) {
		let normalized = Number(value);
		if (!Number.isFinite(normalized)) normalized = this.DEFAULT_LLM_TEMPERATURE;
		normalized = Math.round(normalized * 10) / 10;
		return Math.max(this.MIN_LLM_TEMPERATURE, Math.min(this.MAX_LLM_TEMPERATURE, normalized));
	},

	getLLMTemperature() {
		return this.clampLLMTemperature(this.getNumberPref("llmTemperature", this.DEFAULT_LLM_TEMPERATURE));
	},

	setLLMTemperature(value) {
		Zotero.Prefs.set(this.PREF_BRANCH + "llmTemperature", this.clampLLMTemperature(value), true);
	}
};

Object.assign(
	ZoteroCopilot,
	globalThis.ZoteroCopilotMarkdownCore || {},
	globalThis.ZoteroCopilotMarkdownRender || {},
	globalThis.ZoteroCopilotMarkdownCopy || {}
);
