import * as cheerio from 'cheerio'
import { SITE } from './config.ts'

export interface ListRow {
	id: number
	href: string
	title: string
	author: string
	authorFilter: string | null
	boardName: string | null
	category: string | null
	createdAt: string | null
	views: number | null
	commentCount: number | null
}

/** Parse a board / search listing page (`/b/{board}?target=nickname&keyword=...`). */
export function parseList(html: string): { rows: ListRow[]; pages: number[] } {
	const $ = cheerio.load(html)
	const rows: ListRow[] = []
	$('.list-table a.vrow.column').each((_, el) => {
		const a = $(el)
		if (a.hasClass('notice') || a.find('.col-ad').length) return
		const href = a.attr('href') ?? ''
		const m = href.match(/\/b\/([^/?#]+)\/(\d+)/)
		if (!m) return
		const badges = a
			.find('.col-title .badges .badge')
			.map((_, b) => $(b).text().trim())
			.get()
		const titleEl = a.find('.col-title .title').clone()
		titleEl.find('.media-icon, .badge').remove()
		const authorEl = a.find('.col-author .user-info')
		rows.push({
			id: Number(m[2]),
			href,
			title: titleEl.text().replace(/\s+/g, ' ').trim(),
			author:
				authorEl.find('[data-filter]').first().text().trim() ||
				a.find('.col-author').text().trim(),
			authorFilter:
				authorEl.find('[data-filter]').first().attr('data-filter') ??
				null,
			// On /b/breaking the first badge is the origin channel's name, the second the category.
			boardName: badges.length >= 2 ? badges[0]! : null,
			category: badges.length >= 2 ? badges[1]! : (badges[0] ?? null),
			createdAt: a.find('.col-time time').attr('datetime') ?? null,
			views: toInt(a.find('.col-view').text()),
			commentCount: toInt(
				a.find('.comment-count').text().replace(/[[\]]/g, ''),
			),
		})
	})
	const pages = $('.pagination a.page-link')
		.map((_, el) =>
			Number(($(el).attr('href') ?? '').match(/[?&]p=(\d+)/)?.[1]),
		)
		.get()
		.filter(n => Number.isFinite(n))
	return { rows, pages }
}

export interface MediaRef {
	kind: 'image' | 'video' | 'poster' | 'avatar' | 'emoticon' | 'other'
	url: string
	original: string | null
	where: 'content' | 'comment' | 'head'
}

export interface Comment {
	id: number
	parentId: number | null
	author: string
	authorFilter: string | null
	profileUrl: string | null
	isPostAuthor: boolean
	createdAt: string | null
	html: string
	text: string
	deleted: boolean
	/** The page offers a delete link for this comment (we own it, or moderate). */
	canDelete: boolean
	/** Comment page (`?cp=N`) it was found on; set by the archiver. */
	page?: number
}

export interface PostData {
	id: number
	board: string
	boardName: string | null
	url: string
	title: string
	category: string | null
	author: {
		nickname: string
		filter: string | null
		profileUrl: string | null
		fixed: boolean
	}
	createdAt: string | null
	views: number | null
	upvotes: number | null
	downvotes: number | null
	commentCount: number | null
	contentHtml: string
	contentText: string
	comments: Comment[]
	media: MediaRef[]
	canDelete: boolean
}

export function absUrl(u: string | undefined | null): string | null {
	if (!u) return null
	if (u.startsWith('//')) return 'https:' + u
	if (u.startsWith('/')) return SITE + u
	return u
}

/** Parse a rendered post page. */
export function parsePost(html: string, fallbackId: number): PostData {
	const $ = cheerio.load(html)
	const canonical =
		$('link[rel=canonical]').attr('href') ??
		$('meta[property="og:url"]').attr('content') ??
		''
	const cm = canonical.match(/\/b\/([^/?#]+)\/(\d+)/)
	const board = cm?.[1] ?? 'unknown'
	const id = cm ? Number(cm[2]) : fallbackId

	const head = $('.article-head')
	const titleEl = head.find('.title-row .title').clone()
	const category = titleEl.find('.badge').first().text().trim() || null
	titleEl.find('.badge, i, svg').remove()
	const title = titleEl.text().replace(/\s+/g, ' ').trim()

	const userInfo = head.find('.member-info .user-info').first()
	const authorLink = userInfo.find('a[href^="/u/"]').first()
	const authorNode = userInfo.find('[data-filter]').first()
	const author = {
		nickname: authorNode.text().trim(),
		filter: authorNode.attr('data-filter') ?? null,
		profileUrl: absUrl(authorLink.attr('href')),
		fixed: userInfo.find('.user-fixed').length > 0,
	}

	const stats: Record<string, string> = {}
	head.find('.article-info .head').each((_, el) => {
		const k = $(el).text().trim()
		const v = $(el).next('.body')
		stats[k] = v.text().trim()
	})
	const createdAt =
		head.find('.article-info .date time').attr('datetime') ?? null

	const content = $('.article-content').first()
	const contentHtml = content.html() ?? ''
	const contentText = blockText($, content as never)

	const boardName =
		$('a[href="/b/' + board + '"]')
			.first()
			.text()
			.replace(/채널로 가기/, '')
			.replace(/\s+/g, ' ')
			.trim() || null

	const media: MediaRef[] = []
	const seen = new Set<string>()
	const pushMedia = (m: MediaRef) => {
		if (!m.url || seen.has(m.url)) return
		seen.add(m.url)
		media.push(m)
	}
	const collect = (
		root: cheerio.Cheerio<never>,
		where: MediaRef['where'],
	) => {
		root.find('img, video, source').each((_, el) => {
			const e = $(el)
			const tag = (
				el as unknown as { tagName: string }
			).tagName.toLowerCase()
			const src = absUrl(e.attr('src'))
			const original = absUrl(e.attr('data-originalurl'))
			const isEmoticon =
				e.hasClass('arca-emoticon') ||
				e.hasClass('emoticon') ||
				e.hasClass('twemoji')
			if (src)
				pushMedia({
					kind: isEmoticon
						? 'emoticon'
						: tag === 'img'
							? 'image'
							: 'video',
					url: src,
					original,
					where,
				})
			const poster = absUrl(e.attr('poster'))
			if (poster)
				pushMedia({
					kind: 'poster',
					url: poster,
					original: null,
					where,
				})
		})
	}
	collect(content as never, 'content')
	head.find('.avatar img').each((_, el) => {
		const src = absUrl($(el).attr('src'))
		if (src)
			pushMedia({
				kind: 'avatar',
				url: src,
				original: null,
				where: 'head',
			})
	})

	const comments: Comment[] = []
	$('.article-comment .comment-item').each((_, el) => {
		const c = $(el)
		const cid = Number((c.attr('id') ?? '').replace(/^c_/, ''))
		if (!cid) return
		const ui = c.find('.info-row .user-info').first()
		const an = ui.find('[data-filter]').first()
		const parentHref = c
			.find('.info-row a[href*="#c_"]')
			.first()
			.attr('href')
		const parentId = parentHref ? Number(parentHref.split('#c_')[1]) : null
		const msg = c.find('.message').first()
		comments.push({
			id: cid,
			parentId: parentId && parentId !== cid ? parentId : null,
			author: an.text().trim(),
			authorFilter: an.attr('data-filter') ?? null,
			profileUrl: absUrl(ui.find('a[href^="/u/"]').attr('href')),
			isPostAuthor: ui.hasClass('author'),
			createdAt: c.find('.info-row time').attr('datetime') ?? null,
			html: (msg.html() ?? '').trim(),
			text: blockText($, msg as never),
			deleted: c.hasClass('deleted') || /삭제된 댓글/.test(msg.text()),
			canDelete: c.find(`a[href$="/${cid}/delete"]`).length > 0,
		})
		collect(msg as never, 'comment')
		c.find('.avatar img').each((_, img) => {
			const src = absUrl($(img).attr('src'))
			if (src)
				pushMedia({
					kind: 'avatar',
					url: src,
					original: null,
					where: 'comment',
				})
		})
	})

	return {
		id,
		board,
		boardName,
		url: `${SITE}/b/${board}/${id}`,
		title,
		category,
		author,
		createdAt,
		views: toInt(stats['조회수']),
		upvotes: toInt(stats['추천']),
		downvotes: toInt(stats['비추천']),
		commentCount: toInt(stats['댓글']),
		contentHtml,
		contentText,
		comments,
		media,
		canDelete: $(`a[href$="/${id}/delete"]`).length > 0,
	}
}

/** innerText-like extraction: block elements and <br> become line breaks. */
function blockText(
	$: cheerio.CheerioAPI,
	root: cheerio.Cheerio<never>,
): string {
	const clone = root.clone()
	clone.find('.btn-more').remove() // "펼쳐보기▼" expand button
	clone.find('br').replaceWith('\n')
	clone
		.find('p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote, pre')
		.each((_, el) => {
			$(el).append('\n')
		})
	return normalizeText(clone.text())
}

/**
 * Comment pagination on a post page (`?cp=N#comment`). Busy posts split
 * their comments over several pages; a single load shows only one of them.
 */
export function parseCommentPages(html: string): {
	active: number | null
	pages: number[]
} {
	const $ = cheerio.load(html)
	const pag = $('.article-comment .pagination')
	const pages = new Set<number>()
	pag.find('a[href*="cp="]').each((_, a) => {
		const n = Number(($(a).attr('href') ?? '').match(/[?&]cp=(\d+)/)?.[1])
		if (Number.isFinite(n) && n > 0) pages.add(n)
	})
	const activeA = pag.find('.page-item.active a, .active a, a.active').first()
	const fromHref = Number(
		(activeA.attr('href') ?? '').match(/[?&]cp=(\d+)/)?.[1],
	)
	const fromText = Number(activeA.text().trim())
	const active =
		Number.isFinite(fromHref) && fromHref > 0
			? fromHref
			: Number.isFinite(fromText) && fromText > 0
				? fromText
				: null
	if (active) pages.add(active)
	return { active, pages: [...pages].sort((a, b) => a - b) }
}

export interface ProfileComment {
	id: number
	postId: number
	board: string
	boardName: string | null
	/** Text shown on the profile (a short excerpt of the comment). */
	excerpt: string
	createdAt: string | null
}

/**
 * Parse the "최근 작성 댓글" (recent comments) section of /u/@name. The site
 * shows only the latest ~15; deleting them reveals older ones.
 */
export function parseProfileComments(html: string): {
	comments: ProfileComment[]
	sectionFound: boolean
} {
	const $ = cheerio.load(html)
	const comments: ProfileComment[] = []
	let inComments = false
	let sectionFound = false
	$('.card-block')
		.children()
		.each((_, el) => {
			const e = $(el)
			if (e.is('h5')) {
				inComments = /댓글/.test(e.text())
				if (inComments) sectionFound = true
				return
			}
			if (!inComments) return
			e.find('.user-recent')
				.addBack('.user-recent')
				.each((_, r) => {
					const row = $(r)
					const links = row.find('.col-title a')
					const target = links
						.toArray()
						.map(a => $(a).attr('href') ?? '')
						.find(h => /#c_\d+/.test(h))
					const m = target?.match(/\/b\/([^/?#]+)\/(\d+)\/(\d+)/)
					if (!m) return
					const excerptEl = links
						.filter((_, a) => ($(a).attr('href') ?? '') === target)
						.first()
					comments.push({
						id: Number(m[3]),
						postId: Number(m[2]),
						board: m[1]!,
						boardName:
							links.first().find('.badge').text().trim() || null,
						excerpt: excerptEl.text().replace(/\s+/g, ' ').trim(),
						createdAt:
							row.find('.col-date time').attr('datetime') ?? null,
					})
				})
		})
	return { comments, sectionFound }
}

export function normalizeText(s: string): string {
	return s
		.replace(/\r/g, '')
		.replace(/[ \t ]+/g, ' ')
		.replace(/\n\s*\n+/g, '\n')
		.trim()
}

function toInt(s: string | undefined): number | null {
	if (!s) return null
	const n = Number(s.replace(/[^\d-]/g, ''))
	return Number.isFinite(n) && s.trim() !== '' ? n : null
}
