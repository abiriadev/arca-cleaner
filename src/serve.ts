import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { Config } from './config.ts'
import { Db, type CommentRow, type PostRow } from './db.ts'
import { log } from './log.ts'

/**
 * Read-only web viewer for the archive: an index page (list + search +
 * filters) and the archived files themselves under /archive/…
 * Safe to run while a `run` is in progress.
 */
export function serve(cfg: Config, host: string, port: number): http.Server {
	const db = new Db(cfg.dbPath, { readonly: true })
	const server = http.createServer((req, res) => {
		try {
			const url = new URL(req.url ?? '/', 'http://x')
			if (url.pathname === '/')
				return url.searchParams.get('view') === 'comments'
					? sendComments(db, cfg, url, res)
					: sendIndex(db, cfg, url, res)
			if (url.pathname.startsWith('/archive-root/comments/'))
				return sendFile(
					path.join(cfg.dataDir, 'comments'),
					url.pathname.slice('/archive-root/comments/'.length),
					res,
				)
			if (url.pathname.startsWith('/archive/'))
				return sendFile(
					cfg.archiveDir,
					url.pathname.slice('/archive/'.length),
					res,
				)
			res.writeHead(404).end('not found')
		} catch (e) {
			log.error(e)
			res.writeHead(500).end(String((e as Error).message))
		}
	})
	server.listen(port, host, () => log.info(`viewer: http://${host}:${port}/`))
	server.on('close', () => db.close())
	server.on('error', e => {
		if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE')
			log.error(
				`port ${port} is already in use; pick another with --port <n>`,
			)
		else log.error(e)
		process.exit(1)
	})
	return server
}

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.avif': 'image/avif',
	'.svg': 'image/svg+xml',
	'.mp4': 'video/mp4',
	'.webm': 'video/webm',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.mhtml': 'multipart/related',
}

function sendFile(root: string, rel: string, res: http.ServerResponse) {
	const abs = path.resolve(root, decodeURIComponent(rel))
	// no escaping the archive directory
	if (abs !== root && !abs.startsWith(root + path.sep)) {
		res.writeHead(403).end('forbidden')
		return
	}
	let st: fs.Stats
	try {
		st = fs.statSync(abs)
	} catch {
		res.writeHead(404).end('not found')
		return
	}
	if (st.isDirectory())
		return sendFile(root, path.join(rel, 'index.html'), res)
	const ext = path.extname(abs).toLowerCase()
	// media saved without an extension (e.g. avatars): let the browser sniff
	const type = MIME[ext] ?? (ext === '' ? '' : 'application/octet-stream')
	const headers: Record<string, string | number> = {
		'content-length': st.size,
		'cache-control': 'max-age=3600',
	}
	if (type) headers['content-type'] = type
	if (ext === '.mhtml')
		headers['content-disposition'] =
			`attachment; filename="${path.basename(abs)}"`
	res.writeHead(200, headers)
	fs.createReadStream(abs).pipe(res)
}

interface Entry extends PostRow {
	snippet?: string
}

const STYLE = `<style>
	:root { color-scheme: light dark; --fg:#1d1d1f; --mute:#6e6e73; --line:#e5e5ea; --bg:#fff; --card:#fafafa; --acc:#3b5bdb; }
	@media (prefers-color-scheme: dark) { :root { --fg:#e8e8ed; --mute:#98989f; --line:#2c2c2e; --bg:#141416; --card:#1c1c1e; --acc:#8ea2ff; } }
	* { box-sizing: border-box }
	body { margin:0; font: 15px/1.5 system-ui, -apple-system, "Noto Sans KR", sans-serif; color:var(--fg); background:var(--bg) }
	header { position:sticky; top:0; background:var(--bg); border-bottom:1px solid var(--line); padding:12px 20px; z-index:1 }
	header h1 { font-size:17px; margin:0 0 8px }
	header h1 small { color:var(--mute); font-weight:normal }
	form { display:flex; gap:8px; flex-wrap:wrap }
	input[type=search] { flex:1 1 280px; padding:7px 10px; font:inherit; border:1px solid var(--line); border-radius:8px; background:var(--card); color:inherit }
	select, button { padding:7px 10px; font:inherit; border:1px solid var(--line); border-radius:8px; background:var(--card); color:inherit }
	button { cursor:pointer }
	main { max-width:1100px; margin:0 auto; padding:8px 20px 40px }
	.count { color:var(--mute); margin:10px 0 }
	.row { display:flex; gap:14px; padding:12px 0; border-bottom:1px solid var(--line) }
	.thumb { flex:0 0 88px; height:66px; border-radius:6px; background:var(--card) center/cover no-repeat; border:1px solid var(--line) }
	.body { flex:1; min-width:0 }
	.title { font-size:16px; font-weight:600; color:inherit; text-decoration:none }
	.title:hover { color:var(--acc); text-decoration:underline }
	.meta, .links { color:var(--mute); font-size:13px }
	.meta span + span::before { content:"·"; margin:0 6px }
	.links a { color:var(--acc); text-decoration:none; margin-right:12px }
	.links a:hover { text-decoration:underline }
	.snippet { font-size:13.5px; margin:4px 0 2px; overflow-wrap:anywhere }
	.snippet mark { background:#ffe58f; color:#000; border-radius:2px }
	.badge { display:inline-block; font-size:11.5px; padding:1px 7px; border-radius:10px; border:1px solid var(--line); margin-left:6px; vertical-align:2px; font-weight:normal }
	.b-deleted { background:#e6f4ea; color:#1e6b34; border-color:#b7dfc3 }
	.b-archived { background:#fff4e5; color:#8a4b00; border-color:#ffd8a8 }
	.b-skipped, .b-failed { background:#fdecea; color:#9b1c1c; border-color:#f5c2c0 }
	@media (prefers-color-scheme: dark) { .b-deleted { background:#16301f; color:#8fd6a5; border-color:#24502f } .b-archived { background:#33240f; color:#ffc078; border-color:#5c3d10 } .b-skipped, .b-failed { background:#3a1717; color:#ffa8a8; border-color:#5c2020 } }
	nav.tabs { display:flex; gap:4px; margin-bottom:8px }
	nav.tabs a { padding:3px 12px; border-radius:14px; color:var(--mute); text-decoration:none; font-size:14px }
	nav.tabs a.on { background:var(--card); color:var(--fg); border:1px solid var(--line) }
	.b-gone, .b-found { background:var(--card); color:var(--mute) }
	.ctx { font-size:13px; color:var(--mute); margin-bottom:2px }
	.ctx a { color:inherit }
	.ctext { white-space:pre-wrap; overflow-wrap:anywhere }
	.empty { padding:40px 0; color:var(--mute); text-align:center }
</style>`

const STATUS_LABEL: Record<string, string> = {
	deleted: 'deleted on site',
	archived: 'still on site',
	skipped: 'skipped',
	failed: 'failed',
	discovered: 'not archived yet',
	gone: 'gone before archive',
}

function sendIndex(db: Db, cfg: Config, url: URL, res: http.ServerResponse) {
	const q = (url.searchParams.get('q') ?? '').trim()
	const board = url.searchParams.get('board') ?? ''
	const status = url.searchParams.get('status') ?? ''
	const sort = url.searchParams.get('sort') ?? 'new'

	const all = db.db
		.prepare('SELECT * FROM posts WHERE archive_dir IS NOT NULL')
		.all() as Entry[]
	let rows: Entry[]
	if (q) {
		let hits: Entry[]
		try {
			hits = db.search(q, 1000)
		} catch (e) {
			hits = []
			log.warn(`search "${q}": ${(e as Error).message}`)
		}
		rows = hits.filter(r => r.archive_dir)
	} else {
		rows = all
	}
	if (board) rows = rows.filter(r => r.board === board)
	if (status) rows = rows.filter(r => r.status === status)
	if (!q || sort !== 'rank')
		rows.sort((a, b) =>
			sort === 'old'
				? (a.created_at ?? '').localeCompare(b.created_at ?? '')
				: (b.created_at ?? '').localeCompare(a.created_at ?? ''),
		)

	const boards = new Map<string, { name: string; n: number }>()
	const statuses = new Map<string, number>()
	for (const r of all) {
		const key = r.board ?? '?'
		const b = boards.get(key) ?? { name: r.board_name ?? key, n: 0 }
		b.n++
		boards.set(key, b)
		statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1)
	}

	const items = rows.map(r => renderRow(r, cfg, q)).join('\n')
	const opt = (v: string, label: string, cur: string) =>
		`<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(label)}</option>`

	const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${q ? esc(q) + ' — ' : ''}arca archive</title>
${STYLE}</head>
<body>
<header>
	${nav('posts')}<h1>arca archive <small>${all.length} posts archived · ${[
		...statuses,
	]
		.sort((a, b) => b[1] - a[1])
		.map(([s, n]) => `${n} ${esc(STATUS_LABEL[s] ?? s)}`)
		.join(' · ')}</small></h1>
	<form method="get" action="/">
		<input type="search" name="q" value="${esc(q)}" placeholder="search title, content, comments…" autofocus>
		<select name="board">${opt('', 'all channels', board)}${[...boards]
			.sort((a, b) => b[1].n - a[1].n)
			.map(([k, v]) => opt(k, `${v.name} (${v.n})`, board))
			.join('')}</select>
		<select name="status">${opt('', 'any status', status)}${[...statuses]
			.map(([s, n]) => opt(s, `${STATUS_LABEL[s] ?? s} (${n})`, status))
			.join('')}</select>
		<select name="sort">${q ? opt('rank', 'best match', sort) : ''}${opt('new', 'newest first', sort)}${opt('old', 'oldest first', sort)}</select>
		<button type="submit">search</button>
		${q || board || status ? '<a href="/" style="align-self:center;color:var(--mute)">clear</a>' : ''}
	</form>
</header>
<main>
	<div class="count">${rows.length} ${rows.length === 1 ? 'post' : 'posts'}${q ? ` matching “${esc(q)}”` : ''}</div>
	${items || '<div class="empty">nothing found</div>'}
</main>
</body></html>`
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
	res.end(html)
}

function renderRow(r: Entry, cfg: Config, q: string): string {
	const rel = path
		.relative(cfg.archiveDir, r.archive_dir!)
		.split(path.sep)
		.map(encodeURIComponent)
		.join('/')
	const base = `/archive/${rel}`
	let json: {
		views?: number | null
		upvotes?: number | null
		commentCount?: number | null
		contentText?: string
		media?: { kind: string; where: string; local: string | null }[]
	} = {}
	try {
		json = JSON.parse(r.json ?? '{}')
	} catch {}
	const thumb = json.media?.find(
		m => m.where === 'content' && m.kind === 'image' && m.local,
	)?.local
	const date = (r.created_at ?? '').replace('T', ' ').slice(0, 16)
	const snippet = !q
		? esc(flat(json.contentText).slice(0, 160))
		: r.snippet?.includes('\x02')
			? esc(r.snippet).replace(/\x02([^\x03]*)\x03/g, '<mark>$1</mark>')
			: substringSnippet(q, [r.title ?? '', flat(json.contentText)])
	const live = `https://arca.live/b/${r.board}/${r.id}`
	return `<div class="row">
	${thumb ? `<a class="thumb" href="${base}/index.html" style="background-image:url('${base}/${encodeURI(thumb)}')"></a>` : ''}
	<div class="body">
		<a class="title" href="${base}/index.html">${esc(r.title ?? '(untitled)')}</a><span class="badge b-${esc(r.status)}">${esc(STATUS_LABEL[r.status] ?? r.status)}</span>
		<div class="meta"><span>${esc(date)}</span><span>${esc(r.board_name ?? r.board ?? '')}</span>${r.category ? `<span>${esc(r.category)}</span>` : ''}${json.views != null ? `<span>조회 ${json.views}</span>` : ''}${json.upvotes != null ? `<span>추천 ${json.upvotes}</span>` : ''}${json.commentCount != null ? `<span>댓글 ${json.commentCount}</span>` : ''}<span>#${r.id}</span></div>
		${snippet ? `<div class="snippet">${snippet}</div>` : ''}
		<div class="links"><a href="${base}/index.html">archived page</a><a href="${base}/screenshot.png">screenshot</a><a href="${base}/post.json">json</a><a href="${base}/page.mhtml">mhtml</a><a href="${live}" rel="noreferrer">live${r.status === 'deleted' ? ' (deleted)' : ''}</a></div>
	</div>
</div>`
}

const flat = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ')

/** Highlight for the short-query substring fallback (no FTS snippet). */
function substringSnippet(q: string, texts: string[]): string {
	const needle = q.toLowerCase()
	for (const t of texts) {
		const i = t.toLowerCase().indexOf(needle)
		if (i < 0) continue
		const from = Math.max(0, i - 60)
		const to = Math.min(t.length, i + q.length + 80)
		return (
			(from > 0 ? '…' : '') +
			esc(t.slice(from, i)) +
			`<mark>${esc(t.slice(i, i + q.length))}</mark>` +
			esc(t.slice(i + q.length, to)) +
			(to < t.length ? '…' : '')
		)
	}
	return esc(texts[1]?.slice(0, 160) ?? '')
}

function nav(on: 'posts' | 'comments'): string {
	return `<nav class="tabs"><a href="/"${on === 'posts' ? ' class="on"' : ''}>Posts</a><a href="/?view=comments"${on === 'comments' ? ' class="on"' : ''}>Comments</a></nav>`
}

const COMMENT_LABEL: Record<string, string> = {
	deleted: 'deleted on site',
	archived: 'still on site',
	found: 'not archived yet',
	gone: 'unreachable',
	failed: 'failed',
	skipped: 'skipped',
}

function sendComments(db: Db, cfg: Config, url: URL, res: http.ServerResponse) {
	const q = (url.searchParams.get('q') ?? '').trim()
	const board = url.searchParams.get('board') ?? ''
	const status = url.searchParams.get('status') ?? ''
	const all = db.allComments()
	let rows: (CommentRow & { snippet?: string })[] = all
	if (q) {
		try {
			rows = db.searchComments(q, 2000)
		} catch (e) {
			rows = []
			log.warn(`comment search "${q}": ${(e as Error).message}`)
		}
	}
	if (board) rows = rows.filter(r => r.board === board)
	if (status) rows = rows.filter(r => r.status === status)
	const boards = new Map<string, { name: string; n: number }>()
	const statuses = new Map<string, number>()
	for (const r of all) {
		const b = boards.get(r.board) ?? { name: r.board_name ?? r.board, n: 0 }
		b.n++
		boards.set(r.board, b)
		statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1)
	}
	const opt = (v: string, label: string, cur: string) =>
		`<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(label)}</option>`
	const items = rows
		.map(r => {
			const base = r.archive_dir
				? '/archive-root/' +
					path
						.relative(cfg.dataDir, r.archive_dir)
						.split(path.sep)
						.map(encodeURIComponent)
						.join('/')
				: null
			const text = q
				? r.snippet?.includes('\x02')
					? esc(r.snippet).replace(
							/\x02([^\x03]*)\x03/g,
							'<mark>$1</mark>',
						)
					: substringSnippet(q, [
							r.text ?? r.excerpt ?? '',
							r.post_title ?? '',
						])
				: esc(r.text ?? r.excerpt ?? '')
			const live = `https://arca.live/b/${r.board}/${r.post_id}#c_${r.id}`
			return `<div class="row"><div class="body">
		<div class="ctx">${esc((r.created_at ?? '').replace('T', ' ').slice(0, 16))} · ${esc(r.board_name ?? r.board)} · on ${base ? `<a href="${base}/index.html#c_${r.id}">${esc(r.post_title ?? '#' + r.post_id)}</a>` : esc(r.post_title ?? '#' + r.post_id)}<span class="badge b-${esc(r.status)}">${esc(COMMENT_LABEL[r.status] ?? r.status)}</span></div>
		<div class="ctext">${text || '<i>(no text — emoticon / image)</i>'}</div>
		<div class="links">${base ? `<a href="${base}/index.html#c_${r.id}">in context</a><a href="${base}/screenshot.png">screenshot</a><a href="${base}/post.json">json</a>` : ''}<a href="${live}" rel="noreferrer">live</a>${r.error && r.status !== 'deleted' ? ` <span style="color:var(--mute)">— ${esc(r.error)}</span>` : ''}</div>
	</div></div>`
		})
		.join('\n')
	const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${q ? esc(q) + ' — ' : ''}comments — arca archive</title>${STYLE}</head><body>
<header>
	${nav('comments')}<h1>arca archive <small>${all.length} comments · ${[
		...statuses,
	]
		.sort((a, b) => b[1] - a[1])
		.map(([s, n]) => `${n} ${esc(COMMENT_LABEL[s] ?? s)}`)
		.join(' · ')}</small></h1>
	<form method="get" action="/">
		<input type="hidden" name="view" value="comments">
		<input type="search" name="q" value="${esc(q)}" placeholder="search comment text, post titles…" autofocus>
		<select name="board">${opt('', 'all channels', board)}${[...boards]
			.sort((a, b) => b[1].n - a[1].n)
			.map(([k, v]) => opt(k, `${v.name} (${v.n})`, board))
			.join('')}</select>
		<select name="status">${opt('', 'any status', status)}${[...statuses].map(([s, n]) => opt(s, `${COMMENT_LABEL[s] ?? s} (${n})`, status)).join('')}</select>
		<button type="submit">search</button>
		${q || board || status ? '<a href="/?view=comments" style="align-self:center;color:var(--mute)">clear</a>' : ''}
	</form>
</header>
<main>
	<div class="count">${rows.length} ${rows.length === 1 ? 'comment' : 'comments'}${q ? ` matching “${esc(q)}”` : ''}</div>
	${items || '<div class="empty">no comments archived yet</div>'}
</main></body></html>`
	res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
	res.end(html)
}

function esc(s: string): string {
	return s
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;')
}
