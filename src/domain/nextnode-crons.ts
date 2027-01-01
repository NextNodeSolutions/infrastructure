import type { WorkerDeclaration } from './declaration.ts'
import type { Fields } from './decode.ts'
import type { Decoding } from './nextnode-environments.ts'

const MAX_CRONS = 5
const CRON_ITEM = String.raw`(?:\*|\d+(?:-\d+)?)(?:/[1-9]\d*)?`
const CRON_FIELD = `${CRON_ITEM}(?:,${CRON_ITEM})*`
const CRON_EXPRESSION = new RegExp(
	`^${CRON_FIELD}(?: ${CRON_FIELD}){4}$(?![\\s\\S])`,
)
const CRON_FIELDS = [
	{ name: 'minute', min: 0, max: 59 },
	{ name: 'hour', min: 0, max: 23 },
	{ name: 'day of month', min: 1, max: 31 },
	{ name: 'month', min: 1, max: 12 },
	{ name: 'day of week', min: 1, max: 7 },
]

function validateCron(
	cron: string,
	index: number,
	refuse: Decoding['refuse'],
): void {
	const key = `triggers.crons[${index}]`
	if (!CRON_EXPRESSION.test(cron))
		throw refuse(
			`${key} must be a single-line cron expression with five numeric or wildcard fields`,
		)
	const fields = cron.split(' ')
	for (const [position, { name, min, max }] of CRON_FIELDS.entries()) {
		const invalid = fields[position]?.split(',').some(segment => {
			const [range] = segment.split('/')
			return range?.split('-').some(endpoint => {
				if (endpoint === '*') return false
				const fieldNumber = Number(endpoint)
				return fieldNumber < min || fieldNumber > max
			})
		})
		if (invalid)
			throw refuse(
				`${key} has an invalid ${name} field (allowed values ${min} to ${max})`,
			)
	}
}

export function decodeCrons(
	fields: Fields,
	main: string | undefined,
	{ decode, refuse }: Decoding,
): WorkerDeclaration['crons'] {
	const triggers = decode.optionalRecord(fields, 'triggers')
	if (!triggers) return undefined
	decode.onlyKeys(triggers, ['crons'], 'triggers')
	if (!main) throw refuse('[triggers] requires main')
	if (!('crons' in triggers)) return undefined
	const crons = decode.strings(triggers, 'crons', 'triggers.crons')
	if (crons.length > MAX_CRONS)
		throw refuse(`triggers.crons accepts at most ${MAX_CRONS} schedules`)
	const normalized = crons.map(cron => cron.replaceAll(/[ \t]+/g, ' '))
	normalized.forEach((cron, index) => validateCron(cron, index, refuse))
	if (new Set(normalized).size !== normalized.length)
		throw refuse('triggers.crons must not contain duplicate schedules')
	return normalized
}
