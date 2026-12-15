import fs from 'node:fs'
import type { Config, Range } from './config.ts'
import { jitter, log, sleep } from './log.ts'

export type NavKind = 'list' | 'page'

interface PacerState {
	/** Multiplier on every delay; raised after challenges / 429s, decays slowly. */
	factor: number
	lastChallengeAt: string | null
	challenges: number
}

/**
 * Single choke point for request pacing. Every navigation to arca.live goes
 * through `beforeNav`, so no code path can accidentally hammer the site.
 *
 * - per-kind random gap since the previous navigation (listing pages are the
 *   rate-limited endpoint and get the longest gap)
 * - a long "coffee break" every ~N navigations
 * - adaptive slowdown: each challenge / 429 doubles every delay (up to
 *   `maxFactor`) and forces a long cooldown; the factor decays back towards
 *   1 only after a long streak of clean navigations
 *
 * The slowdown factor is persisted next to the database, so restarting the
 * tool right after a captcha does not reset it to full speed.
 */
export class Pacer {
	private readonly cfg: Config
	private readonly file: string
	private state: PacerState
	private lastNavAt = 0
	private navsSinceBreak = 0
	private nextBreakAt: number
	private cleanStreak = 0

	constructor(cfg: Config) {
		this.cfg = cfg
		this.file = cfg.pacerStatePath
		this.state = this.load()
		this.nextBreakAt = this.pickBreakAt()
		if (this.state.factor > 1)
			log.info(
				`pacer: resuming with slowdown ×${this.state.factor.toFixed(2)} (last challenge ${this.state.lastChallengeAt})`,
			)
	}

	get factor(): number {
		return this.state.factor
	}

	async beforeNav(kind: NavKind): Promise<void> {
		if (this.navsSinceBreak >= this.nextBreakAt) {
			const ms = this.scaled(this.cfg.breakMs)
			log.info(
				`pacer: break for ${fmt(ms)} after ${this.navsSinceBreak} page loads`,
			)
			await sleep(ms)
			this.navsSinceBreak = 0
			this.nextBreakAt = this.pickBreakAt()
		}
		const gap = this.scaled(
			kind === 'list' ? this.cfg.listDelayMs : this.cfg.pageDelayMs,
		)
		const wait = this.lastNavAt + gap - Date.now()
		if (wait > 0) {
			if (wait > 60_000) log.info(`pacer: waiting ${fmt(wait)} (${kind})`)
			await sleep(wait)
		}
		this.lastNavAt = Date.now()
		this.navsSinceBreak++
	}

	/** Pause between media downloads (CDN, separate host — short gap). */
	async beforeMedia(): Promise<void> {
		await sleep(this.scaled(this.cfg.mediaDelayMs))
	}

	/** Navigation finished without challenge / rate limit. */
	onClean(): void {
		this.cleanStreak++
		if (this.state.factor > 1 && this.cleanStreak >= this.cfg.decayAfter) {
			this.state.factor = Math.max(1, this.state.factor / 1.5)
			this.cleanStreak = 0
			log.info(
				`pacer: ${this.cfg.decayAfter} clean loads, slowdown now ×${this.state.factor.toFixed(2)}`,
			)
			this.save()
		}
	}

	/** Called once a challenge has been solved by the human, before retrying. */
	async onChallenge(): Promise<void> {
		this.bump('challenge')
		const ms = this.scaled(this.cfg.cooldownMs, 1)
		log.warn(
			`pacer: cooling down ${fmt(ms)} before touching the site again`,
		)
		await sleep(ms)
		this.lastNavAt = Date.now()
		this.navsSinceBreak = 0
	}

	/** Called on HTTP 429; returns after the back-off. */
	async onRateLimited(attempt: number): Promise<void> {
		this.bump('rate-limit')
		const ms = Math.min(
			60 * 60_000,
			this.scaled(this.cfg.cooldownMs, 1) * 2 ** Math.min(attempt - 1, 3),
		)
		log.warn(`pacer: rate limited; backing off ${fmt(ms)}`)
		await sleep(ms)
		this.lastNavAt = Date.now()
	}

	private bump(why: string) {
		this.cleanStreak = 0
		this.state.factor = Math.min(this.cfg.maxFactor, this.state.factor * 2)
		this.state.lastChallengeAt = new Date().toISOString()
		this.state.challenges++
		log.warn(
			`pacer: ${why} #${this.state.challenges}; slowdown now ×${this.state.factor.toFixed(2)}`,
		)
		this.save()
	}

	private scaled(r: Range, factor = this.state.factor): number {
		return Math.round(jitter(r[0], r[1]) * factor)
	}

	private pickBreakAt(): number {
		const n = this.cfg.breakEvery
		return Math.max(1, jitter(Math.round(n * 0.7), Math.round(n * 1.3)))
	}

	private load(): PacerState {
		try {
			const s = JSON.parse(
				fs.readFileSync(this.file, 'utf8'),
			) as PacerState
			if (typeof s.factor === 'number' && s.factor >= 1) return s
		} catch {}
		return { factor: 1, lastChallengeAt: null, challenges: 0 }
	}

	private save() {
		try {
			fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2))
		} catch (e) {
			log.warn(`pacer: could not save state: ${(e as Error).message}`)
		}
	}
}

export function fmt(ms: number): string {
	const s = Math.round(ms / 1000)
	if (s < 120) return `${s}s`
	const m = Math.round(s / 60)
	return m < 120 ? `${m}m` : `${(m / 60).toFixed(1)}h`
}
