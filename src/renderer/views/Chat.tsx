// A session's conversation, two ways. `Chat`: what the person and the agent said to each other, with the agent's
// work in between folded to a line (and, while it works, a panel of what it's doing now). `FullTranscript`: all of
// it: thinking, every tool call and its output. Both say when things happened and how long they took (timing.ts).
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type ChatMessage, type ContentBlock, type Transcript, useStudio } from "../store";
import { splitAttachments } from "../../shared/attachments";
import { RESUME_NOTE } from "../../shared/types";
import { CHECKS_FAILED_NOTE } from "../../shared/review";
import { RETRY_NOTE, describeModelError, retryLine } from "../../shared/model-errors";
import type { SessionAssets } from "../../shared/session-assets";
import { chatImagePath } from "../../shared/chat-images";
import { type WorkTiming, clockTime, duration, fullTime, spanOf, workTiming, workTooltip } from "../../shared/timing";
import { studioFile } from "../api";
import { FindBar } from "./FindBar";
import { type Chip, Markdown } from "./Markdown";
import { AssetStrip, openCard, useChipPreview, useChips } from "./SessionAssets";

function text(content: ChatMessage["content"]): string {
	if (typeof content === "string") return content;
	return content.map((c) => (c.type === "text" ? c.text : "")).join("");
}
const blocksOf = (m: ChatMessage): ContentBlock[] => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content);
type ToolBlock = Extract<ContentBlock, { type: "toolCall" }>;
const toolCalls = (m: ChatMessage) => blocksOf(m).filter((b): b is ToolBlock => b.type === "toolCall");

function toolSummary(name: string, args: Record<string, unknown>): string {
	const main = args.command ?? args.path ?? args.title ?? args.question ?? args.summary ?? "";
	return `${name} ${typeof main === "string" ? main : JSON.stringify(main)}`;
}

/** The current time, ticking every second while `active` (for times that count up while the agent works). */
function useNow(active: boolean): number {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [active]);
	return now;
}

/** A small line saying when something happened (and how long it took), the full date in its tooltip. */
function Stamp({ at, children, title, mine }: { at?: number; children?: React.ReactNode; title?: string; mine?: boolean }) {
	if (at === undefined) return null;
	return (
		<div className={`msg-time ${mine ? "mine" : ""}`} title={title ?? fullTime(at)} data-testid="msg-time">
			{clockTime(at)}
			{children}
		</div>
	);
}

/** Tooltips for times: undefined (no tooltip) when the record doesn't say. */
const startedTip = (at?: number) => (at === undefined ? undefined : `Started ${fullTime(at)}`);
const atTip = (at?: number) => (at === undefined ? undefined : fullTime(at));
function ranTip({ start, end }: { start?: number; end?: number }): string | undefined {
	if (start === undefined || end === undefined) return undefined;
	return `Ran ${fullTime(start)} to ${clockTime(end, start)}`;
}
function stepTip({ start, end }: { start?: number; end?: number }): string | undefined {
	if (start === undefined || end === undefined) return startedTip(start);
	return `Started ${fullTime(start)}, finished ${clockTime(end, start)}: the model took ${duration(end - start)} on this step (thinking, writing and choosing its tool calls)`;
}
function replyTip(m: ChatMessage, end: number | undefined, at: number, after: number | undefined): string {
	const lines = [`${end === undefined ? "Started" : "Finished"} ${fullTime(at)}`];
	if (after !== undefined) lines.push(`${duration(after)} after your message`);
	if (m.durationMs !== undefined) lines.push(`The model took ${duration(m.durationMs)} writing it`);
	return lines.join("\n");
}

function ToolCall({ block, result, running }: { block: ToolBlock; result?: ChatMessage; running: boolean }) {
	const output = result ? text(result.content) : "";
	const span = result ? spanOf(result) : {};
	const took = result?.durationMs;
	return (
		<details className={`tool ${result?.isError ? "failed" : ""}`}>
			<summary>
				<span>{running ? "⏳" : result?.isError ? "✗" : "▸"}</span>
				<code>{toolSummary(block.name, block.arguments ?? {})}</code>
				{took !== undefined && (
					<span className="tool-time" title={ranTip(span)} data-testid="tool-time">
						{duration(took)}
					</span>
				)}
			</summary>
			<pre>{JSON.stringify(block.arguments, null, 2)}</pre>
			{result && <pre>{output || "(no output)"}</pre>}
		</details>
	);
}

/** The person's message: their words, and the images they pasted with it (a click enlarges one). */
const UserMessage = memo(function UserMessage({ m, brief }: { m: ChatMessage; brief?: boolean }) {
	const { text: words, paths } = splitAttachments(text(m.content));
	const images = blocksOf(m).flatMap((b) => (b.type === "image" && typeof b.data === "string" ? [`data:${String(b.mimeType ?? "image/png")};base64,${b.data}`] : []));
	const viewer = images.map((src, i) => ({ src, label: paths[i] ?? `Image ${i + 1}` }));
	// The studio's own words on Resume, not the person's: a short note (the full transcript has the whole text).
	if (brief && words.startsWith(RESUME_NOTE)) {
		return (
			<div className="msg-note" title={words} data-testid="resumed-note">
				▶ Resumed after an interruption{words.length > RESUME_NOTE.length ? ", with its sub-agents' reports" : ""}
			</div>
		);
	}
	if (brief && words.startsWith(RETRY_NOTE)) {
		return (
			<div className="msg-note" title={words} data-testid="retried-note">
				↻ Tried again after an error
			</div>
		);
	}
	if (brief && words.startsWith(CHECKS_FAILED_NOTE)) {
		const what = words.slice(CHECKS_FAILED_NOTE.length).trim().split("\n")[0];
		return (
			<div className="msg-note" title={words} data-testid="checks-note">
				↩ Sent back by the studio before reaching you: {what}
			</div>
		);
	}
	return (
		<>
		<Stamp at={m.timestamp} mine />
		<div className="msg user" data-testid="user-message">
			{images.length > 0 && (
				<div className="msg-images">
					{images.map((src, i) => (
						<img key={i} src={src} alt="" title={paths[i] ? `Saved for the agent at ${paths[i]}` : undefined} onClick={() => useStudio.getState().showImages(viewer, i)} data-testid="message-image" />
					))}
				</div>
			)}
			{words}
			{!images.length && paths.length > 0 && <div className="msg-attached">📎 {paths.length} image{paths.length === 1 ? "" : "s"} attached (not shown to this model): {paths.join(", ")}</div>}
		</div>
		</>
	);
});

/** What the agent's words link to, for a click: an asset it named (its card says where), else a path in the project. */
interface Links {
	chips?: Record<string, Chip>;
	open(path: string): void;
	/** Where a picture the agent embeds (`![caption](path)`) loads from: its file in the session's checkout. */
	image?(src: string): string;
}
/** The checkout a session's pictures load from: its worktree (`id`), or main once that's gone (merged or discarded). */
export interface ChatCheckout {
	id: string;
	root: string;
}
/** Where a picture in an agent's markdown loads from. A path outside the checkout is left as written (it won't load): studio-file serves only the checkout. */
export function chatImageSrc({ id, root }: ChatCheckout): (src: string) => string {
	return (src) => {
		const p = chatImagePath(src, root);
		return p ? studioFile(id, p) : src;
	};
}
const plainLinks: Links = { open: (path) => useStudio.getState().showAsset({ path }) };
function useLinks(assets: SessionAssets | undefined, checkout: ChatCheckout | undefined): Links {
	const chips = useChips(assets);
	const id = checkout?.id;
	const root = checkout?.root;
	return useMemo(() => {
		const image = id && root ? chatImageSrc({ id, root }) : undefined;
		if (!assets || !chips) return image ? { ...plainLinks, image } : plainLinks;
		return { chips, image, open: (path) => (assets.mentions[path] ? openCard(assets.mentions[path]) : plainLinks.open(path)) };
	}, [assets, chips, id, root]);
}

// Memoised: while a reply streams, only the streaming message changes; the finished ones above it are left alone.
// One step: the model's response (its thinking, words and tool calls), stamped with when its request started and
// how long the response took. Pi times the response as a whole, not each block in it.
const Assistant = memo(function Assistant({ m, results, running, links }: { m: ChatMessage; results: Map<string, ChatMessage>; running: Record<string, string>; links: Links }) {
	const span = spanOf(m);
	const tip = stepTip(span);
	return (
		<div className="msg assistant">
			<Stamp at={span.start} title={tip}>{m.durationMs !== undefined && ` · ${duration(m.durationMs)}`}</Stamp>
			{blocksOf(m).map((b, i) => {
				if (b.type === "text") return b.text ? <Markdown key={i} text={b.text} onLink={links.open} chips={links.chips} imageSrc={links.image} /> : null;
				if (b.type === "thinking") return b.thinking ? <div key={i} className="thinking" title={tip}>{b.thinking}</div> : null;
				if (b.type === "toolCall") return <ToolCall key={i} block={b} result={results.get(b.id)} running={b.id in running} />;
				return null;
			})}
			<Ending m={m} />
		</div>
	);
});

/** An error from the model's provider, in words: what happened and what to do (the raw text is the tooltip). */
export function ModelErrorText({ raw }: { raw: string }) {
	const e = describeModelError(raw);
	return (
		<span title={raw} data-testid="model-error">
			<b>{e.title}.</b> {e.detail}
		</span>
	);
}

/** Counts down to the session's next try of a failed request. */
function Retrying({ retrying }: { retrying: NonNullable<Transcript["retrying"]> }) {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), 500);
		return () => clearInterval(t);
	}, []);
	return (
		<div className="working-said" title={retrying.error} data-testid="retrying">
			{describeModelError(retrying.error).title}. {retryLine(retrying, now)}
		</div>
	);
}

function Ending({ m }: { m: ChatMessage }) {
	if (m.stopReason === "error") {
		return (
			<div className="msg error">
				<ModelErrorText raw={m.errorMessage ?? "The model returned an error"} />
			</div>
		);
	}
	if (m.stopReason === "aborted") return <div className="muted">(stopped)</div>;
	return null;
}

/** The agent's reply to the person: its words only, stamped with when it came and how long after their message. */
const Reply = memo(function Reply({ m, links, since }: { m: ChatMessage; links: Links; since?: number }) {
	const said = text(m.content);
	if (!said.trim() && m.stopReason !== "error" && m.stopReason !== "aborted") return null;
	const { start, end } = spanOf(m);
	const at = end ?? start;
	const after = at !== undefined && since !== undefined && at >= since ? at - since : undefined;
	const tip = at === undefined ? undefined : replyTip(m, end, at, after);
	return (
		<div className="msg assistant">
			<Stamp at={at} title={tip}>{after !== undefined && ` · ${duration(after)} after your message`}</Stamp>
			{said.trim() && <Markdown text={said} onLink={links.open} chips={links.chips} imageSrc={links.image} />}
			<Ending m={m} />
		</div>
	);
});

/**
 * A scrolling pane that follows its newest content only while the person is at the bottom: once they scroll up to
 * read, it stays put and offers "Jump to latest". `version` changes whenever the content does; `own` when the
 * person sends something (which always returns to the bottom).
 */
function Following({ version, own, testId, children }: { version: unknown; own: number; testId: string; children: React.ReactNode }) {
	const pane = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const following = useRef(true);
	const [away, setAway] = useState(false);
	const toEnd = () => {
		const el = pane.current;
		if (el) el.scrollTop = el.scrollHeight;
	};
	useLayoutEffect(() => {
		if (following.current) toEnd();
	}, [version]);
	useLayoutEffect(() => {
		following.current = true;
		setAway(false);
		toEnd();
	}, [own]);
	const onScroll = () => {
		const el = pane.current;
		if (!el) return;
		const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
		following.current = atEnd;
		setAway(!atEnd);
	};
	return (
		<div className="chat-pane">
			<div className="chat-scroll" ref={pane} onScroll={onScroll} data-testid={`${testId}-scroll`}>
				<FindBar root={content} />
				<div className="chat" ref={content} data-testid={testId}>
					{children}
				</div>
			</div>
			{away && (
				<button
					className="jump-latest"
					onClick={() => {
						following.current = true;
						setAway(false);
						toEnd();
					}}
					data-testid="jump-latest"
				>
					↓ Jump to latest
				</button>
			)}
		</div>
	);
}

const userCount = (messages: ChatMessage[]) => messages.reduce((n, m) => n + (m.role === "user" ? 1 : 0), 0);

/** A question the agent asked the person (ask_user), with what they answered once they have. */
interface Asked {
	kind: "question";
	question: string;
	images: string[];
	/** The answer given; null while it waits, or when the agent was stopped before one came. */
	answer: string | null;
	waiting: boolean;
	askedAt?: number;
	answeredAt?: number;
}

type Item =
	| Asked
	| { kind: "retried"; count: number; error: string }
	| { kind: "user"; m: ChatMessage }
	| { kind: "reply"; m: ChatMessage; since?: number }
	| { kind: "work"; steps: number; failed: ChatMessage[]; timing: WorkTiming }
	| { kind: "compacted" };

type Step = { message: ChatMessage; calls: { id: string; name: string; summary: string }[] };

/** The conversation as turns: what was said, with each stretch of the agent's work (messages that call tools) as one item. */
function conversation(messages: ChatMessage[], retryingNow = false): { items: Item[]; open: { steps: number; said: string; start?: number } | null } {
	const items: Item[] = [];
	// A request that failed and was tried again (another attempt follows it in the same turn, or is being waited for
	// now) isn't an error to read: the tries fold into one quiet line.
	const retried = new Set<ChatMessage>();
	let failed: ChatMessage[] = [];
	for (const m of messages) {
		if (m.role === "user") failed = [];
		else if (m.role === "assistant") {
			for (const f of failed) retried.add(f);
			failed = m.stopReason === "error" ? [m] : [];
		}
	}
	if (retryingNow) for (const f of failed) retried.add(f);
	// What each tool call came back with (a question's answer is its ask_user call's result).
	const results = new Map<string, ChatMessage>();
	for (const m of messages) if (m.role === "toolResult" && m.toolCallId) results.set(m.toolCallId, m);
	let work: { steps: number; failed: ChatMessage[]; said: string; parts: Step[] } | null = null;
	const flush = () => {
		if (work) items.push({ kind: "work", steps: work.steps, failed: work.failed, timing: workTiming(work.parts, results) });
		work = null;
	};
	// When the person's latest message was sent: a reply says how long after it came.
	let since: number | undefined;
	for (const m of messages) {
		if (m.role === "user") {
			flush();
			since = m.timestamp;
			items.push({ kind: "user", m });
		} else if (m.role === "assistant" && retried.has(m)) {
			const last = items.at(-1);
			if (last?.kind === "retried" && !work) last.count++;
			else {
				flush();
				items.push({ kind: "retried", count: 1, error: m.errorMessage ?? "" });
			}
		} else if (m.role === "assistant") {
			const calls = toolCalls(m).length;
			if (!calls) {
				flush();
				items.push({ kind: "reply", m, since });
				continue;
			}
			// A question is part of the conversation, not of the work: it is shown, with its answer.
			const asked = toolCalls(m).filter((c) => c.name === "ask_user" && typeof c.arguments?.question === "string");
			const other = calls - asked.length;
			if (other || !asked.length) {
				work ??= { steps: 0, failed: [], said: "", parts: [] };
				work.steps += other;
				const doing = toolCalls(m).filter((c) => !asked.includes(c));
				work.parts.push({ message: m, calls: doing.map((c) => ({ id: c.id, name: c.name, summary: toolSummary(c.name, c.arguments ?? {}) })) });
			}
			for (const c of asked) {
				flush();
				const result = results.get(c.id);
				const answer = result && !result.isError ? /^User answered: ([\s\S]*)$/.exec(text(result.content))?.[1] : undefined;
				const images = Array.isArray(c.arguments.images) ? c.arguments.images.filter((p): p is string => typeof p === "string") : [];
				const span = spanOf(m);
				items.push({ kind: "question", question: c.arguments.question as string, images, answer: answer ?? null, waiting: !result, askedAt: span.end ?? span.start, answeredAt: result?.timestamp });
			}
			if (!work) continue;
			if (text(m.content).trim()) work.said = text(m.content).trim();
			if (m.stopReason === "error" || m.stopReason === "aborted") work.failed.push(m);
		} else if (m.role === "compactionSummary") {
			flush();
			items.push({ kind: "compacted" });
		}
	}
	// Work at the very end is still open: the agent may be going on with it (shown as "working now" while it runs).
	const last = work as { steps: number; said: string; failed: ChatMessage[]; parts: Step[] } | null;
	if (last?.failed.length) {
		flush();
		return { items, open: null };
	}
	return { items, open: last && { steps: last.steps, said: last.said, start: workTiming(last.parts, results).start } };
}

/** A stretch of the agent's work folded to a line: when it started, its steps, how long it took (more in the tooltip). */
function WorkLine({ steps, timing, onClick }: { steps: number; timing?: WorkTiming; onClick: () => void }) {
	const start = timing?.start;
	const end = timing?.end;
	const took = start !== undefined && end !== undefined && end > start ? end - start : undefined;
	const tip = timing ? `${workTooltip(timing)}\n\n` : "";
	return (
		<button className="work-line" onClick={onClick} title={`${tip}The agent's work here: its thinking and tool calls. Click for the full transcript.`} data-testid="work-line">
			▸ {start !== undefined && <span className="work-when">{clockTime(start)} · </span>}Worked through {steps} step{steps === 1 ? "" : "s"}
			{took !== undefined && ` in ${duration(took)}`}
		</button>
	);
}

function workingLabel(t: Transcript, thinking: boolean): string {
	if (t.retrying) return "Waiting to try again…";
	if (t.compacting) return "Summarising the conversation…";
	if (Object.values(t.runningTools).includes("ask_user")) return "Waiting for your answer (below)";
	return thinking ? "Thinking…" : "Working…";
}

/**
 * What the agent is doing now: how long it has been at it, what it last said, and each tool running with how long it
 * has run (from its step's response ending, when Pi starts it). Its own component, so only it redraws every second.
 */
function WorkingNow({ transcript, thinking, steps, said, streamingCalls, start, onShowTranscript }: { transcript: Transcript; thinking: boolean; steps: number; said: string; streamingCalls: ToolBlock[]; start?: number; onShowTranscript: () => void }) {
	const now = useNow(true);
	const recent = transcript.messages.slice(-6);
	const callStart = (id: string): number | undefined => {
		const m = recent.find((x) => x.role === "assistant" && toolCalls(x).some((c) => c.id === id));
		return m && spanOf(m).end;
	};
	return (
		<div className="working-now" data-testid="working-now">
			<div className="row">
				<span className="dot working-dot" />
				<b>{workingLabel(transcript, thinking)}</b>
				{start !== undefined && (
					<span className="muted small" title={`Since ${fullTime(start)}`} data-testid="working-for">
						{duration(now - start)}
					</span>
				)}
				{steps > 0 && (
					<button className="link muted small" onClick={onShowTranscript}>
						{steps} step{steps === 1 ? "" : "s"} so far
					</button>
				)}
			</div>
			{transcript.retrying && <Retrying retrying={transcript.retrying} />}
			{said && <div className="working-said">{said.length > 400 ? `…${said.slice(-400)}` : said}</div>}
			{Object.entries(transcript.runningTools).map(([id, name]) => {
				const call = [...streamingCalls, ...recent.flatMap(toolCalls)].find((c) => c.id === id);
				const started = callStart(id);
				return (
					<code key={id} className="working-tool ellipsis" title={startedTip(started)}>
						⏳ {started !== undefined && <span className="tool-time">{duration(now - started)} </span>}
						{call ? toolSummary(call.name, call.arguments ?? {}) : name}
					</code>
				);
			})}
		</div>
	);
}

/**
 * The chat: the person's messages and the agent's replies. `working`: the agent is running, so its current work
 * shows in a panel at the end (what it last said, the tools running now); once done, that work is one folded line.
 */
export function Chat({ transcript, working, onShowTranscript, assets, sessionId, checkout }: { transcript: Transcript; working: boolean; onShowTranscript: () => void; assets?: SessionAssets; sessionId?: string; checkout?: ChatCheckout }) {
	const links = useLinks(assets, checkout);
	const hover = useChipPreview();
	// Turn n is what follows the person's nth message; its cards go at its end (before their next message).
	let turn = 0;
	const strip = (n: number, key: React.Key) => <AssetStrip key={key} cards={assets?.turns[n]} />;
	const { items, open } = useMemo(() => conversation(transcript.messages, !!transcript.retrying), [transcript.messages, transcript.retrying]);
	const streaming = transcript.streaming;
	const streamingCalls = streaming ? toolCalls(streaming) : [];
	// A streaming message with no tool call yet is (so far) a reply being written; with one, it's work.
	const streamingReply = streaming && !streamingCalls.length && text(streaming.content).trim() ? streaming : null;
	const thinking = !!streaming && !streamingReply && !streamingCalls.length;
	const running = Object.entries(transcript.runningTools);
	const steps = (open?.steps ?? 0) + streamingCalls.length;
	const said = (streaming && streamingCalls.length && text(streaming.content).trim()) || open?.said || "";
	const live = working || !!streaming || running.length > 0;
	const workLine = (n: number, key: React.Key, timing?: WorkTiming) => <WorkLine key={key} steps={n} timing={timing} onClick={onShowTranscript} />;
	const lastUser = transcript.messages.findLast((m) => m.role === "user");
	// While it works: how long this stretch has gone on (from its first step, else the reply being written, else the
	// person's message).
	const liveStart = open?.start ?? streaming?.timestamp ?? lastUser?.timestamp;
	return (
		<Following version={[transcript.messages.length, streaming, running.length, live]} own={userCount(transcript.messages)} testId="chat">
			<div className="chat-links" onMouseOver={hover.onMouseOver} onMouseLeave={hover.onMouseLeave}>
			{items.map((it, i) => {
				if (it.kind === "user") {
					turn++;
					return (
						<div key={i} className="col chat-turn">
							{strip(turn - 1, "assets")}
							<UserMessage m={it.m} brief />
						</div>
					);
				}
				if (it.kind === "reply") return <Reply key={i} m={it.m} links={links} since={it.since} />;
				if (it.kind === "question") {
					// Still waiting: the question is in the card below, with its suggestions. It joins the conversation once
					// answered (or when the agent stopped without an answer).
					if (it.waiting && working) return null;
					const shots = sessionId ? it.images.map((p) => ({ src: studioFile(sessionId, p), label: p })) : [];
					return (
						<div key={i} className="col chat-question" data-testid="chat-question">
							<div className="msg assistant asked">
								<span className="asked-label" title={atTip(it.askedAt)}>
									The agent asked{it.askedAt !== undefined && <span className="msg-time-inline"> · {clockTime(it.askedAt)}</span>}
								</span>
								<Markdown text={it.question} onLink={links.open} chips={links.chips} imageSrc={links.image} />
								{shots.length > 0 && (
									<div className="msg-images asked-images">
										{shots.map((s, j) => (
											<img key={s.label} src={s.src} alt="" title={s.label} onClick={() => useStudio.getState().showImages(shots, j)} onError={(e) => (e.currentTarget.style.display = "none")} />
										))}
									</div>
								)}
							</div>
							{it.answer !== null ? (
								<>
									<Stamp at={it.answeredAt} mine>
										{it.askedAt !== undefined && it.answeredAt !== undefined && it.answeredAt >= it.askedAt && ` · answered after ${duration(it.answeredAt - it.askedAt)}`}
									</Stamp>
									<div className="msg user" data-testid="chat-answer">
										{it.answer}
									</div>
								</>
							) : (
								<div className="muted small asked-pending">Not answered</div>
							)}
						</div>
					);
				}
				if (it.kind === "retried") {
					return (
						<div key={i} className="msg-note" title={it.error} data-testid="retried-tries">
							↻ Tried again {it.count === 1 ? "once" : `${it.count} times`}: {describeModelError(it.error).title.replace(/^The /, "the ")}
						</div>
					);
				}
				if (it.kind === "compacted") return <div key={i} className="chat-divider">Earlier conversation summarised to free up context</div>;
				return (
					<div key={i} className="col" style={{ gap: 4 }}>
						{workLine(it.steps, "w", it.timing)}
						{it.failed.map((m, j) => (
							<Ending key={j} m={m} />
						))}
					</div>
				);
			})}
			{open && !live && workLine(open.steps, "open")}
			{streamingReply && <Reply m={streamingReply} links={links} since={lastUser?.timestamp} />}
			{strip(turn, "assets-now")}
			</div>
			{hover.preview}
			{live && !streamingReply && <WorkingNow transcript={transcript} thinking={thinking} steps={steps} said={said} streamingCalls={streamingCalls} start={liveStart} onShowTranscript={onShowTranscript} />}
			{!live && transcript.compacting && <div className="chat-divider">Summarising the conversation…</div>}
		</Following>
	);
}

/** Everything in the session: thinking, tool calls and their output, as it happened. */
export function FullTranscript({ transcript, assets, checkout }: { transcript: Transcript; assets?: SessionAssets; checkout?: ChatCheckout }) {
	const links = useLinks(assets, checkout);
	const results = useMemo(() => new Map(transcript.messages.filter((m) => m.role === "toolResult").map((m) => [m.toolCallId!, m])), [transcript.messages]);
	const shown = transcript.streaming ? [...transcript.messages, transcript.streaming] : transcript.messages;
	return (
		<Following version={[shown.length, transcript.streaming, Object.keys(transcript.runningTools).length]} own={userCount(transcript.messages)} testId="transcript">
			{shown.map((m, i) => {
				if (m.role === "user") return <UserMessage key={i} m={m} />;
				if (m.role === "assistant") return <Assistant key={i} m={m} results={results} running={transcript.runningTools} links={links} />;
				if (m.role === "compactionSummary") return <div key={i} className="chat-divider">Earlier conversation summarised to free up context</div>;
				return null;
			})}
			{Object.keys(transcript.runningTools).length > 0 && <div className="muted">Running {Object.values(transcript.runningTools).join(", ")}…</div>}
		</Following>
	);
}
