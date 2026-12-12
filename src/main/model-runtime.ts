// Nexus's Model Runtime, as this studio's client (N5 phase 6, G1 of Game Studio Convergence). Since Nexus lifted this
// studio's generation service into its Model Runtime (one GPU arbiter per machine: the runtime, under its own
// `models` account), the studio sends its generation jobs there (`gen-remote.ts`), and when it runs a model in a
// worker of its own it asks the runtime for the card first (`GpuGuard`). When the runtime can't be reached the studio
// does as it always did: its own workers, under its own `gpu.lock`.
//
// The runtime listens for Pat's account on a unix socket in a folder only that account and the runtime's may enter:
// `/run/nexus/runtime/runtime.sock` on the stable install (its `models` step), or what a dev instance says
// (`GAME_STUDIO_RUNTIME=<path>`; `off`: never use it). JSON lines, both ways:
//
//   studio → runtime  {"hello": {"client": "game-studio", "instance": "studio-…", "protocol": 1}}     first, once
//   studio → runtime  {"id": 7, "method": "jobs.submit", "params": {…}}                               a request
//   runtime → studio  {"id": 7, "ok": true, "result": {…}} | {"id": 7, "ok": false, "error": "…"} | {"id": 7, "data": "<base64>"}
//   runtime → studio  {"event": "job", "job": {…}} | {"event": "lease.end", …} | {"event": "state", …}  unasked
//
// The shapes are Nexus's (`packages/protocol/src/runtime-door.ts`): this is a copy without zod, so a change to that
// file is made here too. Every line the runtime sends is checked here before it is used.
import { randomBytes } from "node:crypto";
import { connect, type Socket } from "node:net";

/** Where the stable install's runtime listens for this account. */
export const RUNTIME_SOCKET = "/run/nexus/runtime/runtime.sock";
export const RUNTIME_DOOR_PROTOCOL = 1;
/** The longest line read from the runtime: an output's piece is 768 KB as base64, an answer far less. */
const MAX_LINE = 8 * 1024 * 1024;
/** How long a request may wait for its answer, unless it says otherwise (an output streams for as long as it takes). */
const CALL_MS = 60_000;

export type RuntimeHostState = "online" | "gaming" | "reserved";
export type RemoteStatus = "queued" | "waiting_gpu" | "deferred" | "running" | "done" | "failed" | "cancelled";
export const REMOTE_ENDED: readonly RemoteStatus[] = ["done", "failed", "cancelled"];

/** A job as the runtime says it (its `JobUpdate`): never its params. */
export interface RemoteJob {
	id: string;
	family: string;
	op: string;
	status: RemoteStatus;
	label: string;
	waiting_for?: string;
	progress?: { message: string; fraction: number | null };
	result?: Record<string, unknown>;
	error?: string;
	retried?: boolean;
	interrupted?: boolean;
	lease?: true;
	outputs?: { name: string; bytes: number; sha256: string }[];
	requester: { client: string; principal: string };
}

export interface RuntimeFamily {
	id: string;
	ops: string[];
	gpu: "required" | "optional" | "none";
	need_mb: number;
}

export interface RuntimeView {
	state: RuntimeHostState;
	why: string | null;
	families: RuntimeFamily[];
}

export type RuntimeEvent =
	| { event: "job"; job: RemoteJob }
	| { event: "lease.end"; id: string; now: boolean; why: string }
	| { event: "state"; state: RuntimeHostState; why: string | null };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const STATUSES: readonly string[] = ["queued", "waiting_gpu", "deferred", "running", "done", "failed", "cancelled"];
const STATES: readonly string[] = ["online", "gaming", "reserved"];

/** A job as the runtime said it, or null when it isn't one. */
export function asRemoteJob(v: unknown): RemoteJob | null {
	if (!isObject(v) || typeof v.id !== "string" || !/^job_[0-9a-z]{10}$/.test(v.id) || typeof v.status !== "string" || !STATUSES.includes(v.status)) return null;
	if (typeof v.family !== "string" || typeof v.op !== "string" || typeof v.label !== "string" || !isObject(v.requester)) return null;
	if (v.outputs !== undefined && !(Array.isArray(v.outputs) && v.outputs.every((o) => isObject(o) && typeof o.name === "string" && typeof o.bytes === "number" && typeof o.sha256 === "string" && /^[0-9a-f]{64}$/.test(o.sha256)))) return null;
	if (v.result !== undefined && !isObject(v.result)) return null;
	// SAFETY: every field read below was checked above, or is optional text the studio only shows.
	return v as unknown as RemoteJob;
}

function asEvent(v: unknown): RuntimeEvent | null {
	if (!isObject(v)) return null;
	if (v.event === "job") {
		const job = asRemoteJob(v.job);
		return job ? { event: "job", job } : null;
	}
	if (v.event === "lease.end" && typeof v.id === "string" && typeof v.now === "boolean" && typeof v.why === "string") return { event: "lease.end", id: v.id, now: v.now, why: v.why };
	if (v.event === "state" && typeof v.state === "string" && STATES.includes(v.state) && (v.why === null || typeof v.why === "string")) return { event: "state", state: v.state as RuntimeHostState, why: v.why as string | null };
	return null;
}

export class RuntimeError extends Error {
	override name = "RuntimeError";
}

interface Pending {
	resolve(v: Record<string, unknown>): void;
	reject(e: Error): void;
	onData?: (chunk: Buffer) => void;
	timer?: NodeJS.Timeout;
}

export interface RuntimeClientOptions {
	/** The runtime's socket. Default `GAME_STUDIO_RUNTIME`, else the stable install's; `off`: never connect. */
	socket?: string;
	/** How long between tries while the runtime can't be reached. */
	retryMs?: number;
}

/** The connection to Nexus's Model Runtime, kept up while the studio runs: dialled again whenever it drops. */
export class RuntimeClient {
	readonly socket: string | null;
	/** This studio's name for itself while it runs: its jobs are this name's, and wait a while for it if it drops. */
	readonly instance = `studio-${randomBytes(8).toString("hex")}`;
	private sock: Socket | null = null;
	private up = false;
	private closed = false;
	private timer?: NodeJS.Timeout;
	private next = 1;
	private pending = new Map<number, Pending>();
	private eventListeners = new Set<(e: RuntimeEvent) => void>();
	private changeListeners = new Set<() => void>();
	private view: RuntimeView | null = null;
	private readonly retryMs: number;

	constructor(options: RuntimeClientOptions = {}) {
		const setting = options.socket ?? process.env.GAME_STUDIO_RUNTIME ?? RUNTIME_SOCKET;
		this.socket = setting === "off" ? null : setting;
		this.retryMs = options.retryMs ?? 3000;
		this.dial();
	}

	/** Connected, and the runtime has said how it stands. */
	get connected(): boolean {
		return this.up && this.view !== null;
	}

	/** How the runtime stands, as it last said; null while it can't be reached. */
	get state(): RuntimeView | null {
		return this.up ? this.view : null;
	}

	/** Whether the runtime runs a family with this op. */
	offers(model: string, op: string): boolean {
		return Boolean(this.state?.families.some((f) => f.id === model && f.ops.includes(op)));
	}

	onEvent(listener: (e: RuntimeEvent) => void): () => void {
		this.eventListeners.add(listener);
		return () => this.eventListeners.delete(listener);
	}

	/** The connection came or went, or the host's state changed. */
	onChange(listener: () => void): () => void {
		this.changeListeners.add(listener);
		return () => this.changeListeners.delete(listener);
	}

	/** Resolves when connected, or with false after `ms`. */
	async ready(ms = 3000): Promise<boolean> {
		if (this.connected) return true;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				off();
				resolve(false);
			}, ms);
			const off = this.onChange(() => {
				if (!this.connected) return;
				clearTimeout(timer);
				off();
				resolve(true);
			});
		});
	}

	/** One request. `onData`: what it sends while it runs (an output, in pieces). */
	call(method: string, params: Record<string, unknown> = {}, options: { onData?: (chunk: Buffer) => void; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
		return new Promise((resolve, reject) => {
			const sock = this.sock;
			if (!this.up || !sock) return reject(new RuntimeError("Nexus's model runtime can't be reached"));
			const id = this.next++;
			const entry: Pending = { resolve, reject, onData: options.onData };
			const ms = options.timeoutMs ?? CALL_MS;
			if (ms > 0) {
				entry.timer = setTimeout(() => {
					if (!this.pending.delete(id)) return;
					sock.write(`${JSON.stringify({ cancel: id })}\n`);
					reject(new RuntimeError("Nexus's model runtime didn't answer in time"));
				}, ms);
			}
			this.pending.set(id, entry);
			sock.write(`${JSON.stringify({ id, method, params })}\n`);
		});
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.timer);
		this.sock?.destroy();
	}

	private changed(): void {
		for (const l of this.changeListeners) l();
	}

	private dial(): void {
		if (this.closed || !this.socket) return;
		const sock = connect(this.socket);
		this.sock = sock;
		let parts: Buffer[] = [];
		let size = 0;
		sock.on("connect", () => {
			this.up = true;
			sock.write(`${JSON.stringify({ hello: { client: "game-studio", instance: this.instance, protocol: RUNTIME_DOOR_PROTOCOL } })}\n`);
			void this.call("runtime.state")
				.then((v) => {
					const families = Array.isArray(v.families) ? v.families.filter((f): f is RuntimeFamily => isObject(f) && typeof f.id === "string" && Array.isArray(f.ops) && typeof f.gpu === "string" && typeof f.need_mb === "number") : [];
					if (typeof v.state === "string" && STATES.includes(v.state)) this.view = { state: v.state as RuntimeHostState, why: typeof v.why === "string" ? v.why : null, families };
					this.changed();
				})
				.catch(() => sock.destroy());
		});
		sock.on("data", (chunk: Buffer) => {
			let from = 0;
			for (;;) {
				const at = chunk.indexOf(10, from);
				if (at < 0) break;
				const piece = chunk.subarray(from, at);
				from = at + 1;
				const line = parts.length ? Buffer.concat([...parts, piece]).toString("utf8") : piece.toString("utf8");
				parts = [];
				size = 0;
				if (line.trim()) this.onLine(line);
			}
			const rest = chunk.subarray(from);
			if (!rest.length) return;
			size += rest.length;
			if (size > MAX_LINE) return void sock.destroy();
			parts.push(Buffer.from(rest));
		});
		sock.on("error", () => {});
		sock.on("close", () => {
			const was = this.up;
			this.up = false;
			this.view = null;
			for (const p of this.pending.values()) {
				clearTimeout(p.timer);
				p.reject(new RuntimeError("Nexus's model runtime went away"));
			}
			this.pending.clear();
			if (was) this.changed();
			if (!this.closed) this.timer = setTimeout(() => this.dial(), this.retryMs);
		});
	}

	private onLine(line: string): void {
		let m: unknown;
		try {
			m = JSON.parse(line);
		} catch {
			return;
		}
		if (!isObject(m)) return;
		if ("event" in m) {
			const event = asEvent(m);
			if (!event) return;
			if (event.event === "state" && this.view) {
				this.view = { ...this.view, state: event.state, why: event.why };
				this.changed();
			}
			for (const l of this.eventListeners) l(event);
			return;
		}
		if (typeof m.id !== "number") return;
		const p = this.pending.get(m.id);
		if (!p) return;
		if (typeof m.data === "string") return void p.onData?.(Buffer.from(m.data, "base64"));
		this.pending.delete(m.id);
		clearTimeout(p.timer);
		if (m.ok === true && isObject(m.result)) p.resolve(m.result);
		else p.reject(new RuntimeError(typeof m.error === "string" ? m.error.slice(0, 2000) : "Nexus's model runtime refused that"));
	}
}
