import fs from 'node:fs'
import path from 'node:path'
import { describePacing, loadConfig, type Config } from './config.ts'
import { Session } from './browser.ts'
import { Db, type PostRow } from './db.ts'
import { discover } from './discover.ts'
import { archivePost, archiveProblem } from './archive.ts'
import { deletePost } from './delete.ts'
import { writeReport } from './report.ts'
import { seedPosts } from './seed.ts'
import { serve } from './serve.ts'
import { cleanComments } from './comments.ts'
import { log } from './log.ts'

const HELP = `arca-cleaner — archive and delete your own arca.live posts

usage: pnpm start -- <command> [options]

commands
  discover   list posts by --nickname via /b/<search-board>?target=nickname and store them
  archive    archive every discovered post (html, mhtml, screenshot, media, json)
  delete     delete every archived post (requires --yes)
  run        discover → archive (→ delete each post right after its archive, with --yes) → verify → report
  verify     re-discover and report what is still on the site
  report     write report-*.md/json from the database
  search     full-text search the archive: search --query "text"
  status     print counts
  comments   wipe a user's comments via their profile page: comments --profile <name> [--yes]
             (archives each post first; without --yes only the visible batch is archived)
  serve      browse the archive in a web UI: serve [--port 7710] [--host 127.0.0.1]
  seed       TEST ONLY: create dummy posts in --board (default: logos)

options
  --nickname <name>       author nickname (exact match)            [required for most]
  --search-board <slug>   board to search; 'breaking' = all channels (default: breaking)
  --limit <n>             process at most n posts in this invocation
  --ids 1,2,3             only these post ids
  --yes                   actually delete (otherwise delete step is skipped)
  --dry-run               for delete: log what would be deleted
  --retry-failed          include posts in 'failed' state
  --force                 archive: re-archive even if already archived/skipped
  --rediscover            discover/run: walk the listing again from page 1
  --allow-missing-media   delete even if some media failed to download (default: hold back)
  --profile <name>        comments: profile to walk (Name, Name/12345678, or /u/@… URL)
  --max-passes <n>        comments: stop after n profile reloads (default 2000)
  --data-dir <dir>        where archive.db and archive/ live (default: ./data)
  --config <file>         settings file (default: ./config.json if present; see config.example.json)
  --count <n>             seed: number of posts (default 3)
  --board <slug>          seed: channel (default logos)
  --no-image              seed: do not attach an image
  --query <text>          search: query (FTS5 syntax; plain words work)
`

interface Args {
	cmd: string
	nickname?: string
	searchBoard: string
	limit?: number
	ids?: number[]
	yes: boolean
	dryRun: boolean
	retryFailed: boolean
	force: boolean
	rediscover: boolean
	allowMissingMedia: boolean
	dataDir?: string
	config?: string
	count: number
	board: string
	image: boolean
	query?: string
	profile?: string
	maxPasses: number
	port: number
	host: string
}

function parseArgs(argv: string[]): Args {
	const a: Args = {
		cmd: argv[0] ?? 'help',
		searchBoard: '', // '' = not given; filled from config
		yes: false,
		dryRun: false,
		retryFailed: false,
		force: false,
		rediscover: false,
		maxPasses: 2000,
		port: 0,
		host: '',
		allowMissingMedia: false,
		count: 3,
		board: 'logos',
		image: true,
	}
	for (let i = 1; i < argv.length; i++) {
		const k = argv[i]!
		const v = () => {
			const x = argv[++i]
			if (x === undefined) throw new Error(`missing value for ${k}`)
			return x
		}
		switch (k) {
			case '--nickname':
				a.nickname = v()
				break
			case '--search-board':
				a.searchBoard = v()
				break
			case '--limit':
				a.limit = Number(v())
				break
			case '--ids':
				a.ids = v().split(',').map(Number).filter(Boolean)
				break
			case '--yes':
				a.yes = true
				break
			case '--dry-run':
				a.dryRun = true
				break
			case '--allow-missing-media':
				a.allowMissingMedia = true
				break
			case '--port':
				a.port = Number(v())
				break
			case '--host':
				a.host = v()
				break
			case '--config':
				a.config = v()
				break
			case '--profile':
				a.profile = v()
				break
			case '--max-passes':
				a.maxPasses = Number(v())
				break
			case '--rediscover':
				a.rediscover = true
				break
			case '--force':
				a.force = true
				break
			case '--retry-failed':
				a.retryFailed = true
				break
			case '--data-dir':
				a.dataDir = v()
				break
			case '--count':
				a.count = Number(v())
				break
			case '--board':
				a.board = v()
				break
			case '--no-image':
				a.image = false
				break
			case '--query':
				a.query = v()
				break
			case '-h':
			case '--help':
				a.cmd = 'help'
				break
			default:
				throw new Error(`unknown option ${k}`)
		}
	}
	return a
}

function need(a: Args): string {
	if (!a.nickname) throw new Error('--nickname is required')
	return a.nickname
}

function pick(db: Db, a: Args, statuses: PostRow['status'][]): PostRow[] {
	let rows = statuses.flatMap(s => db.byStatus(s, a.nickname))
	if (a.ids) rows = rows.filter(r => a.ids!.includes(r.id))
	rows.sort((x, y) => y.id - x.id)
	if (a.limit) rows = rows.slice(0, a.limit)
	return rows
}

const MAX_ATTEMPTS = 5

/** Set by the first Ctrl-C; loops stop before starting the next post. */
let stopping = false

type ArchiveTally = { ok: number; failed: number; gone: number }
type DeleteTally = {
	deleted: number
	failed: number
	refused: number
	held: number
}

/** Archive one post and update its row. Returns true if it is now `archived`. */
async function archiveOne(
	session: Session,
	db: Db,
	cfg: Config,
	row: PostRow,
	res: ArchiveTally,
): Promise<boolean> {
	let outcome
	try {
		outcome = await archivePost(
			session,
			db,
			cfg,
			row.id,
			row.board ?? row.search_board,
		)
	} catch (e) {
		outcome = {
			kind: 'error' as const,
			detail: (e as Error).stack ?? String(e),
		}
	}
	if (outcome.kind === 'archived') {
		const { post, dir, mediaOk, mediaFailed } = outcome.result
		db.markArchived(row.id, {
			board: post.board,
			boardName: post.boardName,
			title: post.title,
			author: post.author.nickname,
			category: post.category,
			createdAt: post.createdAt,
			archiveDir: dir,
			json: JSON.parse(
				fs.readFileSync(path.join(dir, 'post.json'), 'utf8'),
			),
			contentText: post.contentText,
			commentsText: post.comments
				.map(c => `${c.author}: ${c.text}`)
				.join('\n'),
		})
		db.event('archived', row.id, {
			dir,
			mediaOk,
			mediaFailed,
			comments: post.comments.length,
		})
		log.info(
			`  → ${path.relative(cfg.dataDir, dir)} (media ${mediaOk} ok / ${mediaFailed} failed, ${post.comments.length} comments)`,
		)
		res.ok++
		if (post.author.nickname !== row.nickname) {
			log.warn(
				`  → author on page is "${post.author.nickname}", expected "${row.nickname}" — archived but marked skipped`,
			)
			db.setStatus(row.id, 'skipped', {
				error: `author mismatch: ${post.author.nickname}`,
			})
			return false
		}
		return true
	}
	if (outcome.kind === 'gone') {
		db.setStatus(row.id, 'gone', {
			error: 'post not found at archive time',
		})
		db.event('gone', row.id)
		log.warn(`  → #${row.id} is gone (already deleted?)`)
		res.gone++
		return false
	}
	db.bumpAttempts(row.id, outcome.detail)
	const attempts = db.get(row.id)!.attempts
	if (attempts >= MAX_ATTEMPTS) db.setStatus(row.id, 'failed')
	db.event('archive-error', row.id, outcome.detail)
	log.error(
		`  → archive error (attempt ${attempts}): ${outcome.detail.split('\n')[0]}`,
	)
	res.failed++
	await session.errorBackoff()
	return false
}

/**
 * Delete one archived post after re-checking author and archive integrity.
 * Never deletes anything whose archive is incomplete.
 */
async function deleteOne(
	session: Session,
	db: Db,
	cfg: Config,
	a: Args,
	id: number,
	res: DeleteTally,
): Promise<void> {
	const nickname = need(a)
	const row = db.get(id)!
	// Hard safety: never delete something whose archived author is not the target.
	if (row.author !== nickname) {
		log.warn(
			`  → not deleting: archived author "${row.author}" != "${nickname}"`,
		)
		db.setStatus(row.id, 'skipped', {
			error: `author mismatch: ${row.author}`,
		})
		res.held++
		return
	}
	const problem = archiveProblem(row.archive_dir, a.allowMissingMedia)
	if (problem) {
		if (a.dryRun) {
			log.warn(`  → would hold back: ${problem} (dry run)`)
			res.held++
			return
		}
		// Send it back for re-archiving (media URLs get re-signed on reload);
		// after MAX_ATTEMPTS it lands in 'failed' for a human to look at.
		db.bumpAttempts(row.id, `archive incomplete: ${problem}`)
		const attempts = db.get(row.id)!.attempts
		db.setStatus(row.id, attempts >= MAX_ATTEMPTS ? 'failed' : 'discovered')
		db.event('delete-held', row.id, problem)
		log.warn(
			`  → not deleting: ${problem} (will re-archive; attempt ${attempts})`,
		)
		res.held++
		return
	}
	if (a.dryRun) {
		log.info(`  → would delete /b/${row.board}/${row.id} (dry run)`)
		return
	}
	let outcome
	try {
		outcome = await deletePost(session, db, cfg, row)
	} catch (e) {
		outcome = {
			kind: 'error' as const,
			detail: (e as Error).stack ?? String(e),
		}
	}
	if (outcome.kind === 'deleted' || outcome.kind === 'already-gone') {
		const ts = new Date().toISOString()
		db.setStatus(row.id, 'deleted', {
			deleted_at: ts,
			deleted_verified_at: ts,
			error: outcome.kind === 'already-gone' ? 'was already gone' : null,
		})
		db.event('deleted', row.id, outcome.kind)
		log.info(`  → deleted (${outcome.kind}, verified)`)
		res.deleted++
	} else if (outcome.kind === 'refused') {
		db.setStatus(row.id, 'failed', { error: outcome.detail })
		db.event('delete-refused', row.id, outcome.detail)
		log.error(`  → refused: ${outcome.detail}`)
		res.refused++
	} else {
		db.bumpAttempts(row.id, outcome.detail)
		const attempts = db.get(row.id)!.attempts
		if (attempts >= MAX_ATTEMPTS) db.setStatus(row.id, 'failed')
		db.event('delete-error', row.id, outcome.detail)
		log.error(
			`  → delete error (attempt ${attempts}): ${outcome.detail.split('\n')[0]}`,
		)
		res.failed++
		await session.errorBackoff()
	}
}

/**
 * Archive queued posts. With `deleteAfter`, each post is deleted right after
 * its own archive is written and checked — deletion starts immediately and an
 * interrupted run never leaves a large archived-but-not-deleted backlog.
 */
async function doArchive(
	session: Session,
	db: Db,
	cfg: Config,
	a: Args,
	deleteAfter = false,
): Promise<{ archive: ArchiveTally; delete: DeleteTally | null }> {
	const rows = pick(
		db,
		a,
		a.force
			? ['discovered', 'failed', 'archived', 'skipped']
			: a.retryFailed
				? ['discovered', 'failed']
				: ['discovered'],
	)
	const res: ArchiveTally = { ok: 0, failed: 0, gone: 0 }
	const del: DeleteTally = { deleted: 0, failed: 0, refused: 0, held: 0 }
	log.info(`archive${deleteAfter ? ' + delete' : ''}: ${rows.length} posts`)
	for (const [i, row] of rows.entries()) {
		if (stopping) break
		log.info(
			`[${i + 1}/${rows.length}] archive #${row.id} "${row.title ?? ''}"`,
		)
		const ok = await archiveOne(session, db, cfg, row, res)
		if (ok && deleteAfter && !stopping) {
			log.info(`[${i + 1}/${rows.length}] delete  #${row.id}`)
			await deleteOne(session, db, cfg, a, row.id, del)
		}
	}
	return { archive: res, delete: deleteAfter ? del : null }
}

/** Delete posts that are already archived (backlog / standalone `delete`). */
async function doDelete(
	session: Session,
	db: Db,
	cfg: Config,
	a: Args,
): Promise<DeleteTally> {
	const rows = pick(
		db,
		a,
		a.retryFailed ? ['archived', 'failed'] : ['archived'],
	).filter(r => r.archive_dir)
	const res: DeleteTally = { deleted: 0, failed: 0, refused: 0, held: 0 }
	log.info(
		`delete: ${rows.length} archived posts${a.dryRun ? ' (dry run)' : ''}`,
	)
	for (const [i, row] of rows.entries()) {
		if (stopping) break
		log.info(
			`[${i + 1}/${rows.length}] delete #${row.id} /b/${row.board} "${row.title ?? ''}"`,
		)
		await deleteOne(session, db, cfg, a, row.id, res)
	}
	return res
}

async function doVerify(
	session: Session,
	db: Db,
	cfg: Config,
	a: Args,
): Promise<number[]> {
	const nickname = need(a)
	const found = await discover(session, db, cfg, {
		nickname,
		searchBoard: a.searchBoard,
		mode: 'fresh',
	})
	const remaining = found.ids.filter(id => db.get(id)?.status !== 'deleted')
	log.info(
		`verify: ${found.seen} posts by ${nickname} still listed on /b/${a.searchBoard}; ${remaining.length} not marked deleted`,
	)
	for (const id of found.ids) {
		const r = db.get(id)
		if (r?.status === 'deleted') {
			log.warn(
				`#${id} marked deleted but still listed — resetting to archived for another attempt`,
			)
			db.setStatus(id, 'archived', { error: 'still listed after delete' })
		}
	}
	return found.ids
}

/**
 * One run per data dir: two runs would share the Chrome, archive the same
 * posts and double the request rate (the fastest way to get captcha'd).
 */
function lockPath(cfg: Config) {
	return path.join(cfg.dataDir, 'run.lock')
}

function acquireLock(cfg: Config) {
	fs.mkdirSync(cfg.dataDir, { recursive: true })
	const file = lockPath(cfg)
	try {
		fs.writeFileSync(file, String(process.pid), { flag: 'wx' })
		return
	} catch {}
	const pid = Number(fs.readFileSync(file, 'utf8'))
	let alive = false
	try {
		process.kill(pid, 0)
		alive = true
	} catch {}
	if (alive)
		throw new Error(
			`another arca-cleaner run (pid ${pid}) is using ${cfg.dataDir}; stop it first`,
		)
	log.warn(`removing stale lock from pid ${pid}`)
	fs.writeFileSync(file, String(process.pid))
}

function releaseLock(cfg: Config) {
	try {
		if (fs.readFileSync(lockPath(cfg), 'utf8') === String(process.pid))
			fs.rmSync(lockPath(cfg))
	} catch {}
}

async function main() {
	// pnpm forwards the `--` separator verbatim (`pnpm start -- run ...`); drop it
	const argv = process.argv.slice(2)
	if (argv[0] === '--') argv.shift()
	const a = parseArgs(argv)
	if (a.cmd === 'help') {
		console.log(HELP)
		return
	}
	const cfg = loadConfig({ configFile: a.config, dataDir: a.dataDir })
	// CLI flags win; anything not given on the command line comes from config
	a.nickname ??= cfg.nickname ?? undefined
	a.profile ??= cfg.profile ?? undefined
	a.searchBoard ||= cfg.searchBoard
	a.allowMissingMedia ||= cfg.allowMissingMedia
	a.port ||= cfg.servePort
	a.host ||= cfg.serveHost
	if (a.cmd === 'serve') {
		// read-only and long-lived: no lock, no run record
		serve(cfg, a.host, a.port)
		return
	}
	const readOnly = ['status', 'search', 'report'].includes(a.cmd)
	if (!readOnly) acquireLock(cfg)
	const db = new Db(cfg.dbPath)
	const runId = db.startRun(a.cmd, a)
	let session: Session | null = null
	const withSession = async () => {
		if (!session) {
			log.info(
				`config: ${cfg.configFile ?? 'built-in defaults'}; data: ${cfg.dataDir}; pacing: ${describePacing(cfg)}`,
			)
			session = new Session(cfg)
			await session.connect()
		}
		return session
	}
	process.on('SIGINT', () => {
		if (stopping) {
			releaseLock(cfg)
			process.exit(130)
		}
		stopping = true
		log.warn(
			'Ctrl-C: stopping after the current post (press again to quit immediately)',
		)
	})

	try {
		switch (a.cmd) {
			case 'status': {
				console.log('posts:', db.counts(a.nickname))
				const cc = db.commentCounts(a.profile)
				if (Object.keys(cc).length) console.log('comments:', cc)
				break
			}
			case 'comments': {
				if (!a.profile)
					throw new Error(
						'--profile is required (or "profile" in config.json)',
					)
				if (a.yes && a.dryRun)
					throw new Error('use either --yes or --dry-run')
				const t = await cleanComments(await withSession(), db, cfg, {
					profile: a.profile,
					yes: a.yes,
					dryRun: a.dryRun,
					allowMissingMedia: a.allowMissingMedia,
					maxPasses: a.maxPasses,
					isStopping: () => stopping,
				})
				log.info(`comments: ${t.stopReason}`)
				const report = writeReport(db, cfg, a.nickname, { comments: t })
				log.info(`report: ${report}`)
				console.log('comments:', db.commentCounts(a.profile))
				break
			}
			case 'search': {
				if (!a.query) throw new Error('--query required')
				for (const r of db.search(a.query)) {
					console.log(
						`#${r.id} [${r.status}] /b/${r.board} ${(r.created_at ?? '').slice(0, 10)} "${r.title}"\n    ${r.snippet.replace(/\n/g, ' ').replace(/\x02/g, '[').replace(/\x03/g, ']')}\n    ${r.archive_dir ?? ''}`,
					)
				}
				break
			}
			case 'report': {
				console.log('report:', writeReport(db, cfg, a.nickname))
				break
			}
			case 'seed': {
				const s = await withSession()
				const urls = await seedPosts(s, a.board, a.count, a.image)
				console.log(urls.join('\n'))
				break
			}
			case 'discover': {
				const s = await withSession()
				const r = await discover(s, db, cfg, {
					nickname: need(a),
					searchBoard: a.searchBoard,
					mode: a.rediscover ? 'restart' : 'resume',
				})
				console.log(r)
				break
			}
			case 'archive': {
				console.log(await doArchive(await withSession(), db, cfg, a))
				break
			}
			case 'delete': {
				if (!a.yes && !a.dryRun)
					throw new Error('delete requires --yes (or --dry-run)')
				console.log(await doDelete(await withSession(), db, cfg, a))
				break
			}
			case 'verify': {
				await doVerify(await withSession(), db, cfg, a)
				console.log(db.counts(a.nickname))
				break
			}
			case 'run': {
				const nickname = need(a)
				const s = await withSession()
				const d = await discover(s, db, cfg, {
					nickname,
					searchBoard: a.searchBoard,
					mode: a.rediscover ? 'restart' : 'resume',
				})
				log.info(`discovered ${d.seen} (${d.added} new)`)
				let backlog = null
				if (a.yes && !stopping) {
					// posts archived by an earlier run without --yes
					backlog = await doDelete(s, db, cfg, a)
					log.info(`backlog delete done: ${JSON.stringify(backlog)}`)
				} else if (!a.yes) {
					log.info(
						'no --yes: archiving only, nothing will be deleted',
					)
				}
				const ar = stopping
					? null
					: await doArchive(s, db, cfg, a, a.yes)
				log.info(
					`archive${a.yes ? ' + delete' : ''} done: ${JSON.stringify(ar)}`,
				)
				// final pass: is anything by this nickname still listed?
				if (a.yes && !stopping && !a.ids && !a.limit)
					await doVerify(s, db, cfg, a)
				const report = writeReport(db, cfg, nickname, {
					discovered: d,
					backlogDelete: backlog,
					archive: ar?.archive ?? null,
					delete: ar?.delete ?? null,
					interrupted: stopping,
				})
				log.info(`report: ${report}`)
				console.log(db.counts(nickname))
				break
			}
			default:
				console.log(HELP)
				process.exitCode = 2
		}
	} finally {
		db.finishRun(runId)
		if (session) await (session as Session).close()
		db.close()
		if (!readOnly) releaseLock(cfg)
	}
}

main().catch(e => {
	log.error(e)
	process.exit(1)
})
