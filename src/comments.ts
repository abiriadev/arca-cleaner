import path from 'node:path'
import type { Session } from './browser.ts'
import type { Config } from './config.ts'
import { SITE } from './config.ts'
import type { CommentRow, Db } from './db.ts'
import { archivePost, archiveProblem, collectAllComments } from './archive.ts'
import { submitCommentDelete } from './delete.ts'
import { parseProfileComments, type Comment, type PostData } from './parse.ts'
import { log } from './log.ts'

export interface CommentCleanOptions {
	/** Profile to walk: `Name` (fixed nickname), `Name/12345678`, or a /u/@… URL. */
	profile: string
	/** Actually delete. Without it only the currently visible batch is archived. */
	yes: boolean
	dryRun: boolean
	allowMissingMedia: boolean
	/** Stop after this many profile reloads (safety valve). */
	maxPasses: number
	isStopping: () => boolean
}

export interface CommentTally {
	passes: number
	found: number
	archived: number
	deleted: number
	gone: number
	failed: number
	held: number
	/** Comments at the top of the profile that cannot be deleted. */
	blockers: number[]
	stopReason: string
}

const MAX_ATTEMPTS = 5

export function profileUrl(profile: string): string {
	if (/^https?:\/\//.test(profile)) return profile
	const [name, disc] = profile.replace(/^@/, '').split('/')
	return `${SITE}/u/@${encodeURIComponent(name!)}${disc ? `/${disc}` : ''}`
}

/** The nickname part of --profile (for author checks on post pages). */
export function profileName(profile: string): string {
	const m = profile.match(/\/u\/@([^/?#]+)/)
	const raw = m ? decodeURIComponent(m[1]!) : profile.replace(/^@/, '')
	return raw.split('/')[0]!
}

/**
 * Wipe a user's comments using the profile page as the only index:
 *
 *   loop:
 *     load /u/@name → the latest ~15 comments
 *     for each post they are on:
 *       snapshot the whole post (all comment pages) into
 *         <dataDir>/comments/<board>/<post>/<timestamp>/
 *       delete every comment of ours on that post, re-load all comment
 *       pages, verify each one is gone
 *     reload the profile; older comments are now visible
 *   until the profile shows nothing deletable
 *
 * Without --yes only the first visible batch can be archived (older comments
 * stay hidden until newer ones are deleted).
 */
export async function cleanComments(
	session: Session,
	db: Db,
	cfg: Config,
	o: CommentCleanOptions,
): Promise<CommentTally> {
	const t: CommentTally = {
		passes: 0,
		found: 0,
		archived: 0,
		deleted: 0,
		gone: 0,
		failed: 0,
		held: 0,
		blockers: [],
		stopReason: '',
	}
	const name = profileName(o.profile)
	const url = profileUrl(o.profile)
	let idlePasses = 0
	/** How many profile reloads still listed a comment we recorded as deleted. */
	const staleSeen = new Map<number, number>()

	while (!o.isStopping()) {
		if (t.passes >= o.maxPasses) {
			t.stopReason = `reached --max-passes ${o.maxPasses}`
			break
		}
		t.passes++
		const { state } = await session.goto(url)
		if (state.kind === 'logged-out') {
			await session.waitForHuman(
				'Session is LOGGED OUT. Log in again in the Chrome window.',
			)
			continue
		}
		if (state.kind !== 'ok')
			throw new Error(
				`profile ${url}: ${state.kind} ${'detail' in state ? state.detail : ''}`,
			)
		const { comments, sectionFound } = parseProfileComments(
			await session.currentPage.content(),
		)
		if (!sectionFound)
			throw new Error(
				`profile ${url}: no "최근 작성 댓글" section — wrong profile, or the layout changed`,
			)

		for (const c of comments)
			if (db.upsertComment({ ...c, profile: name, source: 'profile' }))
				t.found++

		const listed = comments.map(c => db.getComment(c.id)!)
		const stale = listed.filter(r => r.status === 'deleted')
		for (const r of stale) {
			const n = (staleSeen.get(r.id) ?? 0) + 1
			staleSeen.set(r.id, n)
			if (n >= 2) {
				// listed twice after a "verified" delete: don't trust it, redo
				log.warn(
					`  comment #${r.id} still on the profile after delete; retrying it`,
				)
				db.setCommentStatus(r.id, 'found', {
					error: 'still listed on profile after delete',
					deleted_at: null,
				})
				r.status = 'found'
			}
		}
		const actionable = listed.filter(isActionable)
		const blockers = listed.filter(
			r => !isActionable(r) && r.status !== 'deleted',
		)
		const stillStale = listed.filter(r => r.status === 'deleted')
		log.info(
			`comments pass ${t.passes}: profile lists ${comments.length} (${actionable.length} to do, ${blockers.length} undeletable, ${stillStale.length} recorded as deleted)`,
		)
		if (stillStale.length)
			log.warn(
				`  profile still lists comment(s) recorded as deleted: ${stillStale.map(r => r.id).join(', ')} (site cache?)`,
			)

		if (comments.length === 0) {
			t.stopReason = 'profile shows no comments'
			break
		}
		if (actionable.length === 0) {
			t.blockers = blockers.map(r => r.id)
			t.stopReason = blockers.length
				? `only undeletable comments left at the top of the profile (${t.blockers.join(', ')}); older comments, if any, stay hidden behind them`
				: 'profile only lists comments already deleted (site cache?); re-run later'
			break
		}

		// group by post; one snapshot + one verification per post
		const byPost = new Map<number, CommentRow[]>()
		for (const r of actionable)
			byPost.set(r.post_id, [...(byPost.get(r.post_id) ?? []), r])

		const deletedBefore = t.deleted
		for (const group of byPost.values()) {
			if (o.isStopping()) break
			await processPost(session, db, cfg, o, name, group, t)
		}

		if (!o.yes || o.dryRun) {
			t.stopReason = o.dryRun
				? 'dry run: one pass only'
				: 'no --yes: archived the visible batch only (older comments appear once these are deleted)'
			break
		}
		if (t.deleted === deletedBefore) {
			if (++idlePasses >= 3) {
				t.stopReason =
					'3 passes in a row without deleting anything; see failures in the report'
				break
			}
		} else idlePasses = 0
	}
	if (o.isStopping() && !t.stopReason) t.stopReason = 'interrupted'
	db.event('comments-run', null, { profile: o.profile, ...t })
	return t
}

/** Still to do: not yet deleted, not given up on, not unreachable. */
function isActionable(r: CommentRow): boolean {
	return r.status === 'found' || r.status === 'archived'
}

async function processPost(
	session: Session,
	db: Db,
	cfg: Config,
	o: CommentCleanOptions,
	name: string,
	group: CommentRow[],
	t: CommentTally,
) {
	const first = group[0]!
	const postId = first.post_id
	log.info(
		`  post /b/${first.board}/${postId}: ${group.length} listed comment(s)`,
	)

	// Ours = listed on our profile, or written by the same fixed nickname —
	// and in both cases the page must offer a delete link (permission).
	const listedIds = new Set(group.map(r => r.id))
	const isOurs = (c: Comment) =>
		!c.deleted && c.canDelete && (listedIds.has(c.id) || c.author === name)

	// 1. snapshot the post (all comment pages); a fresh, never-overwritten
	//    snapshot each time we act on it
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	let post: PostData
	let dir: string
	{
		let outcome
		try {
			outcome = await archivePost(session, db, cfg, postId, first.board, {
				dirFor: p =>
					path.join(
						cfg.dataDir,
						'comments',
						safe(p.board),
						String(p.id),
						stamp,
					),
				// visual copies only for extra comment pages that hold ours
				keepCommentPage: cs => cs.some(isOurs),
			})
		} catch (e) {
			outcome = { kind: 'error' as const, detail: (e as Error).message }
		}
		if (outcome.kind === 'gone') {
			for (const r of group)
				db.setCommentStatus(r.id, 'gone', {
					error: 'post no longer exists',
				})
			t.gone += group.length
			log.warn(`  → post is gone; its comments cannot be reached`)
			return
		}
		if (outcome.kind === 'error') {
			for (const r of group)
				fail(db, r.id, `archive: ${outcome.detail}`, t)
			await session.errorBackoff()
			return
		}
		post = outcome.result.post
		dir = outcome.result.dir
	}

	// 2. classify: listed-but-missing, listed-but-not-deletable, ours
	const mine = post.comments.filter(isOurs)
	for (const r of group) {
		const onPage = post.comments.find(c => c.id === r.id)
		if (!onPage || onPage.deleted) {
			db.setCommentStatus(r.id, 'gone', {
				error: 'not on any comment page of the post',
				archive_dir: dir,
			})
			t.gone++
		} else if (!onPage.canDelete) {
			db.setCommentStatus(r.id, 'failed', {
				error: 'post page offers no delete link (no permission?)',
				archive_dir: dir,
			})
			t.failed++
		}
	}
	for (const c of mine) {
		if (!listedIds.has(c.id))
			db.upsertComment({
				id: c.id,
				postId,
				board: post.board,
				boardName: post.boardName,
				profile: name,
				excerpt: null,
				createdAt: c.createdAt,
				source: 'post-sweep',
			})
		if (db.getComment(c.id)!.status === 'deleted') continue
		db.markCommentArchived(c.id, {
			author: c.author,
			postTitle: post.title,
			text: c.text,
			html: c.html,
			createdAt: c.createdAt,
			archiveDir: dir,
			board: post.board,
		})
		t.archived++
	}
	const swept = mine.filter(c => !listedIds.has(c.id)).length
	log.info(
		`  → snapshot ${path.relative(cfg.dataDir, dir)}; ${mine.length} of ours here${swept ? ` (${swept} found beyond the profile list)` : ''}`,
	)

	if (!o.yes && !o.dryRun) return
	const problem = archiveProblem(dir, o.allowMissingMedia)
	if (problem) {
		if (!o.dryRun)
			for (const c of mine) {
				const n = db.bumpCommentAttempts(
					c.id,
					`archive incomplete: ${problem}`,
				)
				if (n >= MAX_ATTEMPTS) db.setCommentStatus(c.id, 'failed')
			}
		t.held += mine.length
		log.warn(
			`  → ${o.dryRun ? 'would hold back' : 'not deleting'}: ${problem}`,
		)
		return
	}
	if (o.dryRun) {
		for (const c of mine)
			log.info(
				`  → would delete comment #${c.id}${c.page && c.page > 1 ? ` (comment page ${c.page})` : ''} "${c.text.replace(/\s+/g, ' ').slice(0, 50)}"`,
			)
		return
	}

	// 3. delete, then verify across ALL comment pages (deleting can shift
	//    later comments onto earlier pages)
	const submitted: number[] = []
	for (const c of mine) {
		if (o.isStopping()) break
		const r = await submitCommentDelete(
			session,
			db,
			cfg,
			post.board,
			postId,
			c.id,
		)
		if (r.kind === 'submitted' || r.kind === 'already-gone')
			submitted.push(c.id)
		else if (r.kind === 'refused') {
			db.setCommentStatus(c.id, 'failed', { error: r.detail })
			t.failed++
			log.error(`  → comment #${c.id} refused: ${r.detail}`)
		} else fail(db, c.id, r.detail, t)
	}
	if (!submitted.length) return
	const after = await collectAllComments(session, post.board, postId)
	if (after.kind === 'gone') {
		for (const id of submitted) markDeleted(db, id, t)
		return
	}
	if (after.kind === 'error') {
		for (const id of submitted) fail(db, id, `verify: ${after.detail}`, t)
		return
	}
	for (const id of submitted) {
		const c = after.comments.find(x => x.id === id)
		if (!c || c.deleted) markDeleted(db, id, t)
		else
			fail(
				db,
				id,
				`still visible after delete (comment page ${c.page})`,
				t,
			)
	}
	log.info(
		`  → deleted ${submitted.filter(id => db.getComment(id)?.status === 'deleted').length}/${mine.length} (verified across all comment pages)`,
	)
}

function markDeleted(db: Db, id: number, t: CommentTally) {
	db.setCommentStatus(id, 'deleted', {
		deleted_at: new Date().toISOString(),
		error: null,
	})
	db.event('comment-deleted', id)
	t.deleted++
}

function fail(db: Db, id: number, detail: string, t: CommentTally) {
	const n = db.bumpCommentAttempts(id, detail)
	if (n >= MAX_ATTEMPTS) db.setCommentStatus(id, 'failed')
	db.event('comment-error', id, detail)
	log.error(`  → comment #${id}: ${detail.split('\n')[0]} (attempt ${n})`)
	t.failed++
}

function safe(s: string): string {
	return s.replace(/[^\w.-]+/g, '_')
}
