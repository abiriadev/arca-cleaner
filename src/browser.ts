import puppeteer, {
	type Browser,
	type CDPSession,
	type Page,
	type HTTPResponse,
} from 'puppeteer-core'
import type { Config } from './config.ts'
import { log, sleep, jitter } from './log.ts'
import { Pacer, fmt, type NavKind } from './pacer.ts'

export type FetchResult =
	{ bytes: Buffer; contentType: string } | { unavailable: number } | null

export type PageState =
	| { kind: 'ok' }
	| { kind: 'challenge'; detail: string }
	| { kind: 'logged-out' }
	| { kind: 'rate-limited' }
	| { kind: 'not-found' }
	| { kind: 'error'; detail: string }

/**
 * Thin wrapper around a single tab in the user's already-running Chrome.
 * All site traffic goes through the real browser so that cookies, TLS
 * fingerprint and Cloudflare clearance are exactly what a human has.
 */
export class Session {
	private browser!: Browser
	private page!: Page
	private cdp: CDPSession | null = null
	private readonly cfg: Config
	readonly pacer: Pacer
	private connecting: Promise<void> | null = null
	/** Message of the most recent alert/confirm shown by the page (auto-accepted). */
	lastDialog: string | null = null

	constructor(cfg: Config) {
		this.cfg = cfg
		this.pacer = new Pacer(cfg)
	}

	async connect(): Promise<void> {
		if (this.connecting) return this.connecting
		this.connecting = (async () => {
			let lastErr: unknown
			for (let attempt = 1; attempt <= 60; attempt++) {
				try {
					this.browser = await puppeteer.connect({
						browserURL: this.cfg.browserUrl,
						defaultViewport: null,
						protocolTimeout: 180_000,
					})
					this.page = await this.browser.newPage()
					this.cdp = null
					await this.page.setViewport({
						width: this.cfg.viewportWidth,
						height: 900,
					})
					this.page.setDefaultNavigationTimeout(this.cfg.navTimeoutMs)
					this.page.setDefaultTimeout(this.cfg.navTimeoutMs)
					// JS dialogs (alert/confirm) would block every later CDP call. Log and accept them.
					this.page.on('dialog', d => {
						this.lastDialog = d.message()
						log.warn(`page dialog [${d.type()}]: ${d.message()}`)
						d.accept().catch(() => {})
					})
					this.browser.on('disconnected', () => {
						log.warn('browser disconnected')
					})
					log.info(
						`connected to ${this.cfg.browserUrl} (${await this.browser.version()})`,
					)
					return
				} catch (e) {
					lastErr = e
					log.warn(
						`cannot connect to Chrome at ${this.cfg.browserUrl} (attempt ${attempt}): ${(e as Error).message}`,
					)
					await sleep(10_000)
				}
			}
			throw lastErr
		})()
		try {
			await this.connecting
		} finally {
			this.connecting = null
		}
	}

	get currentPage(): Page {
		return this.page
	}

	private async ensureAlive(): Promise<void> {
		if (!this.browser?.connected || this.page.isClosed()) {
			log.warn('tab/browser gone, reconnecting')
			await this.connect()
		}
	}

	async close(): Promise<void> {
		try {
			if (this.page && !this.page.isClosed()) await this.page.close()
		} catch {}
		try {
			this.browser?.disconnect()
		} catch {}
	}

	/** Extra back-off after a failed post (on top of normal pacing). */
	async errorBackoff(): Promise<void> {
		const [a, b] = this.cfg.pageDelayMs
		await sleep(jitter(a, b) * 2 * this.pacer.factor)
	}

	/**
	 * Navigate (paced) and classify the resulting page.
	 *
	 * On a challenge: ring the bell and wait up to `challengeWaitMs` for a
	 * human (or Cloudflare's own JS check) to clear it. If nobody does, step
	 * away from the site, cool down for a long time and try again — so an
	 * unattended run degrades to "slow" instead of "stuck". Never returns a
	 * challenge state.
	 */
	async goto(
		url: string,
		opts: {
			waitUntil?: 'domcontentloaded' | 'networkidle2'
			kind?: NavKind
		} = {},
	): Promise<{ state: PageState; response: HTTPResponse | null }> {
		await this.ensureAlive()
		let response: HTTPResponse | null = null
		let errors = 0
		let limited = 0
		for (;;) {
			await this.pacer.beforeNav(opts.kind ?? 'page')
			try {
				response = await this.page.goto(url, {
					waitUntil: opts.waitUntil ?? 'domcontentloaded',
				})
			} catch (e) {
				const msg = (e as Error).message
				if (++errors >= 5)
					return {
						state: { kind: 'error', detail: msg },
						response: null,
					}
				log.warn(`goto ${url} failed (${msg}), retry ${errors}`)
				await sleep(5000 * errors)
				await this.ensureAlive()
				continue
			}
			const state = await this.classify(response)
			if (state.kind === 'challenge') {
				const solved = await this.waitForHuman(
					`CHALLENGE on ${url}: ${state.detail}. Solve it in the Chrome window (waiting up to ${fmt(this.cfg.challengeWaitMs)}, then backing off).`,
				)
				if (!solved) {
					log.warn(
						'challenge not solved in time; leaving the site alone for a while',
					)
					await this.page.goto('about:blank').catch(() => null)
				}
				await this.pacer.onChallenge()
				continue
			}
			if (state.kind === 'rate-limited') {
				await this.page.goto('about:blank').catch(() => null)
				await this.pacer.onRateLimited(++limited)
				continue
			}
			this.pacer.onClean()
			return { state, response }
		}
	}

	async classify(response: HTTPResponse | null): Promise<PageState> {
		const status = response?.status() ?? 0
		const headers = response?.headers() ?? {}
		const info = await this.page
			.evaluate(() => ({
				title: document.title,
				hasChallenge: !!document.querySelector(
					// Cloudflare, reCAPTCHA, and arca.live's own bot check
					// ("봇을 아십니까?" — an hCaptcha form served with HTTP 429)
					'#challenge-form, #challenge-running, .cf-turnstile, iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha/api2/bframe"], #cf-chl-widget, .g-recaptcha, #hcaptcha-form, .h-captcha, iframe[src*="hcaptcha.com"]',
				),
				hasLogin: !!document.querySelector('a[href^="/u/login"]'),
				hasLogout: !!document.querySelector('a[href^="/u/logout"]'),
				text: document.body?.innerText?.slice(0, 400) ?? '',
			}))
			.catch(() => ({
				title: '',
				hasChallenge: false,
				hasLogin: false,
				hasLogout: false,
				text: '',
			}))

		if (
			headers['cf-mitigated'] === 'challenge' ||
			/just a moment|잠시만 기다리/i.test(info.title) ||
			/봇을 아십니까|비정상적인 접속/.test(info.text) ||
			info.hasChallenge
		) {
			return {
				kind: 'challenge',
				detail: `status=${status} title="${info.title}"`,
			}
		}
		if (status === 429 || /too many requests|rate limit/i.test(info.title))
			return { kind: 'rate-limited' }
		if (status === 404) return { kind: 'not-found' }
		if (status >= 500) return { kind: 'error', detail: `http ${status}` }
		if (info.hasLogin && !info.hasLogout) return { kind: 'logged-out' }
		if (status === 403 || status === 451)
			return {
				kind: 'error',
				detail: `http ${status}: ${info.text.slice(0, 120)}`,
			}
		return { kind: 'ok' }
	}

	/**
	 * Bring the tab to front and poll until the page is no longer a challenge
	 * / login wall. Returns false if `challengeWaitMs` elapsed first
	 * (0 = wait forever).
	 */
	async waitForHuman(reason: string): Promise<boolean> {
		log.attention(reason)
		try {
			await this.page.bringToFront()
		} catch {}
		const started = Date.now()
		let lastBell = started
		for (;;) {
			await sleep(5000)
			const state = await this.classify(null).catch((): PageState => ({
				kind: 'challenge',
				detail: 'evaluate failed',
			}))
			if (state.kind !== 'challenge' && state.kind !== 'logged-out') {
				log.info(`cleared after ${fmt(Date.now() - started)}`)
				return true
			}
			if (
				this.cfg.challengeWaitMs > 0 &&
				Date.now() - started > this.cfg.challengeWaitMs
			)
				return false
			if (Date.now() - lastBell > 5 * 60_000) {
				process.stdout.write('\x07')
				lastBell = Date.now()
			}
		}
	}

	/** Scroll through the page so lazy-loaded media is fetched before capture. */
	async scrollThrough(): Promise<void> {
		await this.page.evaluate(async () => {
			const step = Math.max(400, window.innerHeight * 0.8)
			let y = 0
			const max = () => document.documentElement.scrollHeight
			while (y < max()) {
				y += step
				window.scrollTo(0, y)
				await new Promise(r => setTimeout(r, 120))
			}
			window.scrollTo(0, 0)
		})
		try {
			await this.page.waitForNetworkIdle({
				idleTime: 600,
				timeout: 8_000,
			})
		} catch {
			/* video streams may never go idle; fine */
		}
	}

	/**
	 * Download a URL through Chrome's network stack on behalf of the current
	 * page (CDP `Network.loadNetworkResource`): same cookies, headers and
	 * TLS fingerprint as the page's own image loads, no CORS restrictions,
	 * and no extra tabs or navigations.
	 */
	/**
	 * Returns the body, `{ unavailable: status }` when the server definitively
	 * refuses (403/404/410 — e.g. an expired signature baked into the page;
	 * retrying cannot help), or null after repeated transient failures.
	 */
	async fetchBinary(url: string): Promise<FetchResult> {
		await this.ensureAlive()
		await this.pacer.beforeMedia()
		for (let attempt = 1; attempt <= 3; attempt++) {
			try {
				if (!this.cdp) {
					this.cdp = await this.page.createCDPSession()
					await this.cdp.send('Network.enable')
				}
				const { frameTree } = await this.cdp.send('Page.getFrameTree')
				const frameId = frameTree.frame.id
				const { resource } = await this.cdp.send(
					'Network.loadNetworkResource',
					{
						frameId,
						url,
						options: {
							disableCache: false,
							includeCredentials: true,
						},
					},
				)
				const status = resource.httpStatusCode ?? 0
				if (!resource.success || !resource.stream) {
					if ([403, 404, 410].includes(status)) {
						log.warn(
							`media unavailable at source (http ${status}): ${url}`,
						)
						return { unavailable: status }
					}
					throw new Error(
						`http ${status} ${resource.netErrorName ?? ''}`.trim(),
					)
				}
				const chunks: Buffer[] = []
				try {
					for (;;) {
						const r = await this.cdp.send('IO.read', {
							handle: resource.stream,
							size: 1 << 20,
						})
						chunks.push(
							Buffer.from(
								r.data,
								r.base64Encoded ? 'base64' : 'utf8',
							),
						)
						if (r.eof) break
					}
				} finally {
					await this.cdp
						.send('IO.close', { handle: resource.stream })
						.catch(() => {})
				}
				const headers = resource.headers ?? {}
				const ct =
					Object.entries(headers).find(
						([k]) => k.toLowerCase() === 'content-type',
					)?.[1] ?? ''
				return { bytes: Buffer.concat(chunks), contentType: String(ct) }
			} catch (e) {
				log.warn(
					`fetch ${url} failed (attempt ${attempt}): ${(e as Error).message}`,
				)
				// session may be stale after a reconnect / tab crash
				await this.cdp?.detach().catch(() => {})
				this.cdp = null
			}
			await sleep(2000 * attempt)
		}
		return null
	}

	async fetchText(url: string): Promise<string | null> {
		const r = await this.fetchBinary(url)
		return r && 'bytes' in r ? r.bytes.toString('utf8') : null
	}
}
