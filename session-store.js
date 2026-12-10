var ZoteroCopilotSessionStore = class {
	constructor(db) {
		this.db = db;
		this.tail = Promise.resolve();
	}

	run(task) {
		const result = this.tail.then(task);
		this.tail = result.catch(() => {});
		return result;
	}

	query(sql, params) {
		return this.db.queryAsync(sql, params, { debug: false, debugParams: false });
	}

	async initialize() {
		await this.query("PRAGMA foreign_keys = ON");
		await this.db.executeTransaction(async () => {
			await this.query(`CREATE TABLE IF NOT EXISTS sessions (
				id TEXT PRIMARY KEY NOT NULL, documentID TEXT UNIQUE, updatedAt TEXT NOT NULL,
				metadata TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
			)`);
			await this.query(`CREATE INDEX IF NOT EXISTS session_list ON sessions (updatedAt DESC, id)`);
			await this.query(`CREATE TABLE IF NOT EXISTS messages (
				sessionID TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
				position INTEGER NOT NULL, role TEXT, body TEXT NOT NULL,
				PRIMARY KEY (sessionID, position)
			) WITHOUT ROWID`);
			await this.query("CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
			await this.query("DELETE FROM sessions WHERE NOT EXISTS (SELECT 1 FROM messages WHERE messages.sessionID = sessions.id)");
		});
	}

	verify({ integrity = true } = {}) {
		return this.run(async () => {
			await this.query("SELECT id, documentID, updatedAt, metadata, revision FROM sessions LIMIT 0");
			await this.query("SELECT sessionID, position, role, body FROM messages LIMIT 0");
			await this.query("SELECT name, value FROM settings LIMIT 0");
			if (integrity) {
				const [result] = await this.query("PRAGMA quick_check(1)");
				if (result?.quick_check !== "ok") throw new Error("SQLite integrity check failed");
			}
		});
	}

	copyTo(path) {
		return this.run(() => this.query("VACUUM INTO ?", [path]));
	}

	checkpointForMove() {
		return this.run(async () => {
			const [result] = await this.query("PRAGMA wal_checkpoint(TRUNCATE)");
			if (result?.busy !== 0) throw new Error("旧对话数据库正在使用，请重启 Zotero 后重试");
		});
	}

	readHeader(row) {
		return { data: JSON.parse(row.metadata), revision: row.revision };
	}

	list(reading) {
		return this.run(async () => {
			const condition = reading ? "documentID IS NOT NULL" : "documentID IS NULL";
			const rows = await this.query(`SELECT metadata, revision FROM sessions WHERE ${condition} ORDER BY updatedAt DESC, id`);
			return rows.map(row => this.readHeader(row));
		});
	}

	async readSession(column, value, firstUserOnly = false) {
		const [row] = await this.query(`SELECT id, metadata, revision FROM sessions WHERE ${column} = ?`, [value]);
		if (!row) return null;
		const session = this.readHeader(row);
		const filter = firstUserOnly ? " AND role = 'user' ORDER BY position LIMIT 1" : " ORDER BY position";
		const messages = await this.query(`SELECT body FROM messages WHERE sessionID = ?${filter}`, [row.id]);
		session.data.messages = messages.map(entry => JSON.parse(entry.body));
		return session;
	}

	load(id, firstUserOnly = false) {
		return this.run(() => this.readSession("id", id, firstUserOnly));
	}

	loadReading(documentID) {
		return this.run(() => this.readSession("documentID", documentID));
	}

	async insert(data) {
		const { messages, ...metadata } = data;
		if (!messages.length) return false;
		await this.query("INSERT INTO sessions (id, documentID, updatedAt, metadata) VALUES (?, ?, ?, ?)",
			[data.sessionID, data.document?.id ?? null, data.updatedAt, JSON.stringify(metadata)]);
		await this.writeMessages(data.sessionID, messages, 0, messages.length);
		return true;
	}

	async writeMessages(id, messages, from, to) {
		for (let position = from; position < to; position++) {
			const message = messages[position];
			await this.query(`INSERT INTO messages (sessionID, position, role, body) VALUES (?, ?, ?, ?)
				ON CONFLICT (sessionID, position) DO UPDATE SET role=excluded.role, body=excluded.body`,
				[id, position, message?.role ?? null, JSON.stringify(message)]);
		}
	}

	create(data) {
		return this.run(() => this.db.executeTransaction(async () => {
			if (data.document) {
				const existing = await this.readSession("documentID", data.document.id);
				if (existing) return existing;
			}
			return await this.insert(data) ? { data, revision: 0 } : null;
		}));
	}

	save(session, change = null) {
		const { messages, ...metadata } = session.data;
		const { sessionID, updatedAt } = metadata;
		return this.run(() => this.db.executeTransaction(async () => {
			if (!messages.length) throw new Error("空白会话不能保存");
			const [row] = await this.query("SELECT revision FROM sessions WHERE id = ?", [sessionID]);
			if (!row || row.revision !== session.revision) {
				throw new Error("会话已在其他窗口变更，请重新打开后再试");
			}
			await this.query("UPDATE sessions SET updatedAt = ?, metadata = ?, revision = revision + 1 WHERE id = ?",
				[updatedAt, JSON.stringify(metadata), sessionID]);
			if (change) {
				if (change.to === undefined) {
					await this.query("DELETE FROM messages WHERE sessionID = ? AND position >= ?", [sessionID, change.from]);
				}
				await this.writeMessages(sessionID, messages, change.from, change.to ?? messages.length);
			}
			return row.revision + 1;
		}));
	}

	remove(id, revision) {
		return this.run(() => this.db.executeTransaction(async () => {
			const [row] = await this.query("SELECT revision FROM sessions WHERE id = ?", [id]);
			if (!row) return;
			if (revision !== row.revision) throw new Error("会话已在其他窗口变更，请刷新后再试");
			await this.query("DELETE FROM sessions WHERE id = ?", [id]);
		}));
	}

	importLegacy(readSessions) {
		return this.run(() => this.db.executeTransaction(async () => {
			if ((await this.query("SELECT value FROM settings WHERE name = 'legacyImported'")).length) return;
			const existing = new Set((await this.query("SELECT id FROM sessions")).map(row => row.id));
			for await (const data of readSessions()) {
				if (existing.has(data.sessionID)) continue;
				const { document, ...independent } = data;
				if (await this.insert(independent)) existing.add(data.sessionID);
			}
			await this.query("INSERT INTO settings VALUES ('legacyImported', '1')");
		}));
	}

	async readBackup() {
		const rows = await this.query("SELECT id, metadata FROM sessions ORDER BY id");
		const sessions = new Map(rows.map(row => [row.id, { ...JSON.parse(row.metadata), messages: [] }]));
		for (const row of await this.query("SELECT sessionID, body FROM messages ORDER BY sessionID, position")) {
			sessions.get(row.sessionID).messages.push(JSON.parse(row.body));
		}
		return { format: "zotero-copilot-backup", version: 1, sessions: Array.from(sessions.values()) };
	}

	backup() {
		return this.run(() => this.readBackup());
	}

	static parseBackup(text) {
		const backup = JSON.parse(text);
		const invalid = () => new Error("无法识别此 Copilot 备份，或文件内容已损坏");
		if (backup?.format !== "zotero-copilot-backup" || backup.version !== 1 || !Array.isArray(backup.sessions)) {
			throw invalid();
		}
		const sessions = new Set();
		const documents = new Set();
		for (const data of backup.sessions) {
			if (typeof data?.sessionID !== "string" || !data.sessionID.trim() || sessions.has(data.sessionID)
				|| typeof data.updatedAt !== "string" || !Array.isArray(data.messages)
				|| data.messages.some(message => !message || typeof message !== "object" || Array.isArray(message))) {
				throw invalid();
			}
			sessions.add(data.sessionID);
			const document = data.document;
			if (document != null) {
				if (typeof document.id !== "string" || typeof document.itemKey !== "string" || typeof document.title !== "string"
					|| !document.id.endsWith(`:${document.itemKey}`) || !document.itemKey
					|| !/^(personal|group:\d+|library:\d+):[^:]+$/.test(document.id)
					|| documents.has(document.id)) throw invalid();
				documents.add(document.id);
			}
		}
		return { ...backup, sessions: backup.sessions.filter(data => data.messages.length) };
	}

	restore(backup, saveRecoveryCopy) {
		return this.run(async () => {
			await saveRecoveryCopy(await this.readBackup());
			await this.db.executeTransaction(async () => {
				await this.query("DELETE FROM sessions");
				for (const data of backup.sessions) await this.insert(data);
				await this.query("INSERT OR IGNORE INTO settings VALUES ('legacyImported', '1')");
			});
		});
	}

	close() {
		return this.run(() => this.db.closeDatabase(true));
	}
};
