import fs from 'node:fs'
import path from 'node:path'
import type { Db, PostRow } from './db.ts'
import type { Config } from './config.ts'

export function writeReport(
	db: Db,
	cfg: Config,
	nickname: string | undefined,
	extra: Record<string, unknown> = {},
): string {
	const rows = db.all(nickname)
	const counts = db.counts(nickname)
	const stamp = new Date().toISOString().replace(/[:.]/g, '-')
	const base = path.join(cfg.dataDir, `report-${nickname ?? 'all'}-${stamp}`)
	fs.mkdirSync(cfg.dataDir, { recursive: true })

	const json = {
		generatedAt: new Date().toISOString(),
		nickname,
		counts,
		...extra,
		posts: rows.map(slim),
	}
	fs.writeFileSync(base + '.json', JSON.stringify(json, null, 2))

	const sect = (title: string, list: PostRow[]) =>
		list.length
			? `\n## ${title} (${list.length})\n\n| id | board | title | created | archive | note |\n|---|---|---|---|---|---|\n` +
				list
					.map(
						r =>
							`| ${r.id} | ${r.board ?? r.board_name ?? ''} | ${md(r.title)} | ${(r.created_at ?? '').slice(0, 10)} | ${r.archive_dir ? `\`${path.relative(cfg.dataDir, r.archive_dir)}\`` : ''} | ${md(r.error)} |`,
					)
					.join('\n') +
				'\n'
			: ''
	const by = (s: string) => rows.filter(r => r.status === s)
	const md_ = `# arca-cleaner report${nickname ? ` — ${nickname}` : ''}

Generated: ${json.generatedAt}

| status | count |
|---|---|
${Object.entries(counts)
	.map(([k, v]) => `| ${k} | ${v} |`)
	.join('\n')}
| **total** | **${rows.length}** |
${Object.entries(extra)
	.map(
		([k, v]) =>
			`\n- ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`,
	)
	.join('')}
${sect('Failed — needs attention', by('failed'))}${sect('Skipped (author mismatch / filtered)', by('skipped'))}${sect('Archived, not deleted', by('archived'))}${sect('Discovered, not archived', by('discovered'))}${sect('Gone before archive', by('gone'))}${sect('Deleted', by('deleted'))}`
	const comments = db.allComments()
	let cmd = ''
	if (comments.length) {
		const cc = db.commentCounts()
		const csect = (title: string, list: typeof comments) =>
			list.length
				? `\n### ${title} (${list.length})\n\n| comment | post | text | written | note |\n|---|---|---|---|---|\n` +
					list
						.map(
							c =>
								`| ${c.id} | /b/${c.board}/${c.post_id} ${md(c.post_title)} | ${md(c.text ?? c.excerpt)} | ${(c.created_at ?? '').slice(0, 10)} | ${md(c.error)} |`,
						)
						.join('\n') +
					'\n'
				: ''
		const byC = (st: string) => comments.filter(c => c.status === st)
		cmd =
			`\n## Comments\n\n| status | count |\n|---|---|\n${Object.entries(
				cc,
			)
				.map(([k, v]) => `| ${k} | ${v} |`)
				.join('\n')}\n| **total** | **${comments.length}** |\n` +
			csect('Failed / undeletable', byC('failed')) +
			csect('Archived, not deleted', byC('archived')) +
			csect('Found, not archived', byC('found')) +
			csect('Unreachable (post gone)', byC('gone')) +
			csect('Deleted', byC('deleted'))
	}
	fs.writeFileSync(base + '.md', md_ + cmd)
	return base + '.md'
}

function slim(r: PostRow) {
	const { json, ...rest } = r
	return rest
}

function md(s: string | null): string {
	return (s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 120)
}
