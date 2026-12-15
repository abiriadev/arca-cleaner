import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'

export type PostStatus =
	| 'discovered' // found in listing, not yet archived
	| 'archived' // archive complete and verified on disk
	| 'deleted' // delete confirmed (post URL now 404 / gone)
	| 'gone' // post vanished before we could archive it (already deleted?)
	| 'skipped' // author mismatch or filtered out; never deleted
	| 'failed' // repeated failure; needs a look

export interface PostRow {
	id: number
	board: string | null
	board_name: string | null
	search_board: string
	nickname: string
	title: string | null
	author: string | null
	category: string | null
	created_at: string | null
	status: PostStatus
	archive_dir: string | null
	json: string | null
	error: string | null
	attempts: number
	discovered_at: string
	archived_at: string | null
	deleted_at: string | null
	deleted_verified_at: string | null
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS posts (
	id INTEGER PRIMARY KEY,
	board TEXT,
	board_name TEXT,
	search_board TEXT NOT NULL,
	nickname TEXT NOT NULL,
	title TEXT,
	author TEXT,
	category TEXT,
	created_at TEXT,
	status TEXT NOT NULL DEFAULT 'discovered',
	archive_dir TEXT,
	json TEXT,
	error TEXT,
	attempts INTEGER NOT NULL DEFAULT 0,
	discovered_at TEXT NOT NULL,
	archived_at TEXT,
	deleted_at TEXT,
	deleted_verified_at TEXT
);
CREATE INDEX IF NOT EXISTS posts_status ON posts(status);
CREATE INDEX IF NOT EXISTS posts_nickname ON posts(nickname);

CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
	post_id UNINDEXED, title, content, comments, tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS media (
	post_id INTEGER NOT NULL,
	url TEXT NOT NULL,
	kind TEXT NOT NULL,
	local_path TEXT,
	bytes INTEGER,
	content_type TEXT,
	ok INTEGER NOT NULL,
	PRIMARY KEY (post_id, url)
);

CREATE TABLE IF NOT EXISTS events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	ts TEXT NOT NULL,
	post_id INTEGER,
	kind TEXT NOT NULL,
	detail TEXT
);

CREATE TABLE IF NOT EXISTS comments (
	id INTEGER PRIMARY KEY,
	post_id INTEGER NOT NULL,
	board TEXT NOT NULL,
	board_name TEXT,
	profile TEXT NOT NULL,
	author TEXT,
	post_title TEXT,
	excerpt TEXT,
	text TEXT,
	html TEXT,
	created_at TEXT,
	-- found → archived → deleted; or gone / failed / skipped
	status TEXT NOT NULL DEFAULT 'found',
	source TEXT NOT NULL DEFAULT 'profile', -- 'profile' or 'post-sweep'
	archive_dir TEXT,
	error TEXT,
	attempts INTEGER NOT NULL DEFAULT 0,
	found_at TEXT NOT NULL,
	archived_at TEXT,
	deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS comments_status ON comments(status);
CREATE INDEX IF NOT EXISTS comments_post ON comments(post_id);

CREATE VIRTUAL TABLE IF NOT EXISTS comments_fts USING fts5(
	comment_id UNINDEXED, text, post_title, tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS discovery (
	nickname TEXT NOT NULL,
	search_board TEXT NOT NULL,
	last_page INTEGER NOT NULL DEFAULT 0,
	completed_at TEXT,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (nickname, search_board)
);

CREATE TABLE IF NOT EXISTS runs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	started_at TEXT NOT NULL,
	finished_at TEXT,
	command TEXT NOT NULL,
	args TEXT
);
`

export type CommentStatus =
	'found' | 'archived' | 'deleted' | 'gone' | 'failed' | 'skipped'

export interface CommentRow {
	id: number
	post_id: number
	board: string
	board_name: string | null
	profile: string
	author: string | null
	post_title: string | null
	excerpt: string | null
	text: string | null
	html: string | null
	created_at: string | null
	status: CommentStatus
	source: 'profile' | 'post-sweep'
	archive_dir: string | null
	error: string | null
	attempts: number
	found_at: string
	archived_at: string | null
	deleted_at: string | null
}

export class Db {
	readonly db: Database.Database

	/**
	 * `readonly` opens an existing database without touching the schema, so
	 * a viewer can run alongside an active run (WAL allows concurrent readers).
	 */
	constructor(file: string, opts: { readonly?: boolean } = {}) {
		if (opts.readonly) {
			this.db = new Database(file, {
				readonly: true,
				fileMustExist: true,
			})
			this.db.pragma('busy_timeout = 5000')
			return
		}
		fs.mkdirSync(path.dirname(file), { recursive: true })
		this.db = new Database(file)
		this.db.pragma('journal_mode = WAL')
		this.db.pragma('synchronous = NORMAL')
		this.db.exec(SCHEMA)
	}

	close() {
		this.db.close()
	}

	event(kind: string, postId: number | null, detail?: unknown) {
		this.db
			.prepare(
				'INSERT INTO events (ts, post_id, kind, detail) VALUES (?, ?, ?, ?)',
			)
			.run(
				now(),
				postId,
				kind,
				detail === undefined
					? null
					: typeof detail === 'string'
						? detail
						: JSON.stringify(detail),
			)
	}

	startRun(command: string, args: unknown): number {
		const r = this.db
			.prepare(
				'INSERT INTO runs (started_at, command, args) VALUES (?, ?, ?)',
			)
			.run(now(), command, JSON.stringify(args))
		return Number(r.lastInsertRowid)
	}

	finishRun(id: number) {
		this.db
			.prepare('UPDATE runs SET finished_at = ? WHERE id = ?')
			.run(now(), id)
	}

	/** Insert a listing hit; existing rows keep their status. Returns true if new. */
	upsertDiscovered(p: {
		id: number
		searchBoard: string
		nickname: string
		title: string
		author: string
		boardName: string | null
		category: string | null
		createdAt: string | null
	}): boolean {
		if (this.get(p.id)) return false
		this.db
			.prepare(
				`INSERT INTO posts (id, search_board, nickname, title, author, board_name, category, created_at, status, discovered_at)
				 VALUES (@id, @searchBoard, @nickname, @title, @author, @boardName, @category, @createdAt, 'discovered', @now)`,
			)
			.run({ ...p, now: now() })
		return true
	}

	discoveryProgress(
		nickname: string,
		searchBoard: string,
	): { last_page: number; completed_at: string | null } {
		return (
			(this.db
				.prepare(
					'SELECT last_page, completed_at FROM discovery WHERE nickname = ? AND search_board = ?',
				)
				.get(nickname, searchBoard) as
				| { last_page: number; completed_at: string | null }
				| undefined) ?? {
				last_page: 0,
				completed_at: null,
			}
		)
	}

	saveDiscoveryProgress(
		nickname: string,
		searchBoard: string,
		lastPage: number,
		completed: boolean,
	) {
		this.db
			.prepare(
				`INSERT INTO discovery (nickname, search_board, last_page, completed_at, updated_at) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(nickname, search_board) DO UPDATE SET last_page = excluded.last_page, completed_at = excluded.completed_at, updated_at = excluded.updated_at`,
			)
			.run(
				nickname,
				searchBoard,
				lastPage,
				completed ? now() : null,
				now(),
			)
	}

	// --- comments -------------------------------------------------------------

	getComment(id: number): CommentRow | undefined {
		return this.db
			.prepare('SELECT * FROM comments WHERE id = ?')
			.get(id) as CommentRow | undefined
	}

	/** Record a comment seen on the profile / post page; existing rows keep their state. */
	upsertComment(c: {
		id: number
		postId: number
		board: string
		boardName: string | null
		profile: string
		excerpt: string | null
		createdAt: string | null
		source: 'profile' | 'post-sweep'
	}): boolean {
		if (this.getComment(c.id)) return false
		this.db
			.prepare(
				`INSERT INTO comments (id, post_id, board, board_name, profile, excerpt, created_at, source, found_at)
				 VALUES (@id, @postId, @board, @boardName, @profile, @excerpt, @createdAt, @source, @now)`,
			)
			.run({ ...c, now: now() })
		return true
	}

	markCommentArchived(
		id: number,
		p: {
			author: string
			postTitle: string
			text: string
			html: string
			createdAt: string | null
			archiveDir: string
			board: string
		},
	) {
		const tx = this.db.transaction(() => {
			this.db
				.prepare(
					`UPDATE comments SET status = 'archived', author = ?, post_title = ?, text = ?, html = ?,
					 created_at = COALESCE(?, created_at), archive_dir = ?, board = ?, archived_at = ?, error = NULL WHERE id = ?`,
				)
				.run(
					p.author,
					p.postTitle,
					p.text,
					p.html,
					p.createdAt,
					p.archiveDir,
					p.board,
					now(),
					id,
				)
			this.db
				.prepare('DELETE FROM comments_fts WHERE comment_id = ?')
				.run(id)
			this.db
				.prepare(
					'INSERT INTO comments_fts (comment_id, text, post_title) VALUES (?, ?, ?)',
				)
				.run(id, p.text, p.postTitle)
		})
		tx()
	}

	setCommentStatus(
		id: number,
		status: CommentStatus,
		extra: Partial<CommentRow> = {},
	) {
		const fields = { status, ...extra }
		const sets = Object.keys(fields)
			.map(k => `${k} = @${k}`)
			.join(', ')
		this.db
			.prepare(`UPDATE comments SET ${sets} WHERE id = @id`)
			.run({ ...fields, id })
	}

	bumpCommentAttempts(id: number, error: string): number {
		this.db
			.prepare(
				'UPDATE comments SET attempts = attempts + 1, error = ? WHERE id = ?',
			)
			.run(error, id)
		return this.getComment(id)!.attempts
	}

	commentCounts(profile?: string): Record<string, number> {
		const rows = (
			profile
				? this.db
						.prepare(
							'SELECT status, COUNT(*) n FROM comments WHERE profile = ? GROUP BY status',
						)
						.all(profile)
				: this.db
						.prepare(
							'SELECT status, COUNT(*) n FROM comments GROUP BY status',
						)
						.all()
		) as { status: string; n: number }[]
		return Object.fromEntries(rows.map(r => [r.status, r.n]))
	}

	allComments(profile?: string): CommentRow[] {
		return (
			profile
				? this.db
						.prepare(
							'SELECT * FROM comments WHERE profile = ? ORDER BY created_at DESC',
						)
						.all(profile)
				: this.db
						.prepare(
							'SELECT * FROM comments ORDER BY created_at DESC',
						)
						.all()
		) as CommentRow[]
	}

	/** Same matching rules as `search` (phrase / FTS5 syntax / substring fallback). */
	searchComments(
		query: string,
		limit = 200,
	): (CommentRow & { snippet: string })[] {
		const raw = query.trim()
		const isFts = /["*]|\b(AND|OR|NOT|NEAR)\b/.test(raw)
		if (isFts || [...raw].length >= 3) {
			const q = isFts ? raw : `"${raw.replace(/"/g, '""')}"`
			try {
				const rows = this.db
					.prepare(
						`SELECT c.*, snippet(comments_fts, -1, char(2), char(3), '…', 24) AS snippet
						 FROM comments_fts f JOIN comments c ON c.id = f.comment_id
						 WHERE comments_fts MATCH ? ORDER BY rank LIMIT ?`,
					)
					.all(q, limit) as (CommentRow & { snippet: string })[]
				if (rows.length || isFts) return rows
			} catch (e) {
				if (isFts) throw e
			}
		}
		const like = `%${raw}%`
		return this.db
			.prepare(
				`SELECT *, substr(COALESCE(text, excerpt, ''), 1, 160) AS snippet FROM comments
				 WHERE text LIKE ? OR excerpt LIKE ? OR post_title LIKE ? ORDER BY created_at DESC LIMIT ?`,
			)
			.all(like, like, like, limit) as (CommentRow & {
			snippet: string
		})[]
	}

	get(id: number): PostRow | undefined {
		return this.db.prepare('SELECT * FROM posts WHERE id = ?').get(id) as
			PostRow | undefined
	}

	byStatus(status: PostStatus, nickname?: string, limit?: number): PostRow[] {
		let sql = 'SELECT * FROM posts WHERE status = ?'
		const params: unknown[] = [status]
		if (nickname) {
			sql += ' AND nickname = ?'
			params.push(nickname)
		}
		sql += ' ORDER BY id DESC'
		if (limit) {
			sql += ' LIMIT ?'
			params.push(limit)
		}
		return this.db.prepare(sql).all(...params) as PostRow[]
	}

	all(nickname?: string): PostRow[] {
		return (
			nickname
				? this.db
						.prepare(
							'SELECT * FROM posts WHERE nickname = ? ORDER BY id DESC',
						)
						.all(nickname)
				: this.db.prepare('SELECT * FROM posts ORDER BY id DESC').all()
		) as PostRow[]
	}

	counts(nickname?: string): Record<string, number> {
		const rows = (
			nickname
				? this.db
						.prepare(
							'SELECT status, COUNT(*) n FROM posts WHERE nickname = ? GROUP BY status',
						)
						.all(nickname)
				: this.db
						.prepare(
							'SELECT status, COUNT(*) n FROM posts GROUP BY status',
						)
						.all()
		) as { status: string; n: number }[]
		return Object.fromEntries(rows.map(r => [r.status, r.n]))
	}

	setStatus(id: number, status: PostStatus, extra: Partial<PostRow> = {}) {
		const fields = { status, ...extra }
		const sets = Object.keys(fields)
			.map(k => `${k} = @${k}`)
			.join(', ')
		this.db
			.prepare(`UPDATE posts SET ${sets} WHERE id = @id`)
			.run({ ...fields, id })
	}

	bumpAttempts(id: number, error: string | null) {
		this.db
			.prepare(
				'UPDATE posts SET attempts = attempts + 1, error = ? WHERE id = ?',
			)
			.run(error, id)
	}

	markArchived(
		id: number,
		p: {
			board: string
			boardName: string | null
			title: string
			author: string
			category: string | null
			createdAt: string | null
			archiveDir: string
			json: unknown
			contentText: string
			commentsText: string
		},
	) {
		const tx = this.db.transaction(() => {
			this.db
				.prepare(
					`UPDATE posts SET status = 'archived', board = ?, board_name = ?, title = ?, author = ?, category = ?, created_at = ?, archive_dir = ?, json = ?, archived_at = ?, error = NULL WHERE id = ?`,
				)
				.run(
					p.board,
					p.boardName,
					p.title,
					p.author,
					p.category,
					p.createdAt,
					p.archiveDir,
					JSON.stringify(p.json),
					now(),
					id,
				)
			this.db.prepare('DELETE FROM posts_fts WHERE post_id = ?').run(id)
			this.db
				.prepare(
					'INSERT INTO posts_fts (post_id, title, content, comments) VALUES (?, ?, ?, ?)',
				)
				.run(id, p.title, p.contentText, p.commentsText)
		})
		tx()
	}

	recordMedia(
		postId: number,
		m: {
			url: string
			kind: string
			localPath: string | null
			bytes: number | null
			contentType: string | null
			ok: boolean
		},
	) {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO media (post_id, url, kind, local_path, bytes, content_type, ok) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				postId,
				m.url,
				m.kind,
				m.localPath,
				m.bytes,
				m.contentType,
				m.ok ? 1 : 0,
			)
	}

	mediaFor(
		postId: number,
	): { url: string; kind: string; local_path: string | null; ok: number }[] {
		return this.db
			.prepare(
				'SELECT url, kind, local_path, ok FROM media WHERE post_id = ?',
			)
			.all(postId) as never
	}

	/**
	 * Full-text search over title / content / comments. Plain text is matched
	 * as a phrase (trigram index, so ≥3 characters); FTS5 syntax (quotes,
	 * AND/OR/NOT, *) is passed through. Short or unmatched queries fall back
	 * to a plain substring scan so nothing is ever "unfindable".
	 */
	/** Snippet highlights are wrapped in \x02 … \x03 (brackets occur in titles). */
	search(query: string, limit = 50): (PostRow & { snippet: string })[] {
		const raw = query.trim()
		const isFts = /["*]|\b(AND|OR|NOT|NEAR)\b/.test(raw)
		if (isFts || [...raw].length >= 3) {
			const q = isFts ? raw : `"${raw.replace(/"/g, '""')}"`
			try {
				const rows = this.db
					.prepare(
						`SELECT p.*, snippet(posts_fts, -1, char(2), char(3), '…', 24) AS snippet
						 FROM posts_fts f JOIN posts p ON p.id = f.post_id
						 WHERE posts_fts MATCH ? ORDER BY rank LIMIT ?`,
					)
					.all(q, limit) as (PostRow & { snippet: string })[]
				if (rows.length || isFts) return rows
			} catch (e) {
				if (isFts) throw e
			}
		}
		const like = `%${raw}%`
		return this.db
			.prepare(
				`SELECT p.*, substr(f.content, 1, 120) AS snippet
				 FROM posts_fts f JOIN posts p ON p.id = f.post_id
				 WHERE f.title LIKE ? OR f.content LIKE ? OR f.comments LIKE ? ORDER BY p.id DESC LIMIT ?`,
			)
			.all(like, like, like, limit) as (PostRow & { snippet: string })[]
	}
}

export const now = () => new Date().toISOString()
