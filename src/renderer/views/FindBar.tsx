// Find in an open view (a design doc, a session's chat or transcript): Ctrl+F opens a bar over it that highlights every
// match in the view's text (the CSS Custom Highlight API: the page's DOM is left alone), Enter / Shift+Enter step
// through them, Escape closes. Several views may be mounted at once; Ctrl+F goes to the newest one on screen.
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** The text ranges in `root` matching `query` (case-insensitive), across inline formatting (`foo **bar**`). */
export function findRanges(root: Node, query: string): Range[] {
	const q = query.toLowerCase();
	if (!q) return [];
	const nodes: Text[] = [];
	const starts: number[] = [];
	let text = "";
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
		acceptNode: (n) => (n.parentElement?.closest("[data-find-skip], script, style") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
	});
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		nodes.push(n as Text);
		starts.push(text.length);
		text += (n as Text).data;
	}
	const lower = text.toLowerCase();
	// The text node holding character `at` (binary search over the nodes' starts).
	const nodeAt = (at: number, end: boolean) => {
		let lo = 0;
		let hi = nodes.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid] < at || (!end && starts[mid] === at)) lo = mid;
			else hi = mid - 1;
		}
		return lo;
	};
	const ranges: Range[] = [];
	for (let i = lower.indexOf(q); i >= 0 && ranges.length < 5000; i = lower.indexOf(q, i + q.length)) {
		const a = nodeAt(i, false);
		const b = nodeAt(i + q.length, true);
		const r = document.createRange();
		r.setStart(nodes[a], i - starts[a]);
		r.setEnd(nodes[b], i + q.length - starts[b]);
		ranges.push(r);
	}
	return ranges;
}

const visible = (el: HTMLElement | null) => !!el && el.isConnected && el.getClientRects().length > 0;

/** The views that can be searched, newest last: Ctrl+F goes to the newest one that's on screen. */
const targets: { root: RefObject<HTMLElement | null>; open(): void }[] = [];
let listening = false;
function onKey(e: KeyboardEvent) {
	if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
	const t = [...targets].reverse().find((x) => visible(x.root.current));
	if (!t) return;
	e.preventDefault();
	t.open();
}

const supported = () => typeof CSS !== "undefined" && "highlights" in CSS;

/**
 * A find bar for the element `root` points at. Render it as the first thing inside the view's scrolling box: it sits
 * at the top right of what's showing and takes no room in the flow.
 */
export function FindBar({
	root,
	testId = "find",
	request,
}: {
	root: RefObject<HTMLElement | null>;
	testId?: string;
	/** Opens the bar on `query` at its `index`th match (0-based), once per `at` (a search result clicked). */
	request?: { query: string; index: number; at: number };
}) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [count, setCount] = useState(0);
	const [current, setCurrent] = useState(0);
	const input = useRef<HTMLInputElement>(null);
	const ranges = useRef<Range[]>([]);
	// The newest index asked for, so a re-search after the view changes (a streaming reply) keeps the place.
	const at = useRef(0);
	// A requested match not shown yet (the text may still be loading): the next search that finds it scrolls there.
	const pending = useRef<number | null>(null);
	const asked = useRef<number | null>(null);
	useEffect(() => {
		if (!request || request.at === asked.current) return;
		asked.current = request.at;
		pending.current = request.index;
		setOpen(true);
		setQuery(request.query);
	}, [request]);

	useEffect(() => {
		const me = {
			root,
			open: () => {
				setOpen(true);
				requestAnimationFrame(() => {
					input.current?.focus();
					input.current?.select();
				});
			},
		};
		targets.push(me);
		if (!listening) {
			window.addEventListener("keydown", onKey);
			listening = true;
		}
		return () => {
			targets.splice(targets.indexOf(me), 1);
		};
	}, [root]);

	const paint = useCallback((scroll: boolean) => {
		if (!supported()) return;
		const all = ranges.current;
		const i = Math.min(at.current, Math.max(0, all.length - 1));
		CSS.highlights.set("find", new Highlight(...all.filter((_, k) => k !== i)));
		if (all[i]) CSS.highlights.set("find-current", new Highlight(all[i]));
		else CSS.highlights.delete("find-current");
		setCurrent(all.length ? i : 0);
		setCount(all.length);
		if (scroll && all[i]) {
			const el = all[i].startContainer.parentElement;
			el?.scrollIntoView({ block: "center" });
		}
	}, []);

	const search = useCallback(
		(scroll: boolean) => {
			ranges.current = root.current && open ? findRanges(root.current, query) : [];
			if (pending.current !== null && ranges.current.length) {
				at.current = Math.min(pending.current, ranges.current.length - 1);
				pending.current = null;
				scroll = true;
			}
			paint(scroll);
		},
		[root, open, query, paint],
	);

	// A new query starts at the first match; the view changing underneath keeps the place.
	useLayoutEffect(() => {
		at.current = 0;
		search(true);
	}, [query, open]);
	useEffect(() => {
		const el = root.current;
		if (!open || !el) return;
		let timer = 0;
		const observer = new MutationObserver(() => {
			clearTimeout(timer);
			timer = window.setTimeout(() => search(false), 150);
		});
		observer.observe(el, { childList: true, subtree: true, characterData: true });
		return () => {
			observer.disconnect();
			clearTimeout(timer);
		};
	}, [open, root, search]);
	// Closing, or leaving the view, takes the highlights away.
	useEffect(() => {
		if (open) return;
		ranges.current = [];
		if (supported()) {
			CSS.highlights.delete("find");
			CSS.highlights.delete("find-current");
		}
	}, [open]);
	useEffect(
		() => () => {
			if (supported()) {
				CSS.highlights.delete("find");
				CSS.highlights.delete("find-current");
			}
		},
		[],
	);

	const step = (by: number) => {
		const n = ranges.current.length;
		if (!n) return;
		at.current = (current + by + n) % n;
		paint(true);
	};

	if (!open) return null;
	return (
		<div className="find-anchor" data-find-skip>
			<div className="find-bar row" data-testid={testId}>
				<input
					ref={input}
					value={query}
					placeholder="Find"
					onChange={(e) => setQuery(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							step(e.shiftKey ? -1 : 1);
						} else if (e.key === "Escape") {
							e.preventDefault();
							setOpen(false);
						}
					}}
					data-testid={`${testId}-input`}
				/>
				<span className={`find-count small ${query && !count ? "none" : "muted"}`} data-testid={`${testId}-count`}>
					{query ? (count ? `${current + 1} of ${count}` : "No matches") : ""}
				</span>
				<button className="ghost small" title="Previous (Shift+Enter)" disabled={!count} onClick={() => step(-1)}>
					↑
				</button>
				<button className="ghost small" title="Next (Enter)" disabled={!count} onClick={() => step(1)}>
					↓
				</button>
				<button className="ghost small" title="Close (Escape)" onClick={() => setOpen(false)} data-testid={`${testId}-close`}>
					✕
				</button>
			</div>
		</div>
	);
}
