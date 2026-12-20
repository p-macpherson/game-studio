// Everything the session host does, independent of how it's transported: the utility process wraps it
// with parentPort, and tests drive it in-process.
import type { PastedImage } from "../shared/attachments";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	createBashToolDefinition,
	createCodemodeExtension,
	DefaultResourceLoader,
	defineTool,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import type { HostApi, HostEvent, HostInfo, PromptMode, QueuedMessages, SessionOpenSpec } from "../shared/host";
import type { ContextUsage, ModelInfo, ProviderInfo } from "../shared/types";
import { type CommandScope, scopedShellCommand, scopeUnit } from "../shared/memory-limits";
import { MODEL_RETRY } from "../shared/model-errors";
import { createFaux } from "./faux";
import { studioTools } from "./studio-tools";

type PiImage = { type: "image"; data: string; mimeType: string };

interface Live {
	session: AgentSession;
	unsubscribe: () => void;
	/** The images of messages sent while it ran, by mode and text: Pi's queue holds only the text, and a message taken out puts the others back. */
	queuedImages: Map<string, PiImage[]>;
}

const queueKey = (mode: PromptMode, text: string) => `${mode}\n${text}`;

interface Waiter<T = string> {
	resolve(value: T): void;
	reject(err: Error): void;
}

export interface HostCoreOptions {
	agentDir: string;
	post(event: HostEvent): void;
	/** Registers the scripted `faux/echo` model (tests and e2e). */
	faux?: boolean;
}

/** Event payloads are forwarded over structured clone; strip anything that isn't plain JSON. */
const sanitize = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const UPDATE_INTERVAL_MS = 50;

/**
 * While a model streams, Pi emits `message_update` with the whole message so far for every token; forwarding each
 * one costs time proportional to the message's length, per token. This forwards only the latest update, at most every
 * UPDATE_INTERVAL_MS. Any other event sends a waiting update first, so events arrive in the order Pi emitted them.
 */
export function throttleUpdates<E extends { type: string }>(send: (event: E) => void, intervalMs = UPDATE_INTERVAL_MS) {
	let waiting: E | undefined;
	let timer: NodeJS.Timeout | undefined;
	let lastSent = 0;
	const flush = () => {
		clearTimeout(timer);
		timer = undefined;
		if (!waiting) return;
		const event = waiting;
		waiting = undefined;
		lastSent = Date.now();
		send(event);
	};
	return {
		push(event: E) {
			if (event.type !== "message_update") {
				flush();
				send(event);
				return;
			}
			waiting = event;
			timer ??= setTimeout(flush, Math.max(0, intervalMs - (Date.now() - lastSent)));
		},
		/** Drops a waiting update (the session is closing). */
		cancel() {
			clearTimeout(timer);
			timer = undefined;
			waiting = undefined;
		},
	};
}

export class HostCore implements HostApi {
	private readonly sessions = new Map<string, Live>();
	private readonly logins = new Map<string, (value: string | null) => void>();
	private readonly questions = new Map<string, Waiter>();
	private readonly requests = new Map<string, Waiter<unknown> & { progress(text: string): void }>();
	private nextRequest = 1;
	/** Set by the main process (Settings → General → Memory); null: commands run as they are. */
	private commandScope: CommandScope | null = null;

	private constructor(
		private readonly runtime: ModelRuntime,
		private readonly opts: HostCoreOptions,
		private readonly faux?: ReturnType<typeof createFaux>,
	) {}

	static async create(opts: HostCoreOptions): Promise<HostCore> {
		mkdirSync(opts.agentDir, { recursive: true });
		const runtime = await ModelRuntime.create({
			authPath: join(opts.agentDir, "auth.json"),
			modelsPath: join(opts.agentDir, "models.json"),
		});
		let faux: ReturnType<typeof createFaux> | undefined;
		if (opts.faux) {
			faux = createFaux();
			runtime.registerNativeProvider(faux.provider);
		}
		return new HostCore(runtime, opts, faux);
	}

	info(): HostInfo {
		return { node: process.versions.node, piVersion: VERSION, providers: this.runtime.getProviders().length };
	}

	providers(): ProviderInfo[] {
		return this.runtime
			.getProviders()
			.filter((p) => p.auth.oauth || p.auth.apiKey)
			.map((p) => {
				const status = this.runtime.getProviderAuthStatus(p.id);
				const { oauth, apiKey } = p.auth;
				return {
					id: p.id,
					name: p.name,
					configured: status.configured,
					source: status.label ?? status.source,
					oauth: oauth && { name: oauth.name, loginLabel: oauth.loginLabel, isSubscription: oauth.isSubscription },
					apiKey: apiKey && { name: apiKey.name, interactive: Boolean(apiKey.login) },
				};
			});
	}

	async models(): Promise<ModelInfo[]> {
		const available = [...(await this.runtime.getAvailable()), ...(this.faux?.models ?? [])];
		const seen = new Set<string>();
		return available
			.map((m) => ({ ref: `${m.provider}/${m.id}`, provider: m.provider, id: m.id, name: m.name ?? m.id, reasoning: Boolean(m.reasoning) }))
			.filter((m) => !seen.has(m.ref) && seen.add(m.ref));
	}

	async login(loginId: string, provider: string, type: "oauth" | "api_key"): Promise<void> {
		const abort = new AbortController();
		let answer: Waiter | undefined;
		this.logins.set(loginId, (value) => {
			if (value === null) {
				abort.abort();
				answer?.reject(new Error("Login cancelled"));
			} else answer?.resolve(value);
			answer = undefined;
		});
		const interaction: AuthInteraction = {
			signal: abort.signal,
			prompt: ({ signal, ...prompt }) =>
				new Promise<string>((resolve, reject) => {
					answer = { resolve, reject };
					signal?.addEventListener("abort", () => reject(new Error("Prompt no longer needed")));
					this.opts.post({ type: "login_prompt", loginId, prompt: sanitize(prompt) });
				}),
			notify: (notice) => this.opts.post({ type: "login_notice", loginId, notice: sanitize(notice) }),
		};
		try {
			await this.runtime.login(provider, type, interaction, { agentName: "Game Studio", getDeviceId: () => this.deviceId() });
		} finally {
			this.logins.delete(loginId);
		}
	}

	loginAnswer(loginId: string, value: string | null): void {
		this.logins.get(loginId)?.(value);
	}

	async logout(provider: string): Promise<void> {
		await this.runtime.logout(provider);
	}

	private deviceId(): string {
		const file = join(this.opts.agentDir, "device-id");
		if (!existsSync(file)) writeFileSync(file, randomUUID());
		return readFileSync(file, "utf8").trim();
	}

	private resolveModel(ref: string) {
		const slash = ref.indexOf("/");
		const model = this.runtime.getModel(ref.slice(0, slash), ref.slice(slash + 1));
		if (!model) throw new Error(`Unknown model ${ref}`);
		return model;
	}

	async openSession(spec: SessionOpenSpec): Promise<{ sessionFile: string }> {
		this.closeSession(spec.id);
		mkdirSync(spec.sessionDir, { recursive: true });
		// Every session gets Pi's `codemode` tool: scripts that call the other tools (e.g. in parallel), with only
		// their output reaching the model. The SDK doesn't load the CLI's built-in extensions, so add it here and
		// activate it beside the default read/bash/edit/write.
		// A busy or unreachable provider is waited out (2 s, 4 s, ... then every minute: about eight minutes in all)
		// before the session gives up; Pi's own default stops after about a quarter of a minute.
		const settingsManager = SettingsManager.inMemory({ defaultTools: ["+codemode"], retry: MODEL_RETRY });
		const loader = new DefaultResourceLoader({
			cwd: spec.cwd,
			agentDir: this.opts.agentDir,
			settingsManager,
			extensionFactories: [createCodemodeExtension()],
			additionalSkillPaths: spec.skillPaths,
			appendSystemPrompt: spec.appendSystemPrompt,
		});
		await loader.reload();
		const sessionManager = spec.sessionFile
			? SessionManager.open(spec.sessionFile, spec.sessionDir, spec.cwd)
			: SessionManager.create(spec.cwd, spec.sessionDir);
		const tools = studioTools({
			sessionId: spec.id,
			delegatesTo: spec.delegatesTo,
			studioTools: spec.studioTools,
			post: this.opts.post,
			ask: (questionId, signal) =>
				new Promise<string>((resolve, reject) => {
					this.questions.set(questionId, { resolve, reject });
					signal?.addEventListener("abort", () => {
						this.questions.delete(questionId);
						reject(new Error("Question cancelled"));
					});
				}),
			request: (method, params, signal, progress) =>
				new Promise((resolve, reject) => {
					const requestId = `${spec.id}-r${this.nextRequest++}`;
					this.requests.set(requestId, { resolve, reject, progress });
					this.opts.post({ type: "studio_request", id: spec.id, requestId, method, params });
					signal?.addEventListener("abort", () => {
						if (!this.requests.delete(requestId)) return;
						this.opts.post({ type: "studio_request_cancel", id: spec.id, requestId });
						reject(new Error("Cancelled"));
					});
				}),
		});
		// Pi's bash tool with each command in a memory-limited scope of its own (`memory-limits.ts`): a command that runs
		// away is killed by itself and the agent told why, instead of the machine running out of memory. Read per command,
		// so a change in Settings applies to open sessions too. Replaces the built-in one by name (codemode calls it too).
		const bash = defineTool(
			createBashToolDefinition(spec.cwd, {
				spawnHook: (ctx) => (this.commandScope ? { ...ctx, command: scopedShellCommand(ctx.command, this.commandScope, scopeUnit(spec.id)) } : ctx),
			}),
		);
		const { session } = await createAgentSession({
			cwd: spec.cwd,
			agentDir: this.opts.agentDir,
			modelRuntime: this.runtime,
			model: this.resolveModel(spec.model),
			thinkingLevel: spec.thinking,
			resourceLoader: loader,
			sessionManager,
			settingsManager,
			customTools: [bash, ...tools],
		});
		const events = throttleUpdates((event: { type: string }) => this.opts.post({ type: "session_event", id: spec.id, event: sanitize(event) }));
		const stop = session.subscribe((event) => events.push(event));
		const unsubscribe = () => {
			stop();
			events.cancel();
		};
		this.sessions.set(spec.id, { session, unsubscribe, queuedImages: new Map() });
		const file = session.sessionFile;
		if (!file) throw new Error("Pi did not create a session file");
		return { sessionFile: basename(file) };
	}

	isOpen(id: string): boolean {
		return this.sessions.has(id);
	}

	private live(id: string): AgentSession {
		const live = this.sessions.get(id);
		if (!live) throw new Error(`Session ${id} is not open`);
		return live.session;
	}

	prompt(id: string, text: string, mode?: PromptMode, images?: PastedImage[]): void {
		const session = this.live(id);
		this.faux?.refill();
		// A model that can't take images gets the words only (they name where the images were saved).
		const seen: PiImage[] | undefined = images?.length && session.model?.input.includes("image") ? images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })) : undefined;
		const queued = session.isStreaming ? (mode ?? "followUp") : undefined;
		if (queued && seen) this.sessions.get(id)!.queuedImages.set(queueKey(queued, text), seen);
		const options = { ...(seen ? { images: seen } : {}), ...(queued ? { streamingBehavior: queued } : {}) };
		session.prompt(text, Object.keys(options).length ? options : undefined).catch((err: unknown) => {
			this.opts.post({ type: "session_error", id, error: err instanceof Error ? err.message : String(err) });
		});
	}

	queued(id: string): QueuedMessages {
		const session = this.live(id);
		return { steering: [...session.getSteeringMessages()], followUp: [...session.getFollowUpMessages()] };
	}

	async unqueue(id: string, mode: PromptMode, index: number): Promise<string | null> {
		const live = this.sessions.get(id);
		if (!live) throw new Error(`Session ${id} is not open`);
		const { session, queuedImages } = live;
		// Pi can only empty its queues: empty both, then put the rest back in order.
		const { steering, followUp } = session.clearQueue();
		const from = mode === "steer" ? steering : followUp;
		const removed = index >= 0 && index < from.length ? from.splice(index, 1)[0] : null;
		if (removed !== null) queuedImages.delete(queueKey(mode, removed));
		const rest = [...steering.map((text) => ({ mode: "steer" as const, text })), ...followUp.map((text) => ({ mode: "followUp" as const, text }))];
		let started = false;
		for (const m of rest) {
			const images = queuedImages.get(queueKey(m.mode, m.text));
			if (!session.isStreaming && !started) {
				// The run ended in the moment the queues were empty: the first one left starts the next run, as a send
				// would, and the others queue behind it.
				queuedImages.delete(queueKey(m.mode, m.text));
				started = true;
				session.prompt(m.text, images ? { images } : undefined).catch((err: unknown) => {
					this.opts.post({ type: "session_error", id, error: err instanceof Error ? err.message : String(err) });
				});
				continue;
			}
			await (m.mode === "steer" ? session.steer(m.text, images) : session.followUp(m.text, images));
		}
		return removed;
	}

	async abort(id: string): Promise<void> {
		await this.live(id).abort();
	}

	closeSession(id: string): void {
		const live = this.sessions.get(id);
		if (!live) return;
		live.unsubscribe();
		live.session.dispose();
		this.sessions.delete(id);
	}

	messages(id: string): unknown[] {
		return sanitize(this.live(id).messages);
	}

	async setModel(id: string, model: string): Promise<void> {
		await this.live(id).setModel(this.resolveModel(model));
	}

	context(id: string): ContextUsage | null {
		const u = this.live(id).getContextUsage();
		return u ? { tokens: u.tokens, window: u.contextWindow, percent: u.percent } : null;
	}

	async compact(id: string): Promise<void> {
		await this.live(id).compact();
	}

	studioProgress(requestId: string, text: string): void {
		this.requests.get(requestId)?.progress(text);
	}

	studioReply(requestId: string, ok: boolean, value: unknown): void {
		const r = this.requests.get(requestId);
		this.requests.delete(requestId);
		if (ok) r?.resolve(value);
		else r?.reject(new Error(String(value)));
	}

	setCommandScope(scope: CommandScope | null): void {
		this.commandScope = scope;
	}

	answerQuestion(_id: string, questionId: string, answer: string): void {
		this.questions.get(questionId)?.resolve(answer);
		this.questions.delete(questionId);
	}
}
