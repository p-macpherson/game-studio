// Places in a markdown doc: its headings' anchors (what `#section` links name) and which shown match of a search a
// line of the file holds (a search result clicked in the Design Docs list).

/** A heading's anchor as GitHub makes it: "Starting bundle (Arena)" is `starting-bundle-arena`. */
export function headingAnchor(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s/g, "-");
}

/**
 * Which match of `query` (0-based, case-insensitive) the doc shows for the first one on file line `line`: the body's
 * matches before that line, not counting link targets and comments, which aren't shown.
 */
export function occurrenceBefore(text: string, body: string, query: string, line: number): number {
	const q = query.toLowerCase();
	if (!q) return 0;
	const first = text.slice(0, text.length - body.length).split("\n").length - 1;
	const shown = text
		.split("\n")
		.slice(first, Math.max(first, line - 1))
		.join("\n")
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/\]\([^)]*\)/g, "]")
		.toLowerCase();
	let n = 0;
	for (let i = shown.indexOf(q); i >= 0; i = shown.indexOf(q, i + q.length)) n++;
	return n;
}
