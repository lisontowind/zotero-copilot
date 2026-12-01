"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

const htmlNamespace = "http://www.w3.org/1999/xhtml";
const source = fs.readFileSync(path.join(__dirname, "..", "preferences.js"), "utf8");

class Element {
	constructor(localName, namespaceURI) {
		this.localName = localName;
		this.namespaceURI = namespaceURI;
		this.children = [];
		this.style = {};
		if (namespaceURI === htmlNamespace) this.dataset = {};
	}

	set textContent(text) {
		this.text = text;
		this.children.length = 0;
	}

	get textContent() {
		return this.text;
	}

	setAttribute(name, value) {
		this[name] = value;
	}

	appendChild(child) {
		this.children.push(child);
	}

	querySelectorAll(selector) {
		assert.equal(selector, ".copilot-model-picker-item");
		return this.children.filter((child) => child.class === "copilot-model-picker-item");
	}

	focus() {}
}

test("fetching provider models opens a searchable picker and saves only checked models", async () => {
	const elements = new Map([
		["copilot-model-picker", "div"],
		["copilot-model-picker-list", "div"],
		["copilot-model-picker-empty", "div"],
		["copilot-model-picker-summary", "p"],
		["copilot-model-picker-search", "input"],
		["copilot-status", "span"]
	].map(([id, tag]) => [id, new Element(tag, htmlNamespace)]));
	const dialog = elements.get("copilot-model-picker");
	const list = elements.get("copilot-model-picker-list");
	const search = elements.get("copilot-model-picker-search");
	const empty = elements.get("copilot-model-picker-empty");
	const status = elements.get("copilot-status");
	dialog.hidden = true;

	const document = {
		getElementById: (id) => elements.get(id) || null,
		createElementNS: (namespace, tag) => new Element(tag, namespace),
		querySelectorAll(selector) {
			assert.equal(selector, "#copilot-model-picker-list input[type='checkbox']:checked");
			return list.children.flatMap((row) => row.children).filter((child) =>
				child.namespaceURI === htmlNamespace && child.localName === "input"
				&& child.type === "checkbox" && child.checked);
		}
	};
	const provider = { id: "provider-a", name: "Provider A", apiBaseURL: "https://example.invalid/v1", apiKey: "test" };
	const otherProvider = { ...provider, id: "provider-b", name: "Provider B" };
	const savedValues = new Map();
	const requests = [];
	const scope = {
		window: {},
		document,
		Zotero: { Prefs: { get: (key) => savedValues.get(key), set: (key, value) => savedValues.set(key, value) } },
		async fetch(url, { method, headers }) {
			requests.push([url, method, headers.Authorization]);
			return new Response(JSON.stringify({
				data: [{ id: "alpha" }, { id: "beta" }, { id: "saved" }, { id: "alpha" }]
			}));
		}
	};
	vm.runInNewContext(source, scope, { filename: "preferences.js" });
	const preferences = scope.window.ZoteroCopilotPreferences;
	preferences.saveStore([provider, otherProvider], [
		{ id: "saved-model", providerID: provider.id, model: "saved" },
		{ id: "other-model", providerID: otherProvider.id, model: "alpha" }
	]);
	for (const { id, key } of preferences.PROVIDER_FIELDS) {
		const field = new Element("input", htmlNamespace);
		field.value = provider[key] || "";
		elements.set(id, field);
	}
	preferences.currentProviderID = provider.id;

	await preferences.openFetchModelsDialog();
	assert.deepEqual(requests, [["https://example.invalid/v1/models", "GET", "Bearer test"]]);
	assert.equal(dialog.hidden, false, status.textContent);
	assert.equal(elements.get("copilot-model-picker-summary").textContent, "供应商：Provider A");
	assert.deepEqual(list.children.map((row) => row.children[1].textContent), ["alpha", "beta"]);
	const [alpha, beta] = list.children;
	assert.deepEqual([alpha, ...alpha.children].map((element) => element.namespaceURI), Array(3).fill(htmlNamespace));
	assert.equal(search.disabled, false);

	preferences.filterModelPickerList("ALPHA");
	assert.equal(alpha.style.display, "");
	assert.equal(beta.style.display, "none");
	alpha.children[0].checked = true;
	preferences.addSelectedModels();
	assert.equal(dialog.hidden, true);
	assert.deepEqual(Array.from(preferences.getModelsForProvider(provider.id), (model) => model.model), ["alpha", "saved"]);
	assert.deepEqual(Array.from(preferences.getModelsForProvider(otherProvider.id), (model) => model.model), ["alpha"]);

	await preferences.openFetchModelsDialog();
	assert.equal(dialog.hidden, false, status.textContent);
	assert.equal(list.children.length, 1);
	assert.equal(list.children[0].children[1].textContent, "beta");
	list.children[0].children[0].checked = true;
	preferences.addSelectedModels();

	await preferences.openFetchModelsDialog();
	assert.equal(dialog.hidden, false, status.textContent);
	assert.equal(list.children.length, 0);
	assert.equal(search.disabled, true);
	assert.match(empty.textContent, /没有可添加的新模型/);
});
