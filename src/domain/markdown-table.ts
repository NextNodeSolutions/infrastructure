export type Row = readonly string[]

function rowOf(cells: Row): string {
	return `| ${cells.join(' | ')} |`
}

export function markdownTable(headers: Row, rows: readonly Row[]): Row {
	return [rowOf(headers), rowOf(headers.map(() => '---')), ...rows.map(rowOf)]
}

// Diagnostics are plain text inside GFM table cells.
export function markdownCellText(diagnostic: string): string {
	return diagnostic
		.replaceAll(/[\r\n]+/g, ' ')
		.replaceAll(/[\\|`*_{}<>[\]~&!]/g, '\\$&')
}
