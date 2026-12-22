// When things happened in a session, and how long they took, from the times Pi keeps on each message: a person's
// message has when it was sent; an assistant message (one step: its thinking, words and tool calls) when the request
// started and, as `durationMs`, how long the response took; a tool's result when it was created and, as `durationMs`,
// how long the tool ran. Older messages may lack `durationMs`; everything here copes with that.

export interface TimedMessage {
	role: string;
	timestamp?: number;
	durationMs?: number;
	toolCallId?: string;
	toolName?: string;
	content?: unknown;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** When a message started and ended (ms since the epoch), as far as its record says. */
export function spanOf(m: TimedMessage): { start?: number; end?: number } {
	const at = num(m.timestamp);
	const took = num(m.durationMs);
	if (at === undefined) return {};
	if (m.role === "assistant") return { start: at, end: took === undefined ? undefined : at + took };
	if (m.role === "toolResult") return { start: took === undefined ? undefined : at - took, end: at };
	return { start: at, end: at };
}

const pad = (n: number) => String(n).padStart(2, "0");
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A time of day, `14:05:32`; with the date in front when it isn't today (`21 Dec 14:05:32`). Local time. */
export function clockTime(ms: number, now = Date.now()): string {
	const d = new Date(ms);
	const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
	return sameDay(d, new Date(now)) ? time : `${d.getDate()} ${MONTHS[d.getMonth()]} ${time}`;
}

/** A full date and time for a tooltip: `Mon 21 Dec 2026, 14:05:32`. Local time. */
export function fullTime(ms: number): string {
	const d = new Date(ms);
	return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** A length of time: `0.4 s`, `4.8 s`, `48 s`, `3 min 5 s`, `1 h 2 min`. */
export function duration(ms: number): string {
	const t = Math.max(0, ms);
	if (t < 10_000) return `${(Math.round(t / 100) / 10).toFixed(1)} s`;
	const s = Math.round(t / 1000);
	if (s < 60) return `${s} s`;
	if (s < 3600) {
		const m = Math.floor(s / 60);
		const rest = s % 60;
		return rest ? `${m} min ${rest} s` : `${m} min`;
	}
	const h = Math.floor(s / 3600);
	const m = Math.round((s % 3600) / 60);
	return m ? `${h} h ${m} min` : `${h} h`;
}

/** One tool call's time, for the slowest-calls list. */
export interface ToolTime {
	name: string;
	summary: string;
	ms: number;
}

/** A stretch of the agent's work: from its first step's request to the last thing in it finishing. */
export interface WorkTiming {
	start?: number;
	end?: number;
	/** Time the model spent responding (thinking, writing, choosing tools), summed over the steps that say. */
	modelMs: number;
	/** Time tools ran, summed over the calls that say (calls run side by side can add up to more than the stretch). */
	toolMs: number;
	steps: number;
	calls: number;
	/** The calls that took longest, slowest first. */
	slowest: ToolTime[];
}

interface Call {
	id: string;
	name: string;
	summary: string;
}

/**
 * The timing of a stretch of work: its assistant messages, with the results of the calls they made. A person's
 * answer to `ask_user` is waiting, not working, so that tool's time isn't counted as the tools'.
 */
export function workTiming(steps: { message: TimedMessage; calls: Call[] }[], results: Map<string, TimedMessage>, slowestCount = 3): WorkTiming {
	const t: WorkTiming = { modelMs: 0, toolMs: 0, steps: steps.length, calls: 0, slowest: [] };
	const at = (v: number | undefined) => {
		if (v === undefined) return;
		if (t.start === undefined || v < t.start) t.start = v;
		if (t.end === undefined || v > t.end) t.end = v;
	};
	const tools: ToolTime[] = [];
	for (const { message, calls } of steps) {
		const span = spanOf(message);
		at(span.start);
		at(span.end);
		t.modelMs += num(message.durationMs) ?? 0;
		for (const c of calls) {
			t.calls++;
			const r = results.get(c.id);
			if (!r) continue;
			at(spanOf(r).end);
			const ms = num(r.durationMs);
			if (ms === undefined || c.name === "ask_user") continue;
			t.toolMs += ms;
			tools.push({ name: c.name, summary: c.summary, ms });
		}
	}
	t.slowest = tools.sort((a, b) => b.ms - a.ms).slice(0, slowestCount);
	return t;
}

/** The tooltip of a stretch of work: when, and where the time went. */
export function workTooltip(t: WorkTiming): string {
	const lines: string[] = [];
	if (t.start !== undefined) lines.push(t.end !== undefined && t.end > t.start ? `${fullTime(t.start)} to ${clockTime(t.end, t.start)}` : fullTime(t.start));
	if (t.modelMs > 0) lines.push(`Model: ${duration(t.modelMs)} thinking and writing over ${t.steps} step${t.steps === 1 ? "" : "s"}`);
	if (t.toolMs > 0) lines.push(`Tools: ${duration(t.toolMs)} over ${t.calls} call${t.calls === 1 ? "" : "s"}`);
	if (t.slowest.length) {
		lines.push("Slowest calls:");
		for (const s of t.slowest) lines.push(`  ${duration(s.ms)}  ${s.summary.length > 80 ? `${s.summary.slice(0, 79)}…` : s.summary}`);
	}
	return lines.join("\n");
}
