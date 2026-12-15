import type { Session } from './browser.ts'
import type { Db, PostRow } from './db.ts'
import type { Config } from './config.ts'
import { SITE } from './config.ts'
import { log, sleep } from './log.ts'

export type DeleteOutcome =
	| { kind: 'deleted' }
	| { kind: 'already-gone' }
	| { kind: 'refused'; detail: string } // site refused (e.g. undeletable category) — permanent
	| { kind: 'error'; detail: string } // transient; retry later

/** True when the post page says the post no longer exists. */
export async function isGone(
	session: Session,
	board: string,
	id: number,
): Promise<boolean> {
	const { state } = await session.goto(`${SITE}/b/${board}/${id}`)
	if (state.kind === 'not-found') return true
	if (state.kind !== 'ok') return false
	return session.currentPage.evaluate(pid => {
		const hasArticle =
			!!document.querySelector('.article-content') &&
			!!document.querySelector(
				`a[href$="/${pid}/delete"], .article-head .title`,
			)
		const text = document.body.innerText.slice(0, 600)
		return (
			!hasArticle ||
			/삭제된 게시물|존재하지 않는 게시물|삭제되었습니다/.test(text)
		)
	}, id)
}

/**
 * Delete a post the way a human does: open `/delete`, press the red button,
 * then re-open the post and insist that it is really gone before reporting
 * success. Author identity is checked by the caller against the archive.
 */
export async function deletePost(
	session: Session,
	db: Db,
	cfg: Config,
	row: PostRow,
): Promise<DeleteOutcome> {
	const board = row.board ?? row.search_board
	const delUrl = `${SITE}/b/${board}/${row.id}/delete`
	const { state } = await session.goto(delUrl)
	if (state.kind === 'not-found') {
		return (await isGone(session, board, row.id))
			? { kind: 'already-gone' }
			: {
					kind: 'error',
					detail: 'delete page 404 but post still visible',
				}
	}
	if (state.kind === 'logged-out') {
		await session.waitForHuman(
			'Session is LOGGED OUT. Log in again in the Chrome window.',
		)
		return { kind: 'error', detail: 'logged out' }
	}
	// "접근할 수 있는 권한이 없습니다" (channel ban / no-delete rule): permanent,
	// retrying only burns requests
	if (
		state.kind === 'error' &&
		/http 403/.test(state.detail) &&
		/권한이 없습니다/.test(state.detail)
	)
		return {
			kind: 'refused',
			detail: 'no permission (HTTP 403 권한이 없습니다)',
		}
	if (state.kind !== 'ok')
		return {
			kind: 'error',
			detail: `${state.kind} ${'detail' in state ? state.detail : ''}`,
		}

	const page = session.currentPage
	const form = await page.evaluate(pid => {
		const f = document.querySelector<HTMLFormElement>(
			`form[action$="/${pid}/delete"]`,
		)
		if (!f)
			return {
				found: false as const,
				text: document.body.innerText.slice(0, 500),
			}
		return {
			found: true as const,
			csrf:
				f.querySelector<HTMLInputElement>('input[name=_csrf]')?.value ??
				null,
			hasButton: !!f.querySelector('button[type=submit]'),
			text: f.innerText.slice(0, 300),
		}
	}, row.id)
	if (!form.found || !form.csrf || !form.hasButton) {
		return {
			kind: 'refused',
			detail: `no delete form: ${form.text.replace(/\s+/g, ' ').slice(0, 200)}`,
		}
	}

	// small human-like hesitation before the irreversible click
	await sleep(3000 + Math.random() * 5000)
	const [resp] = await Promise.all([
		page
			.waitForNavigation({
				waitUntil: 'domcontentloaded',
				timeout: cfg.navTimeoutMs,
			})
			.catch(() => null),
		// DOM-level click (not CDP Input): works even when the Chrome window is on
		// an inactive workspace, where synthetic input events are never acked.
		page.evaluate(
			pid =>
				document
					.querySelector<HTMLButtonElement>(
						`form[action$="/${pid}/delete"] button[type=submit]`,
					)!
					.click(),
			row.id,
		),
	])
	const after = await page
		.evaluate(() => ({
			url: location.href,
			text: document.body.innerText.slice(0, 400),
			alert:
				document
					.querySelector('.alert, .error, .toast')
					?.textContent?.trim() ?? null,
		}))
		.catch(() => ({ url: '', text: '', alert: null }))
	db.event('delete-click', row.id, {
		status: resp?.status() ?? null,
		url: after.url,
		alert: after.alert,
	})

	await sleep(1500)
	if (await isGone(session, board, row.id)) return { kind: 'deleted' }

	// Still visible: was the submission rejected outright?
	if (after.alert || /captcha|로봇|차단|제한/i.test(after.text)) {
		return {
			kind: 'error',
			detail: `post still visible after delete; page said: ${(after.alert ?? after.text).slice(0, 200)}`,
		}
	}
	return { kind: 'error', detail: 'post still visible after delete' }
}

export type CommentDeleteOutcome =
	| { kind: 'submitted' }
	| { kind: 'already-gone' }
	| { kind: 'refused'; detail: string }
	| { kind: 'error'; detail: string }

/**
 * Open `/b/{board}/{post}/{comment}/delete` and press the site's own delete
 * button. Success is NOT assumed here — the caller re-loads the post once
 * for all comments deleted on it and checks each id is gone.
 */
export async function submitCommentDelete(
	session: Session,
	db: Db,
	cfg: Config,
	board: string,
	postId: number,
	commentId: number,
): Promise<CommentDeleteOutcome> {
	const { state } = await session.goto(
		`${SITE}/b/${board}/${postId}/${commentId}/delete`,
	)
	if (state.kind === 'not-found') return { kind: 'already-gone' }
	if (state.kind === 'logged-out') {
		await session.waitForHuman(
			'Session is LOGGED OUT. Log in again in the Chrome window.',
		)
		return { kind: 'error', detail: 'logged out' }
	}
	// "접근할 수 있는 권한이 없습니다" (channel ban / no-delete rule): permanent,
	// retrying only burns requests
	if (
		state.kind === 'error' &&
		/http 403/.test(state.detail) &&
		/권한이 없습니다/.test(state.detail)
	)
		return {
			kind: 'refused',
			detail: 'no permission (HTTP 403 권한이 없습니다)',
		}
	if (state.kind !== 'ok')
		return {
			kind: 'error',
			detail: `${state.kind} ${'detail' in state ? state.detail : ''}`,
		}
	const page = session.currentPage
	const sel = `form[action$="/${commentId}/delete"]`
	const form = await page.evaluate(s => {
		const f = document.querySelector<HTMLFormElement>(s)
		return f
			? {
					ok:
						!!f.querySelector('input[name=_csrf]') &&
						!!f.querySelector('button[type=submit]'),
					text: f.innerText.slice(0, 200),
				}
			: { ok: false, text: document.body.innerText.slice(0, 300) }
	}, sel)
	if (!form.ok)
		return {
			kind: 'refused',
			detail: `no delete form: ${form.text.replace(/\s+/g, ' ').slice(0, 160)}`,
		}
	await sleep(2000 + Math.random() * 4000)
	const [resp] = await Promise.all([
		page
			.waitForNavigation({
				waitUntil: 'domcontentloaded',
				timeout: cfg.navTimeoutMs,
			})
			.catch(() => null),
		// DOM-level click: works with the window on an inactive workspace
		page.evaluate(
			s =>
				document
					.querySelector<HTMLButtonElement>(
						`${s} button[type=submit]`,
					)!
					.click(),
			sel,
		),
	])
	db.event('comment-delete-click', commentId, {
		status: resp?.status() ?? null,
		url: page.url(),
	})
	return { kind: 'submitted' }
}
