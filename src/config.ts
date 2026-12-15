import fs from 'node:fs'
import path from 'node:path'

export interface Config {
	/** File the settings were read from, if any. */
	configFile: string | null
	/** DevTools endpoint of the already-running, logged-in Chrome. */
	browserUrl: string
	/** Root directory for all output (db + archive dirs). */
	dataDir: string
	dbPath: string
	archiveDir: string
	/** Default for --nickname. */
	nickname: string | null
	/** Default for --search-board. */
	searchBoard: string
	/** Default for comments --profile. */
	profile: string | null
	/** Random gap between two post-page / delete-page loads. */
	pageDelayMs: Range
	/** Random gap between two search-listing pages (the rate-limited endpoint). */
	listDelayMs: Range
	/** Random gap between two media downloads (CDN). */
	mediaDelayMs: Range
	/** Take a long break roughly every N page loads (±30%). */
	breakEvery: number
	breakMs: Range
	/** Cooldown after a solved challenge / 429 (before the slowdown factor). */
	cooldownMs: Range
	/** Upper bound for the adaptive slowdown multiplier. */
	maxFactor: number
	/** Clean page loads needed before the slowdown multiplier is reduced. */
	decayAfter: number
	pacerStatePath: string
	navTimeoutMs: number
	/** How long to wait for a human to clear a challenge before backing off and retrying (0 = forever). */
	challengeWaitMs: number
	viewportWidth: number
	/** Delete even if some media failed to download. */
	allowMissingMedia: boolean
	serveHost: string
	servePort: number
}

/** [min, max] in milliseconds. */
export type Range = [number, number]

export const SITE = 'https://arca.live'

/**
 * Shape of config.json. Every key is optional; times are in **seconds**.
 * Ranges: `[min, max]`, `"min-max"` or a single number.
 */
interface FileConfig {
	browserUrl?: string
	dataDir?: string
	nickname?: string
	searchBoard?: string
	profile?: string
	pacing?: {
		listDelay?: RangeInput
		pageDelay?: RangeInput
		mediaDelay?: RangeInput
		breakEvery?: number
		breakLength?: RangeInput
		cooldown?: RangeInput
		maxSlowdown?: number
		decayAfter?: number
	}
	challengeWait?: number
	navTimeout?: number
	viewportWidth?: number
	allowMissingMedia?: boolean
	serve?: { host?: string; port?: number }
}

type RangeInput = number | string | [number, number]

const FILE_KEYS: Record<string, readonly string[] | null> = {
	browserUrl: null,
	dataDir: null,
	nickname: null,
	searchBoard: null,
	profile: null,
	pacing: [
		'listDelay',
		'pageDelay',
		'mediaDelay',
		'breakEvery',
		'breakLength',
		'cooldown',
		'maxSlowdown',
		'decayAfter',
	],
	challengeWait: null,
	navTimeout: null,
	viewportWidth: null,
	allowMissingMedia: null,
	serve: ['host', 'port'],
}

const sec = (a: number, b: number): Range => [a * 1000, b * 1000]

const DEFAULTS = {
	browserUrl: 'http://localhost:9223',
	dataDir: 'data',
	searchBoard: 'breaking',
	pageDelayMs: sec(20, 45),
	listDelayMs: sec(45, 90),
	mediaDelayMs: sec(1, 3),
	breakEvery: 25,
	breakMs: sec(10 * 60, 20 * 60),
	cooldownMs: sec(25 * 60, 40 * 60),
	maxFactor: 8,
	decayAfter: 60,
	navTimeoutMs: 90_000,
	challengeWaitMs: 10 * 60_000,
	viewportWidth: 1300,
	serveHost: '127.0.0.1',
	servePort: 7710,
}

export interface ConfigOverrides {
	/** Explicit config file (--config); otherwise ARCA_CONFIG or ./config.json if present. */
	configFile?: string
	dataDir?: string
}

/**
 * Resolve settings. Precedence (later wins):
 *   built-in defaults < config.json < ARCA_* environment variables < CLI flags
 * (CLI flags are applied by the caller via `overrides` / its own args.)
 */
export function loadConfig(o: ConfigOverrides = {}): Config {
	const { file, data } = readConfigFile(o.configFile)
	const where = (k: string) => `${file}: ${k}`
	const p = data.pacing ?? {}
	const baseDir = file ? path.dirname(file) : process.cwd()

	const dataDir = path.resolve(
		o.dataDir ??
			process.env.ARCA_DATA_DIR ??
			(data.dataDir !== undefined
				? path.resolve(baseDir, str(data.dataDir, where('dataDir')))
				: DEFAULTS.dataDir),
	)
	const fromFile = {
		browserUrl: opt(data.browserUrl, v => str(v, where('browserUrl'))),
		nickname: opt(data.nickname, v => str(v, where('nickname'))),
		searchBoard: opt(data.searchBoard, v => str(v, where('searchBoard'))),
		profile: opt(data.profile, v => str(v, where('profile'))),
		pageDelayMs: opt(p.pageDelay, v => range(v, where('pacing.pageDelay'))),
		listDelayMs: opt(p.listDelay, v => range(v, where('pacing.listDelay'))),
		mediaDelayMs: opt(p.mediaDelay, v =>
			range(v, where('pacing.mediaDelay')),
		),
		breakEvery: opt(p.breakEvery, v =>
			int(v, where('pacing.breakEvery'), 1),
		),
		breakMs: opt(p.breakLength, v => range(v, where('pacing.breakLength'))),
		cooldownMs: opt(p.cooldown, v => range(v, where('pacing.cooldown'))),
		maxFactor: opt(p.maxSlowdown, v =>
			numIn(v, where('pacing.maxSlowdown'), 1),
		),
		decayAfter: opt(p.decayAfter, v =>
			int(v, where('pacing.decayAfter'), 1),
		),
		challengeWaitMs: opt(
			data.challengeWait,
			v => numIn(v, where('challengeWait'), 0) * 1000,
		),
		navTimeoutMs: opt(
			data.navTimeout,
			v => numIn(v, where('navTimeout'), 1) * 1000,
		),
		viewportWidth: opt(data.viewportWidth, v =>
			int(v, where('viewportWidth'), 320),
		),
		allowMissingMedia: opt(data.allowMissingMedia, v =>
			bool(v, where('allowMissingMedia')),
		),
		serveHost: opt(data.serve?.host, v => str(v, where('serve.host'))),
		servePort: opt(data.serve?.port, v => int(v, where('serve.port'), 1)),
	}

	const pick = <K extends keyof typeof fromFile, T>(
		k: K,
		env: T | undefined,
		def: T,
	): T => env ?? (fromFile[k] as T | undefined) ?? def

	return {
		configFile: file,
		browserUrl: pick(
			'browserUrl',
			process.env.ARCA_BROWSER_URL,
			DEFAULTS.browserUrl,
		),
		dataDir,
		dbPath: path.join(dataDir, 'archive.db'),
		archiveDir: path.join(dataDir, 'archive'),
		nickname: pick(
			'nickname',
			process.env.ARCA_NICKNAME,
			null as string | null,
		),
		searchBoard: pick(
			'searchBoard',
			process.env.ARCA_SEARCH_BOARD,
			DEFAULTS.searchBoard,
		),
		profile: pick(
			'profile',
			process.env.ARCA_PROFILE,
			null as string | null,
		),
		pageDelayMs: pick(
			'pageDelayMs',
			envRange('ARCA_PAGE_DELAY'),
			DEFAULTS.pageDelayMs,
		),
		listDelayMs: pick(
			'listDelayMs',
			envRange('ARCA_LIST_DELAY'),
			DEFAULTS.listDelayMs,
		),
		mediaDelayMs: pick(
			'mediaDelayMs',
			envRange('ARCA_MEDIA_DELAY'),
			DEFAULTS.mediaDelayMs,
		),
		breakEvery: pick(
			'breakEvery',
			envNum('ARCA_BREAK_EVERY'),
			DEFAULTS.breakEvery,
		),
		breakMs: pick('breakMs', envRange('ARCA_BREAK'), DEFAULTS.breakMs),
		cooldownMs: pick(
			'cooldownMs',
			envRange('ARCA_COOLDOWN'),
			DEFAULTS.cooldownMs,
		),
		maxFactor: pick(
			'maxFactor',
			envNum('ARCA_MAX_SLOWDOWN'),
			DEFAULTS.maxFactor,
		),
		decayAfter: pick(
			'decayAfter',
			envNum('ARCA_DECAY_AFTER'),
			DEFAULTS.decayAfter,
		),
		pacerStatePath: path.join(dataDir, 'pacer.json'),
		navTimeoutMs: pick(
			'navTimeoutMs',
			envNum('ARCA_NAV_TIMEOUT_MS'),
			DEFAULTS.navTimeoutMs,
		),
		challengeWaitMs: pick(
			'challengeWaitMs',
			envNum('ARCA_CHALLENGE_WAIT_MS'),
			DEFAULTS.challengeWaitMs,
		),
		viewportWidth: pick(
			'viewportWidth',
			envNum('ARCA_VIEWPORT_WIDTH'),
			DEFAULTS.viewportWidth,
		),
		allowMissingMedia: pick('allowMissingMedia', undefined, false),
		serveHost: pick(
			'serveHost',
			process.env.ARCA_SERVE_HOST,
			DEFAULTS.serveHost,
		),
		servePort: pick(
			'servePort',
			envNum('ARCA_SERVE_PORT'),
			DEFAULTS.servePort,
		),
	}
}

/** Human-readable dump of the effective pacing (logged at start of a run). */
export function describePacing(c: Config): string {
	const r = (x: Range) =>
		x[0] === x[1] ? `${x[0] / 1000}s` : `${x[0] / 1000}-${x[1] / 1000}s`
	return (
		`list ${r(c.listDelayMs)}, page ${r(c.pageDelayMs)}, media ${r(c.mediaDelayMs)}, ` +
		`break ${r(c.breakMs)} every ~${c.breakEvery}, cooldown ${r(c.cooldownMs)}, ` +
		`max slowdown ×${c.maxFactor}`
	)
}

// --- config file -----------------------------------------------------------

function readConfigFile(explicit?: string): {
	file: string | null
	data: FileConfig
} {
	const chosen = explicit ?? process.env.ARCA_CONFIG
	const file = path.resolve(chosen ?? 'config.json')
	if (!fs.existsSync(file)) {
		if (chosen) throw new Error(`config file not found: ${file}`)
		return { file: null, data: {} }
	}
	let data: unknown
	try {
		data = JSON.parse(fs.readFileSync(file, 'utf8'))
	} catch (e) {
		throw new Error(`${file}: invalid JSON — ${(e as Error).message}`)
	}
	if (!data || typeof data !== 'object' || Array.isArray(data))
		throw new Error(`${file}: top level must be an object`)
	checkKeys(file, data as Record<string, unknown>)
	return { file, data: data as FileConfig }
}

/** Reject unknown keys (a typo would otherwise silently fall back to a default). */
function checkKeys(file: string, data: Record<string, unknown>) {
	const ignored = (k: string) => k.startsWith('_') || k === '$schema'
	for (const [k, v] of Object.entries(data)) {
		if (ignored(k)) continue
		if (!(k in FILE_KEYS))
			throw new Error(
				`${file}: unknown key "${k}"${suggest(k, Object.keys(FILE_KEYS))}`,
			)
		const sub = FILE_KEYS[k]
		if (sub && v !== undefined) {
			if (!v || typeof v !== 'object' || Array.isArray(v))
				throw new Error(`${file}: "${k}" must be an object`)
			for (const sk of Object.keys(v)) {
				if (ignored(sk)) continue
				if (!sub.includes(sk))
					throw new Error(
						`${file}: unknown key "${k}.${sk}"${suggest(sk, sub)}`,
					)
			}
		}
	}
}

function suggest(k: string, options: readonly string[]): string {
	const lk = k.toLowerCase()
	let best: string | null = null
	let bestD = Infinity
	for (const o of options) {
		const d = levenshtein(lk, o.toLowerCase())
		if (d < bestD) {
			bestD = d
			best = o
		}
	}
	return best && bestD <= 3
		? ` (did you mean "${best}"?)`
		: ` (known: ${options.join(', ')})`
}

function levenshtein(a: string, b: string): number {
	const dp = Array.from({ length: b.length + 1 }, (_, i) => i)
	for (let i = 1; i <= a.length; i++) {
		let prev = dp[0]!
		dp[0] = i
		for (let j = 1; j <= b.length; j++) {
			const tmp = dp[j]!
			dp[j] = Math.min(
				dp[j]! + 1,
				dp[j - 1]! + 1,
				prev + (a[i - 1] === b[j - 1] ? 0 : 1),
			)
			prev = tmp
		}
	}
	return dp[b.length]!
}

// --- value parsing -----------------------------------------------------------

const opt = <T, R>(v: T | undefined, f: (v: T) => R): R | undefined =>
	v === undefined ? undefined : f(v)

function str(v: unknown, where: string): string {
	if (typeof v !== 'string' || v === '')
		throw new Error(`${where} must be a non-empty string`)
	return v
}

function bool(v: unknown, where: string): boolean {
	if (typeof v !== 'boolean')
		throw new Error(`${where} must be true or false`)
	return v
}

function numIn(v: unknown, where: string, min: number): number {
	if (typeof v !== 'number' || !Number.isFinite(v) || v < min)
		throw new Error(`${where} must be a number ≥ ${min}`)
	return v
}

function int(v: unknown, where: string, min: number): number {
	const n = numIn(v, where, min)
	if (!Number.isInteger(n)) throw new Error(`${where} must be an integer`)
	return n
}

/** Seconds → [minMs, maxMs]. Accepts 30, "20-45", "30" or [20, 45]. */
function range(v: unknown, where: string): Range {
	let a: number, b: number
	if (typeof v === 'number') a = b = v
	else if (
		Array.isArray(v) &&
		v.length === 2 &&
		v.every(x => typeof x === 'number')
	)
		[a, b] = v as [number, number]
	else if (typeof v === 'string') {
		const m = v.trim().match(/^(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?$/)
		if (!m)
			throw new Error(
				`${where} must look like "20-45" (seconds), got "${v}"`,
			)
		a = Number(m[1])
		b = m[2] === undefined ? a : Number(m[2])
	} else throw new Error(`${where} must be seconds: 30, "20-45" or [20, 45]`)
	if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0)
		throw new Error(`${where} must be ≥ 0`)
	return [Math.min(a, b) * 1000, Math.max(a, b) * 1000]
}

function envRange(name: string): Range | undefined {
	const v = process.env[name]
	return v === undefined || v === '' ? undefined : range(v, `env ${name}`)
}

function envNum(name: string): number | undefined {
	const v = process.env[name]
	if (v === undefined || v === '') return undefined
	const n = Number(v)
	if (!Number.isFinite(n))
		throw new Error(`env ${name} must be a number, got ${v}`)
	return n
}
