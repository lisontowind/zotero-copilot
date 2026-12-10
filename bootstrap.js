var ZoteroCopilot;
var ZoteroCopilotKaTeX;
var ZoteroCopilotMarked;

function log(msg) {
	Zotero.debug("Zotero Copilot: " + msg);
}

function resolveKatexRuntime(scope) {
	let candidates = [
		globalThis.ZoteroCopilotKaTeX,
		globalThis.katex,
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
	];
	for (let candidate of candidates) {
		if (candidate?.renderToString || candidate?.render) {
			return candidate;
		}
	}
	return null;
}

function install({ version } = {}) {
	log(version ? `Installed ${version}` : "Installed");
}

async function startup({ id, version, rootURI }) {
	log("Starting " + version);
	await Zotero.initializationPromise;

	try {
		let katexScope = {
			module: { exports: {} },
			exports: {}
		};
		Services.scriptloader.loadSubScript(rootURI + "vendor/katex/katex.min.js", katexScope);
		ZoteroCopilotKaTeX = resolveKatexRuntime(katexScope);
		globalThis.ZoteroCopilotKaTeX = ZoteroCopilotKaTeX;
	}
	catch (e) {
		log(`KaTeX load failed: ${e}`);
		Zotero.logError(e);
	}

	try {
		let markedScope = {
			module: { exports: {} },
			exports: {}
		};
		Services.scriptloader.loadSubScript(rootURI + "vendor/marked/marked.umd.js", markedScope);
		ZoteroCopilotMarked = markedScope.module?.exports?.marked
			|| markedScope.exports?.marked
			|| markedScope.marked
			|| globalThis.marked
			|| null;
		globalThis.ZoteroCopilotMarked = ZoteroCopilotMarked;
	}
	catch (e) {
		log(`Marked load failed: ${e}`);
		Zotero.logError(e);
	}

	try {
		let prefPaneCandidates = [
			{
				id: "zotero-copilot-prefpane",
				pluginID: id,
				src: rootURI + "preferences.xhtml",
				scripts: [rootURI + "preferences.js"],
				stylesheets: [rootURI + "preferences.css"],
				label: "Copilot",
				image: rootURI + "icon.svg"
			},
			{
				id: "zotero-copilot-prefpane",
				pluginID: id,
				src: "preferences.xhtml",
				scripts: [rootURI + "preferences.js"],
				stylesheets: [rootURI + "preferences.css"],
				label: "Copilot",
				image: "icon.svg"
			},
			{
				id: "zotero-copilot-prefpane",
				pluginID: id,
				src: "preferences.xhtml",
				label: "Copilot",
				image: "icon.svg"
			}
		];
		let prefRegistered = false;
		for (let options of prefPaneCandidates) {
			try {
				await Zotero.PreferencePanes.register(options);
				prefRegistered = true;
				break;
			}
			catch (e) {
				log(`Preference pane registration attempt failed: ${e}`);
			}
		}
		if (!prefRegistered) {
			throw new Error("All preference pane registration attempts failed");
		}
	}
	catch (e) {
		log(`Preference pane registration failed: ${e}`);
		Zotero.logError(e);
	}

	Services.scriptloader.loadSubScript(rootURI + "markdown/core.js");
	Services.scriptloader.loadSubScript(rootURI + "markdown/render.js");
	Services.scriptloader.loadSubScript(rootURI + "markdown/copy.js");
	Services.scriptloader.loadSubScript(rootURI + "session-store.js");
	Services.scriptloader.loadSubScript(rootURI + "copilot.js");
	Services.scriptloader.loadSubScript(rootURI + "reading-notes.js");
	ZoteroCopilot.init({ id, version, rootURI });
	ZoteroCopilot.addToAllWindows();
	await ZoteroCopilot.main();
}

function onMainWindowLoad({ window }) {
	ZoteroCopilot?.addToWindow(window);
}

function onMainWindowUnload({ window }) {
	ZoteroCopilot?.removeFromWindow(window);
}

async function shutdown({ version } = {}) {
	log(version ? `Shutting down ${version}` : "Shutting down");
	await ZoteroCopilot?.shutdown();
	ZoteroCopilot = undefined;
	ZoteroCopilotKaTeX = undefined;
	ZoteroCopilotMarked = undefined;
	delete globalThis.ZoteroCopilotKaTeX;
	delete globalThis.ZoteroCopilotMarked;
}

function uninstall({ version } = {}) {
	log(version ? `Uninstalled ${version}` : "Uninstalled");
}
