// Sharing the GPU with everything else on the machine. A model worker needs most of the 10 GB card, so:
// - one Game Studio at a time may hold a model worker: a lock file in the generation folder (shared by every studio
//   on this machine: the installed one, a development run, a studio session's own copy), cleared when its holder
//   has died;
// - a model is only loaded when the card has the memory it needs free (a game, or another app, may be using it).
//   What a family needs is learned from the peaks its workers report (peak_vram_gib), with cautious defaults first.
//
// Since N5 phase 6 there is one arbiter per machine: Nexus's Model Runtime. While it can be reached, a worker of the
// studio's own (its jobs mostly go to the runtime itself: `gen-remote.ts`) asks it for the card as a lease, which
// waits its turn with every other job, is deferred while a game runs, and must be given back when the runtime says
// (`onEnd`: at once for a reserve of the GPU, after the job in hand for a game). The lock file and the free-memory
// check are what the studio falls back to when the runtime is down; the runtime holds that same lock while it has
// anything on the card, so a studio that can't reach it still takes turns with it.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, closeSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GenFamily } from "../shared/gen";
import { REGISTRY_FAMILY } from "./gen-remote";
import { asRemoteJob, REMOTE_ENDED, type RuntimeClient } from "./model-runtime";

const run = promisify(execFile);

/** Before a family's peak is known (GiB, with offloading where the worker uses it); measured peaks replace these. */
const DEFAULT_NEED_GIB: Record<GenFamily, number> = { image: 6, hunyuan3d: 7, unirig: 5, "stable-audio": 3, voice: 4, surface: 0 };
/** Headroom above a measured peak: fragmentation and the CUDA context. */
const MARGIN_GIB = 0.75;

export interface AcquireOptions {
	/** Says what the wait is for, in words. */
	say(message: string): void;
	cancelled(): boolean;
	pollMs?: number;
}

export class GpuGuard {
	private held = false;
	/** The runtime's lease this studio's worker holds, or asks for (its job's ID). */
	private lease: { id: string; running: boolean } | null = null;
	/** The runtime says the card must be given back: `now`, or after the job in hand. Set by the generation service. */
	onEnd: ((now: boolean, why: string) => void) | null = null;

	constructor(
		private readonly root: string,
		/** Free memory on the card (GiB), or null when it can't be read (no NVIDIA tools): then there's no check. */
		private readonly freeGib: () => Promise<number | null> = nvidiaFreeGib,
		/** Nexus's Model Runtime: the card is asked of it while it can be reached. */
		private readonly runtime: RuntimeClient | null = null,
	) {
		live.add(this);
		runtime?.onEvent((e) => {
			const lease = this.lease;
			if (!lease) return;
			if (e.event === "lease.end" && e.id === lease.id) this.onEnd?.(e.now, e.why);
			// Ended by someone else (Stop on Nexus's Models page, the runtime stopping): the card is no longer ours.
			if (e.event === "job" && e.job.id === lease.id && REMOTE_ENDED.includes(e.job.status) && lease.running) {
				this.lease = null;
				this.onEnd?.(true, "Nexus's model runtime took the GPU back");
			}
		});
		runtime?.onChange(() => {
			// The runtime went: what it held for us went with it. The worker finishes its job and gives the card up.
			if (!runtime.connected && this.lease?.running) {
				this.lease = null;
				this.onEnd?.(false, "Nexus's model runtime went away");
			}
		});
	}

	/** Whether the card is held now: a lease of the runtime's, or the lock. */
	get holding(): boolean {
		return this.held || Boolean(this.lease?.running);
	}

	/**
	 * Waits until this studio may load `family`'s model: a lease from the runtime while it can be reached, else the
	 * machine's lock and the card's free memory, saying why meanwhile. Resolves false when cancelled.
	 */
	async acquire(family: GenFamily, options: AcquireOptions): Promise<boolean> {
		const poll = options.pollMs ?? 3000;
		while (!options.cancelled()) {
			if (this.holding) return true;
			if (this.runtime?.connected) {
				const leased = await this.askRuntime(family, options).catch(() => null);
				if (leased !== null) return leased;
				continue;
			}
			if (!this.tryLock()) {
				options.say("Waiting for the GPU: another Game Studio on this machine is using it");
			} else {
				const free = await this.free();
				const need = this.need(family);
				if (free === null || free >= need) return true;
				options.say(`Waiting for ${need} GB of GPU memory (${free.toFixed(1)} GB free: a game or another app is using it)`);
			}
			await new Promise((r) => setTimeout(r, poll));
		}
		return false;
	}

	/** A lease from the runtime: true once held, false when cancelled; null when the runtime went (ask the lock). */
	private async askRuntime(family: GenFamily, options: AcquireOptions): Promise<boolean | null> {
		const runtime = this.runtime;
		if (!runtime) return null;
		const answer = await runtime.call("lease.ask", { model: REGISTRY_FAMILY[family], mb: Math.ceil(this.need(family) * 1024), exclusive: true, label: `Game Studio's own ${family} worker` });
		const job = asRemoteJob(answer.job);
		if (!job) return null;
		const lease = { id: job.id, running: false };
		this.lease = lease;
		return new Promise<boolean | null>((resolve) => {
			const finish = (value: boolean | null) => {
				clearInterval(timer);
				offEvent();
				offChange();
				if (value !== true && this.lease === lease) this.lease = null;
				resolve(value);
			};
			const see = (status: string, waiting?: string) => {
				if (status === "running") {
					lease.running = true;
					return finish(true);
				}
				if (REMOTE_ENDED.includes(status as never)) return finish(null);
				if (waiting) options.say(waiting);
			};
			const offEvent = runtime.onEvent((e) => {
				if (e.event === "job" && e.job.id === lease.id) see(e.job.status, e.job.waiting_for);
			});
			const offChange = runtime.onChange(() => {
				if (!runtime.connected) finish(null);
			});
			const timer = setInterval(() => {
				if (!options.cancelled()) return;
				void runtime.call("lease.release", { id: lease.id }).catch(() => {});
				finish(false);
			}, 200);
			see(job.status, job.waiting_for);
		});
	}

	/** The worker under the runtime's lease: what its processes use of the card is the lease's, not a game's. */
	workerStarted(pid: number | undefined): void {
		if (!pid || !this.lease?.running || !this.runtime) return;
		void this.runtime.call("lease.pids", { id: this.lease.id, pids: [pid] }).catch(() => {});
	}

	private get lockFile(): string {
		return join(this.root, "gpu.lock");
	}

	/** Takes the machine's GPU lock; false when another live studio holds it. */
	tryLock(): boolean {
		if (this.held) return true;
		// The generation folder may not exist yet (nothing set up, or a test's own root): without it the lock can't be made.
		mkdirSync(this.root, { recursive: true });
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const fd = openSync(this.lockFile, "wx");
				writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
				closeSync(fd);
				this.held = true;
				return true;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				const holder = this.holder();
				if (holder !== null && holder !== process.pid && alive(holder)) return false;
				// Ours from before, or left by a studio that died: take it over.
				try {
					unlinkSync(this.lockFile);
				} catch {
					// another studio cleared it first
				}
			}
		}
		return false;
	}

	release(): void {
		const lease = this.lease;
		if (lease) {
			this.lease = null;
			void this.runtime?.call("lease.release", { id: lease.id }).catch(() => {});
		}
		if (!this.held) return;
		this.held = false;
		if (this.holder() === process.pid) {
			try {
				unlinkSync(this.lockFile);
			} catch {
				// already gone
			}
		}
	}

	/** The process holding the lock, if any. */
	holder(): number | null {
		try {
			return Number(JSON.parse(readFileSync(this.lockFile, "utf8")).pid) || null;
		} catch {
			return null;
		}
	}

	/** GiB a family's worker needs free before it loads: its largest measured peak plus a margin, else the default. */
	need(family: GenFamily): number {
		const peak = this.peaks()[family];
		return peak ? Math.round((peak + MARGIN_GIB) * 10) / 10 : DEFAULT_NEED_GIB[family];
	}

	/** Remembers a job's measured peak (the worker reports it with each result). */
	recordPeak(family: GenFamily, gib: number): void {
		const peaks = this.peaks();
		if (!(gib > (peaks[family] ?? 0))) return;
		peaks[family] = gib;
		writeFileSync(join(this.root, "vram-peaks.json"), `${JSON.stringify(peaks, null, "\t")}\n`);
	}

	/** Free memory on the card, null when unknown. */
	free(): Promise<number | null> {
		return this.freeGib().catch(() => null);
	}

	private peaks(): Partial<Record<GenFamily, number>> {
		const file = join(this.root, "vram-peaks.json");
		try {
			return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Partial<Record<GenFamily, number>>) : {};
		} catch {
			return {};
		}
	}
}

/** A studio that exits gives back the lock it holds (one listener for every guard). */
const live = new Set<GpuGuard>();
process.once("exit", () => {
	for (const g of live) g.release();
});

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function nvidiaFreeGib(): Promise<number | null> {
	const { stdout } = await run("nvidia-smi", ["--query-gpu=memory.free", "--format=csv,noheader,nounits"], { timeout: 5000 });
	const mib = Number(stdout.trim().split("\n")[0]);
	return Number.isFinite(mib) ? mib / 1024 : null;
}
