"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

let DatabaseSync;
try { ({ DatabaseSync } = require("node:sqlite")); }
catch (error) { if (error.code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw error; }

const source = fs.readFileSync(path.join(__dirname, "..", "session-store.js"), "utf8");
const Store = vm.runInNewContext(`${source}\nZoteroCopilotSessionStore;`);
const document = { id: "group:10:ABCDEFGH", itemKey: "ABCDEFGH", title: "An article" };
const message = (id, role = "user") => ({ messageID: id, role, content: id });
const data = (sessionID, messages = [], owner = null) => ({
	sessionID, updatedAt: "2026-12-08T00:00:00.000Z", title: sessionID, document: owner, messages
});
const plain = value => JSON.parse(JSON.stringify(value));

async function open(filename = ":memory:") {
	const db = new DatabaseSync(filename);
	const statements = [];
	const store = new Store({
		async queryAsync(sql, params = []) {
			statements.push(sql);
			const statement = db.prepare(sql);
			if (/^(SELECT|PRAGMA)\b/i.test(sql)) return statement.all(...params);
			statement.run(...params);
		},
		async executeTransaction(task) {
			db.exec("BEGIN");
			try {
				const result = await task();
				db.exec("COMMIT");
				return result;
			}
			catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
		async closeDatabase() { db.close(); }
	});
	await store.initialize();
	return { store, statements, db };
}

test("reading sessions are unique per document and lists read only metadata", { skip: !DatabaseSync }, async () => {
	const { store, statements } = await open();
	try {
		const [first, second] = await Promise.all([store.create(data("reading", [message("question")], document)),
			store.create(data("other-reading", [], document))]);
		await store.create(data("independent", [message("general")]));
		assert.equal(second.data.sessionID, first.data.sessionID);
		const beforeListing = statements.length;
		const reading = await store.list(true);
		const independent = await store.list(false);
		assert.deepEqual(plain(reading.map(note => note.data.sessionID)), ["reading"]);
		assert.deepEqual(plain(independent.map(note => note.data.sessionID)), ["independent"]);
		assert.ok(reading.every(note => !Object.hasOwn(note.data, "messages")));
		assert.ok(statements.slice(beforeListing).every(sql => !sql.includes("messages")));
		assert.equal((await store.loadReading(document.id)).data.messages[0].content, "question");
	}
	finally { await store.close(); }
});

test("empty chats are dropped on creation, upgrade, legacy import and backup restore", { skip: !DatabaseSync }, async () => {
	const { store, db } = await open();
	try {
		assert.equal(await store.create(data("empty")), null);
		assert.equal(await store.create(data("empty-note", [], document)), null);
		const kept = await store.create(data("kept", [message("saved")]));
		const stale = data("old-empty");
		db.prepare("INSERT INTO sessions (id, updatedAt, metadata) VALUES (?, ?, ?)").run(stale.sessionID, stale.updatedAt, JSON.stringify(stale));
		await store.initialize();
		assert.equal(await store.load(stale.sessionID), null);
		assert.equal((await store.load("kept")).data.messages[0].content, "saved");
		kept.data.messages.length = 0;
		await assert.rejects(store.save(kept, { from: 0 }), /空白会话/);
		assert.equal((await store.load("kept")).data.messages.length, 1);
		await store.importLegacy(async function* () {
			yield data("legacy-empty");
			yield data("duplicate");
			yield data("duplicate", [message("preserved history")]);
		});
		assert.equal(await store.load("legacy-empty"), null);
		assert.equal((await store.load("duplicate")).data.messages[0].content, "preserved history");
		const backup = await store.backup();
		backup.sessions.push(data("backup-empty"));
		assert.ok(Store.parseBackup(JSON.stringify(backup)).sessions.every(entry => entry.messages.length));
		await store.restore(backup, async () => {});
		assert.equal(await store.load("backup-empty"), null);
		assert.equal((await store.list(false)).length, 2);
	}
	finally { await store.close(); }
});

test("a database copy preserves the source and includes reading notes and migration metadata", { skip: !DatabaseSync }, async () => {
	const { store } = await open();
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-sqlite-test-"));
	const filename = path.join(directory, "reading.sqlite");
	try {
		await store.importLegacy(async function* () { yield data("legacy", [message("old")]); });
		await store.create(data("reading", [message("note")], document));
		await store.copyTo(filename);
		await assert.rejects(store.copyTo(filename), /exist/i);
		const { store: copied } = await open(filename);
		try {
			await copied.verify();
			assert.deepEqual(plain(await copied.backup()), plain(await store.backup()));
			await copied.importLegacy(async function* () { throw new Error("migration marker was lost"); });
		}
		finally { await copied.close(); }
	}
	finally {
		await store.close();
		if (fs.existsSync(filename)) fs.unlinkSync(filename);
		fs.rmdirSync(directory);
	}
});

test("checkpointing before a database move preserves WAL-backed conversation history", { skip: !DatabaseSync }, async () => {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), "copilot-wal-test-"));
	const source = path.join(folder, "source.sqlite");
	const target = path.join(folder, "target.sqlite");
	try {
		const { store, db } = await open(source);
		try {
			db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
			await store.create(data("reading", [message("saved to WAL")], document));
			assert.ok(fs.statSync(`${source}-wal`).size > 0);
			await store.checkpointForMove();
			assert.equal(fs.statSync(`${source}-wal`).size, 0);
		}
		finally { await store.close(); }
		fs.renameSync(source, target);
		const { store: moved } = await open(target);
		try {
			assert.equal((await moved.loadReading(document.id)).data.messages[0].content, "saved to WAL");
		}
		finally { await moved.close(); }
	}
	finally {
		for (const name of fs.readdirSync(folder)) fs.unlinkSync(path.join(folder, name));
		fs.rmdirSync(folder);
	}
});

test("message edits are incremental and reject stale windows", { skip: !DatabaseSync }, async () => {
	const { store, statements, db } = await open();
	try {
		const session = await store.create(data("chat", [message("first"), message("answer", "assistant")]));
		const stale = await store.load("chat");
		const beforeAppend = statements.length;
		session.data.messages.push(message("new"));
		session.revision = await store.save(session, { from: 2 });
		assert.equal(statements.slice(beforeAppend).filter(sql => sql.startsWith("INSERT INTO messages")).length, 1);
		await assert.rejects(store.save(stale, { from: 0 }), /其他窗口/);
		session.data.messages[1] = message("edited", "assistant");
		session.revision = await store.save(session, { from: 1, to: 2 });
		assert.deepEqual(plain((await store.load("chat")).data.messages.map(entry => entry.content)), ["first", "edited", "new"]);
		session.data.messages.length = 1;
		session.revision = await store.save(session, { from: 1 });
		assert.equal((await store.load("chat")).data.messages.length, 1);
		await store.remove("chat", session.revision);
		assert.equal(db.prepare("SELECT COUNT(*) AS total FROM messages").get().total, 0);
	}
	finally { await store.close(); }
});

test("import and restore roll back on failure and preserve legacy sources and reading associations", { skip: !DatabaseSync }, async () => {
	const { store, db } = await open();
	const legacy = async function* () {
		yield data("legacy", [{ ...message("old"), sourceRefs: [{ textSnapshot: "excerpt" }] }], document);
		yield data("legacy", [message("duplicate")]);
	};
	try {
		await assert.rejects(store.importLegacy(async function* () {
			yield* legacy();
			throw new Error("input unavailable");
		}), /input unavailable/);
		assert.equal((await store.list(false)).length, 0);
		await store.importLegacy(legacy);
		await store.importLegacy(async function* () { throw new Error("unexpected second import"); });
		assert.equal((await store.list(true)).length, 0);
		assert.equal((await store.load("legacy")).data.messages[0].sourceRefs[0].textSnapshot, "excerpt");
		await store.create(data("reading", [message("saved note")], document));
		const backup = Store.parseBackup(JSON.stringify(await store.backup()));
		await store.create(data("new", [message("must stay after failed restore")]));
		await assert.rejects(store.restore(backup, async () => { throw new Error("backup disk full"); }), /backup disk full/);
		assert.ok(await store.load("new"));
		db.exec("CREATE TRIGGER reject_restore BEFORE INSERT ON sessions WHEN NEW.id = 'reading' BEGIN SELECT RAISE(ABORT, 'test failure'); END");
		await assert.rejects(store.restore(backup, async () => {}), /test failure/);
		assert.ok(await store.load("new"));
		db.exec("DROP TRIGGER reject_restore");
		let recovery;
		await store.restore(backup, async snapshot => { recovery = snapshot; });
		assert.ok(recovery.sessions.some(entry => entry.sessionID === "new"));
		assert.equal(await store.load("new"), null);
		assert.equal((await store.loadReading(document.id)).data.messages[0].content, "saved note");
	}
	finally { await store.close(); }
});
