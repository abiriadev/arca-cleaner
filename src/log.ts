const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19)

export const log = {
	info: (...a: unknown[]) => console.log(ts(), '[info]', ...a),
	warn: (...a: unknown[]) => console.warn(ts(), '[warn]', ...a),
	error: (...a: unknown[]) => console.error(ts(), '[error]', ...a),
	/** Loud, multi-line banner for events that need a human (challenge, logout). */
	attention: (msg: string) => {
		const line = '!'.repeat(72)
		console.warn(`\n${line}\n${ts()}  ${msg}\n${line}\n`)
		// BEL — terminal bell, useful when the script runs for hours in a background tab
		process.stdout.write('\x07')
	},
}

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export function jitter(min: number, max: number): number {
	return Math.floor(min + Math.random() * Math.max(0, max - min))
}
