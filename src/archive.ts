import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import * as cheerio from 'cheerio'
import type { Session } from './browser.ts'
import type { Db } from './db.ts'
import type { Config } from './config.ts'
import {
	parsePost,
	parseCommentPages,
	absUrl,
	type Comment,
	type PostData,
	type MediaRef,
} from './parse.ts'
import { log } from './log.ts'
import { SITE } from './config.ts'

export interface ArchiveResult {
	ok: boolean
	dir: string
	post: PostData
	mediaOk: number
	mediaFailed: number
}

export type ArchiveOutcome =
	| { kind: 'archived'; result: ArchiveResult }
	| { kind: 'gone' }
	| { kind: 'error'; detail: string }

/**
 * Archive one post into `<archiveDir>/<board>/<id>/`:
 *   raw.html        rendered DOM as served (after lazy media loaded)
 *   index.html      offline-viewable page: scripts stripped, CSS inlined,
 *                   media rewritten to ./media/*
 *   page.mhtml      Chrome's own single-file snapshot (belt and braces)
 *   screenshot.png  full-page screenshot
 *   post.json       machine readable post + ALL comments + media manifest
 *   media/          every image/video/poster/avatar (+ originals)
 *
 * Busy posts paginate their comments (`?cp=N`). Every comment page is
 * loaded and merged into post.json (each comment tagged with its page);
 * extra pages accepted by `keepCommentPage` (default: all) also get
 * raw-cpN.html / index-cpN.html / screenshot-cpN.png.
 */
export async function archivePost(
	session: Session,
	db: Db,
	cfg: Config,
	id: number,
	listBoard: string,
	opts: {
		/** Where to write the archive (default: <archiveDir>/<board>/<id>). */
		dirFor?: (post: PostData) => string
		/** Save visual files for this extra comment page? (default: yes) */
		keepCommentPage?: (comments: Comment[]) => boolean
	} = {},
): Promise<ArchiveOutcome> {
	const url = `${SITE}/b/${listBoard}/${id}`
	const first = await loadPostPage(session, url, id)
	if (first.kind !== 'ok') return first
	const { html, post } = first
	const page = session.currentPage

	const dir =
		opts.dirFor?.(post) ??
		path.join(cfg.archiveDir, safe(post.board), String(post.id))
	const media = new MediaSaver(session, db, post.id, dir)
	fs.mkdirSync(path.join(dir, 'media'), { recursive: true })

	// --- main page -------------------------------------------------------
	fs.writeFileSync(path.join(dir, 'raw.html'), html)
	await media.saveAll(post.media)
	fs.writeFileSync(
		path.join(dir, 'index.html'),
		await buildOfflineHtml(session, html, media.localByUrl, dir),
	)
	try {
		const cdp = await page.createCDPSession()
		const { data } = await cdp.send('Page.captureSnapshot', {
			format: 'mhtml',
		})
		fs.writeFileSync(path.join(dir, 'page.mhtml'), data)
		await cdp.detach()
	} catch (e) {
		log.warn(`mhtml failed for ${post.id}: ${(e as Error).message}`)
	}
	await page.evaluate(() => window.scrollTo(0, 0))
	await page.screenshot({
		path: path.join(dir, 'screenshot.png'),
		fullPage: true,
	})

	// --- other comment pages ---------------------------------------------
	const cp = parseCommentPages(html)
	const mainPage = cp.active ?? 1
	for (const c of post.comments) c.page = mainPage
	const merged = new Map(post.comments.map(c => [c.id, c]))
	const visited = new Set([mainPage])
	const savedPages: number[] = []
	const failedPages: number[] = []
	let queue = cp.pages.filter(n => !visited.has(n))
	while (queue.length) {
		const n = queue.shift()!
		visited.add(n)
		const r = await loadPostPage(session, `${post.url}?cp=${n}`, id)
		if (r.kind !== 'ok') {
			log.warn(
				`  comment page ${n} of #${post.id}: ${r.kind}${'detail' in r ? ' ' + r.detail : ''}`,
			)
			failedPages.push(n)
			continue
		}
		for (const c of r.post.comments) {
			c.page = n
			if (!merged.has(c.id)) merged.set(c.id, c)
		}
		// pagination may be windowed: pick up page links that only appear here
		for (const m of parseCommentPages(r.html).pages)
			if (!visited.has(m) && !queue.includes(m)) queue.push(m)
		queue.sort((x, y) => x - y)
		if (opts.keepCommentPage && !opts.keepCommentPage(r.post.comments))
			continue
		fs.writeFileSync(path.join(dir, `raw-cp${n}.html`), r.html)
		await media.saveAll(r.post.media.filter(m => m.where === 'comment'))
		fs.writeFileSync(
			path.join(dir, `index-cp${n}.html`),
			await buildOfflineHtml(session, r.html, media.localByUrl, dir),
		)
		await page.evaluate(() => window.scrollTo(0, 0))
		await page.screenshot({
			path: path.join(dir, `screenshot-cp${n}.png`),
			fullPage: true,
		})
		savedPages.push(n)
	}
	post.comments = [...merged.values()].sort(
		(x, y) => (x.page ?? 0) - (y.page ?? 0) || x.id - y.id,
	)
	if (cp.pages.length > 1)
		log.info(
			`  #${post.id}: ${cp.pages.length} comment pages, ${post.comments.length} comments${failedPages.length ? `, pages ${failedPages.join(',')} FAILED` : ''}`,
		)

	// --- json -----------------------------------------------------------
	const json = {
		...post,
		media: media.manifest,
		archive: {
			archivedAt: new Date().toISOString(),
			dir,
			files: fs
				.readdirSync(dir)
				.filter(f => f !== 'media' && f !== 'assets'),
			mediaOk: media.ok,
			mediaFailed: media.failed,
			mediaUnavailable: media.unavailable,
			commentPages: {
				main: mainPage,
				all: [...visited].sort((x, y) => x - y),
				saved: savedPages,
				failed: failedPages,
			},
			fetchedFrom: url,
		},
	}
	fs.writeFileSync(path.join(dir, 'post.json'), JSON.stringify(json, null, 2))

	return {
		kind: 'archived',
		result: {
			ok: true,
			dir,
			post,
			mediaOk: media.ok,
			mediaFailed: media.failed,
		},
	}
}

/**
 * Load every comment page of a post (no files written) and return all
 * comments, each tagged with its page. Used to verify deletions: removing a
 * comment can shift later ones onto earlier pages, so absence from a single
 * page proves nothing.
 */
export async function collectAllComments(
	session: Session,
	board: string,
	id: number,
): Promise<
	| { kind: 'ok'; comments: Comment[] }
	| { kind: 'gone' }
	| { kind: 'error'; detail: string }
> {
	const base = `${SITE}/b/${board}/${id}`
	const first = await loadPostPage(session, base, id)
	if (first.kind !== 'ok') return first
	const cp = parseCommentPages(first.html)
	const main = cp.active ?? 1
	const all = new Map<number, Comment>()
	for (const c of first.post.comments) all.set(c.id, { ...c, page: main })
	const visited = new Set([main])
	const queue = cp.pages.filter(n => n !== main)
	while (queue.length) {
		const n = queue.shift()!
		visited.add(n)
		const r = await loadPostPage(session, `${base}?cp=${n}`, id)
		if (r.kind !== 'ok')
			return { kind: 'error', detail: `comment page ${n}: ${r.kind}` }
		for (const c of r.post.comments)
			if (!all.has(c.id)) all.set(c.id, { ...c, page: n })
		for (const m of parseCommentPages(r.html).pages)
			if (!visited.has(m) && !queue.includes(m)) queue.push(m)
	}
	return { kind: 'ok', comments: [...all.values()] }
}

type Loaded =
	| { kind: 'ok'; html: string; post: PostData }
	| { kind: 'gone' }
	| { kind: 'error'; detail: string }

/** Navigate (paced), scroll so lazy media loads, parse. */
async function loadPostPage(
	session: Session,
	url: string,
	id: number,
): Promise<Loaded> {
	const { state } = await session.goto(url, { waitUntil: 'networkidle2' })
	if (state.kind === 'not-found') return { kind: 'gone' }
	if (state.kind === 'logged-out') {
		await session.waitForHuman(
			'Session is LOGGED OUT. Log in again in the Chrome window.',
		)
		return { kind: 'error', detail: 'logged out' }
	}
	if (state.kind !== 'ok')
		return {
			kind: 'error',
			detail: `${state.kind}: ${'detail' in state ? state.detail : ''}`,
		}
	await session.scrollThrough()
	const html = await session.currentPage.content()
	const post = parsePost(html, id)
	if (!post.title && !post.contentHtml) {
		// Deleted posts render a "삭제된 게시물" notice with an empty article.
		const text = await session.currentPage.evaluate(() =>
			document.body.innerText.slice(0, 300),
		)
		if (/삭제|존재하지 않/.test(text)) return { kind: 'gone' }
		return {
			kind: 'error',
			detail: 'could not parse post (empty title/content)',
		}
	}
	return { kind: 'ok', html, post }
}

type ManifestEntry = MediaRef & {
	local: string | null
	originalLocal: string | null
	bytes: number | null
	/** HTTP status when the CDN refused the file for good (403/404/410). */
	unavailable?: number
}

/** Downloads media into <dir>/media once per URL and keeps the manifest. */
class MediaSaver {
	readonly localByUrl = new Map<string, string>()
	readonly manifest: ManifestEntry[] = []
	ok = 0
	/** Transient failures — the archive is incomplete; deletion is held back. */
	failed = 0
	/** Refused for good by the CDN; nothing to retry. */
	unavailable = 0
	private readonly seen = new Set<string>()
	private readonly session: Session
	private readonly db: Db
	private readonly postId: number
	private readonly dir: string

	constructor(session: Session, db: Db, postId: number, dir: string) {
		this.session = session
		this.db = db
		this.postId = postId
		this.dir = dir
	}

	async saveAll(list: MediaRef[]) {
		for (const m of list) {
			if (this.seen.has(m.url)) continue
			this.seen.add(m.url)
			const main = await saveMedia(
				this.session,
				this.db,
				this.postId,
				path.join(this.dir, 'media'),
				m.url,
				m.kind,
			)
			let orig: SaveResult | null = null
			if (m.original && m.original !== m.url)
				orig = await saveMedia(
					this.session,
					this.db,
					this.postId,
					path.join(this.dir, 'media'),
					m.original,
					m.kind + '-original',
				)
			for (const r of [main, orig]) {
				if (!r) continue
				if ('local' in r) this.ok++
				else if ('unavailable' in r) this.unavailable++
				else this.failed++
			}
			const local = main && 'local' in main ? main.local : null
			if (local) this.localByUrl.set(m.url, local)
			this.manifest.push({
				...m,
				local,
				originalLocal: orig && 'local' in orig ? orig.local : null,
				bytes: local
					? fs.statSync(path.join(this.dir, local)).size
					: null,
				...(main && 'unavailable' in main
					? { unavailable: main.unavailable }
					: {}),
			})
		}
	}
}

/**
 * Site CSS and icon fonts are identical for every post; fetch them once per
 * run instead of once per post (fewer requests to arca.live itself).
 */
const assetCache = new Map<string, { bytes: Buffer; contentType: string }>()

async function cachedBinary(session: Session, url: string) {
	const hit = assetCache.get(url)
	if (hit) return hit
	const got = await session.fetchBinary(url)
	if (got && 'bytes' in got) {
		assetCache.set(url, got)
		return got
	}
	return null
}

async function cachedText(session: Session, url: string) {
	const got = await cachedBinary(session, url)
	return got ? got.bytes.toString('utf8') : null
}

/**
 * Is the archive in `dir` complete enough to delete the original?
 * Returns null if yes, otherwise the reason.
 */
export function archiveProblem(
	dir: string | null,
	allowMissingMedia: boolean,
): string | null {
	if (!dir) return 'no archive dir recorded'
	for (const f of ['post.json', 'index.html', 'screenshot.png', 'raw.html']) {
		const fp = path.join(dir, f)
		if (!fs.existsSync(fp) || fs.statSync(fp).size === 0)
			return `archive file missing: ${f}`
	}
	let json: {
		archive?: { mediaFailed?: number; commentPages?: { failed?: number[] } }
	}
	try {
		json = JSON.parse(fs.readFileSync(path.join(dir, 'post.json'), 'utf8'))
	} catch {
		return 'post.json unreadable'
	}
	const badPages = json.archive?.commentPages?.failed ?? []
	if (badPages.length)
		return `comment page(s) ${badPages.join(', ')} could not be loaded`
	const failed = json.archive?.mediaFailed ?? 0
	if (failed > 0 && !allowMissingMedia)
		return `${failed} media file(s) failed to download`
	return null
}

type SaveResult = { local: string } | { unavailable: number } | { failed: true }

async function saveMedia(
	session: Session,
	db: Db,
	postId: number,
	mediaDir: string,
	url: string,
	kind: string,
): Promise<SaveResult> {
	const name = fileNameFor(url, kind.endsWith('-original'))
	const abs = path.join(mediaDir, name)
	if (fs.existsSync(abs) && fs.statSync(abs).size > 0) {
		db.recordMedia(postId, {
			url,
			kind,
			localPath: `media/${name}`,
			bytes: fs.statSync(abs).size,
			contentType: null,
			ok: true,
		})
		return { local: `media/${name}` }
	}
	const got = await session.fetchBinary(url)
	if (!got || ('bytes' in got && got.bytes.length === 0)) {
		db.recordMedia(postId, {
			url,
			kind,
			localPath: null,
			bytes: null,
			contentType: null,
			ok: false,
		})
		return { failed: true }
	}
	if ('unavailable' in got) {
		db.recordMedia(postId, {
			url,
			kind,
			localPath: null,
			bytes: null,
			contentType: `unavailable ${got.unavailable}`,
			ok: false,
		})
		return { unavailable: got.unavailable }
	}
	fs.writeFileSync(abs, got.bytes)
	db.recordMedia(postId, {
		url,
		kind,
		localPath: `media/${name}`,
		bytes: got.bytes.length,
		contentType: got.contentType,
		ok: true,
	})
	return { local: `media/${name}` }
}

/** Stable local filename: CDN basename (already a content hash) + short hash of the path for safety. */
function fileNameFor(url: string, original: boolean): string {
	const u = new URL(url)
	const base = path.basename(u.pathname) || 'file'
	const h = crypto
		.createHash('sha1')
		.update(u.host + u.pathname)
		.digest('hex')
		.slice(0, 8)
	const ext = path.extname(base)
	const stem = base.slice(0, base.length - ext.length).slice(0, 80)
	return `${original ? 'orig_' : ''}${stem}_${h}${ext}`
}

/**
 * Turn the rendered DOM into something that still looks right when opened
 * from disk years later: strip scripts, inline the site CSS (with absolute
 * font/image urls), rewrite archived media to local files, drop lazy-load
 * and srcset tricks, and remove the sidebar/ad noise that is not the post.
 */
async function buildOfflineHtml(
	session: Session,
	html: string,
	localByUrl: Map<string, string>,
	dir: string,
): Promise<string> {
	const $ = cheerio.load(html)
	$(
		'script, noscript, iframe, link[rel=preload], link[rel=modulepreload], link[rel=manifest]',
	).remove()
	$('base').remove()
	$(
		'.sidebar, #sidebar, .right-sidebar, .ad, [id^="google_ads"], .adsbygoogle, .vrow-preview noscript',
	).remove()

	// inline stylesheets
	const styles: string[] = []
	for (const el of $('link[rel=stylesheet]').toArray()) {
		const href = absUrl($(el).attr('href'))
		$(el).remove()
		if (!href) continue
		const css = await cachedText(session, href)
		if (!css) continue
		const base = new URL(href)
		// absolutise url() refs, then pull the site's icon fonts next to the page
		let fixed = css.replace(
			/url\((['"]?)(?!data:|https?:|\/\/)([^'")]+)\1\)/g,
			(_m, q, p) => `url(${q}${new URL(p, base).href}${q})`,
		)
		for (const fontUrl of new Set(
			[
				...fixed.matchAll(
					/url\((['"]?)(https?:[^'")]+\.(?:woff2?|ttf)(?:\?[^'")]*)?)\1\)/g,
				),
			].map(m => m[2]!),
		)) {
			const got = await cachedBinary(session, fontUrl)
			if (!got) continue
			const name = fileNameFor(fontUrl, false)
			fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
			fs.writeFileSync(path.join(dir, 'assets', name), got.bytes)
			fixed = fixed.split(fontUrl).join(`assets/${name}`)
		}
		styles.push(`/* ${href} */\n${fixed}`)
	}
	if (styles.length)
		$('head').append(`<style>\n${styles.join('\n')}\n</style>`)

	$('img, video, source').each((_, el) => {
		const e = $(el)
		e.removeAttr('srcset').removeAttr('loading').removeAttr('data-src')
		for (const attr of ['src', 'poster', 'data-originalurl']) {
			const v = absUrl(e.attr(attr))
			if (!v) continue
			const local = localByUrl.get(v)
			if (local) e.attr(attr, local)
			else e.attr(attr, v)
		}
	})
	$('a[href^="/"]').each((_, el) => {
		$(el).attr('href', SITE + $(el).attr('href'))
	})
	$('head').prepend('<meta charset="utf-8">')
	$('body').prepend(
		`<div style="background:#fff3cd;border-bottom:1px solid #ffe69c;padding:6px 12px;font:13px sans-serif">arca-cleaner archive — captured ${new Date().toISOString()}. Links point to the live site; media is local.</div>`,
	)
	return $.html()
}

function safe(s: string): string {
	return s.replace(/[^\w.-]+/g, '_')
}
