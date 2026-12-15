import type { Session } from './browser.ts'
import { SITE } from './config.ts'
import { log, sleep } from './log.ts'

export const SEED_MARK = '[arca-cleaner test]'

/**
 * Test helper: create dummy posts in a sandbox channel so the full
 * discover → archive → delete pipeline can be exercised on throwaway data.
 *
 * Everything is done through DOM calls (no synthetic mouse/keyboard): the
 * headful Chrome may sit on an inactive workspace, where Chrome does not
 * ack CDP input events, but DOM-level clicks and navigation work fine.
 */
export async function seedPosts(
	session: Session,
	board: string,
	count: number,
	withImage: boolean,
): Promise<string[]> {
	const urls: string[] = []
	const page = session.currentPage
	for (let i = 1; i <= count; i++) {
		const { state } = await session.goto(`${SITE}/b/${board}/write`)
		if (state.kind !== 'ok') throw new Error(`write page: ${state.kind}`)
		await page.waitForSelector('.fr-element')
		const stamp = new Date().toISOString()
		const title = `${SEED_MARK} ${i}/${count} ${stamp}`
		// Re-use an image already on the arca CDN (the account avatar) so the
		// archiver's media download path gets exercised without an upload.
		const avatar =
			withImage && i === 1
				? await page.evaluate(
						() =>
							document.querySelector<HTMLImageElement>(
								'.avatar img, img[title=avatar]',
							)?.src ?? null,
					)
				: null
		const body =
			`<p>dummy post ${i} created ${stamp} by arca-cleaner seed.</p><p>한글 본문 테스트 — <b>bold</b>, <i>italic</i>.</p>` +
			(avatar ? `<p><img src="${avatar}" alt="seed image"></p>` : '')
		await page.evaluate(
			(t, html) => {
				const input =
					document.querySelector<HTMLInputElement>('#inputTitle')!
				input.value = t
				input.dispatchEvent(new Event('input', { bubbles: true }))
				const ed = document.querySelector<HTMLElement>('.fr-element')!
				ed.innerHTML = html
				ed.dispatchEvent(new Event('input', { bubbles: true }))
				// keep the hidden textarea in sync in case the submit handler reads it
				const ta =
					document.querySelector<HTMLTextAreaElement>('#content')
				if (ta) ta.value = html
			},
			title,
			body,
		)
		await sleep(500)
		session.lastDialog = null
		await Promise.all([
			page
				.waitForNavigation({
					waitUntil: 'domcontentloaded',
					timeout: 30_000,
				})
				.catch(() => null),
			page.evaluate(() =>
				document
					.querySelector<HTMLButtonElement>('#submitBtn')!
					.click(),
			),
		])
		const url = page.url()
		if (!/\/b\/[^/]+\/\d+/.test(url)) {
			const note =
				session.lastDialog ??
				(await page.evaluate(
					() =>
						document
							.querySelector('.alert, .toast, .error')
							?.textContent?.trim() ?? '',
				))
			throw new Error(
				`post creation did not land on a post page: ${url} — ${note}`,
			)
		}
		log.info(`seeded ${url}`)
		urls.push(url)
		// the site enforces a minimum interval between posts
		if (i < count) await sleep(20_000 + Math.random() * 5000)
	}
	return urls
}
