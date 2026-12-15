import type { Session } from './browser.ts'
import type { Db } from './db.ts'
import type { Config } from './config.ts'
import { SITE } from './config.ts'
import { parseList, type ListRow } from './parse.ts'
import { log } from './log.ts'

export interface DiscoverOptions {
	nickname: string
	/** Board whose listing is searched; `breaking` aggregates every channel. */
	searchBoard: string
	maxPages?: number
	/**
	 * 'resume' (default): continue from the last page fetched by a previous,
	 * interrupted walk, and do nothing if a walk already completed.
	 * 'fresh': walk from page 1 without touching saved progress (verify).
	 * 'restart': forget saved progress and walk from page 1.
	 */
	mode?: 'resume' | 'fresh' | 'restart'
}

/**
 * Walk `/b/{searchBoard}?target=nickname&keyword={nickname}&p=N` until an
 * empty page. Only rows whose author is exactly `nickname` are recorded —
 * the site search is a substring match.
 *
 * Listing pages are the endpoint arca.live rate-limits / captchas first, so
 * progress is saved after every page and an interrupted walk resumes where
 * it stopped instead of re-fetching everything.
 */
export async function discover(
	session: Session,
	db: Db,
	cfg: Config,
	o: DiscoverOptions,
): Promise<{ seen: number; added: number; ids: number[]; skipped?: boolean }> {
	const mode = o.mode ?? 'resume'
	const persist = mode !== 'fresh'
	let start = 1
	if (mode === 'resume') {
		const prog = db.discoveryProgress(o.nickname, o.searchBoard)
		if (prog.completed_at) {
			log.info(
				`discover: already completed at ${prog.completed_at} (${prog.last_page} pages); use --rediscover to walk again`,
			)
			return { seen: 0, added: 0, ids: [], skipped: true }
		}
		if (prog.last_page > 0) {
			start = prog.last_page + 1
			log.info(`discover: resuming at page ${start}`)
		}
	}
	let seen = 0
	let added = 0
	const ids: number[] = []
	let prevFirst: number | null = null
	const max = o.maxPages ?? 10_000
	let p = start
	for (; p <= max; p++) {
		const url = `${SITE}/b/${o.searchBoard}?target=nickname&keyword=${encodeURIComponent(o.nickname)}&p=${p}`
		const { state } = await session.goto(url, { kind: 'list' })
		if (state.kind === 'logged-out') {
			await session.waitForHuman(
				'Session is LOGGED OUT. Log in again in the Chrome window.',
			)
			p--
			continue
		}
		if (state.kind !== 'ok')
			throw new Error(
				`discover page ${p}: ${state.kind} ${'detail' in state ? state.detail : ''}`,
			)
		const html = await session.currentPage.content()
		const { rows } = parseList(html)
		if (rows.length === 0) {
			log.info(`discover: page ${p} empty, done`)
			if (persist)
				db.saveDiscoveryProgress(o.nickname, o.searchBoard, p - 1, true)
			break
		}
		if (prevFirst !== null && rows[0]!.id === prevFirst) {
			log.info(`discover: page ${p} repeats page ${p - 1}, done`)
			if (persist)
				db.saveDiscoveryProgress(o.nickname, o.searchBoard, p - 1, true)
			break
		}
		prevFirst = rows[0]!.id
		const mine = rows.filter(r => r.author === o.nickname)
		for (const r of mine) {
			seen++
			ids.push(r.id)
			if (record(db, r, o)) added++
		}
		log.info(
			`discover: page ${p}: ${rows.length} rows, ${mine.length} by ${o.nickname} (total ${seen}, new ${added})`,
		)
		if (persist)
			db.saveDiscoveryProgress(o.nickname, o.searchBoard, p, false)
	}
	db.event('discover', null, { ...o, seen, added })
	return { seen, added, ids }
}

function record(db: Db, r: ListRow, o: DiscoverOptions): boolean {
	return db.upsertDiscovered({
		id: r.id,
		searchBoard: o.searchBoard,
		nickname: o.nickname,
		title: r.title,
		author: r.author,
		boardName: r.boardName,
		category: r.category,
		createdAt: r.createdAt,
	})
}
