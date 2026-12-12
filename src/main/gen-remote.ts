// A generation job of the studio's, run in Nexus's Model Runtime (N5 phase 6): the shared queue, so the studio, Nexus's
// sessions and games take turns on the card under one arbiter.
//
// The studio's jobs name files by path (`image`, `references`, `out_dir`, `out`). The runtime takes none: files cross
// whole, by a name in the job's own folder (a runner in a container sees nothing of this account's). So a job is
// translated on its way: each input file (any other string param that is an absolute path to a file) is sent with it
// as `{"$in": "in-<n>/<file>"}`; `out_dir` becomes an output folder of its own (`{"$out": "o<n>"}`) and `out` a file
// in one (`{"$out": "o<n>/<file>"}`). On its way back every output is fetched by name, checked against the size and
// SHA-256 the runtime gives, and written where the job asked for it; a result's `{"$out": …}` becomes that path again.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { GenFamily, GenJobKind } from "../shared/gen";
import { FAMILY_OF } from "../shared/gen";
import { asRemoteJob, REMOTE_ENDED, type RemoteJob, type RuntimeClient, RuntimeError } from "./model-runtime";

/** Which family of the runtime's registry runs each of the studio's (`registry/models.yaml` in Nexus). */
export const REGISTRY_FAMILY: Record<GenFamily, string> = {
	image: "image.flux2-klein-4b",
	surface: "image-edit.surface",
	hunyuan3d: "shape.hunyuan3d-2",
	unirig: "rig.unirig",
	// Stable Audio 3 small SFX replaced Open Small in the runtime (N5 phase 4): the same op, the same takes.
	"stable-audio": "sfx.stable-audio-3-small",
	voice: "tts.qwen3-tts-voicedesign",
};

/** The runtime's family and op for a job of the studio's: none for Blender's. */
export function remoteFor(kind: GenJobKind): { model: string; op: string } | null {
	const of = FAMILY_OF[kind as keyof typeof FAMILY_OF];
	return of ? { model: REGISTRY_FAMILY[of.family], op: of.op } : null;
}

/**
 * The ops whose workers also make something to show besides their outputs (a contact sheet, a preview), as a temporary
 * file: in a runner that is its container's /tmp, so they are asked to put it in the job's scratch folder (the image
 * runner's `scratch.py`, tag 3), which comes back here into a temporary folder of the studio's, as its own workers' did.
 */
const SCRATCH_KINDS: readonly GenJobKind[] = ["image", "surface", "surface_make", "ui_cut", "ui_make", "particle_cut", "particle_make"];

/** The most a job's input files may weigh, together (the runtime's door takes 64 MB). */
const MAX_INPUT_BYTES = 60 * 1024 * 1024;
/** How long a job waits for the runtime to come back after it went (an update restarts it in seconds). */
const COME_BACK_MS = 3 * 60_000;

/** A job's params and result: JSON, as they cross to a worker and back. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A file's name in the job's folder: what Nexus's `JobFileName` takes. */
const fileName = (path: string) => {
	const name = basename(path).replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^[._-]+/, "").slice(0, 90);
	return name || "file";
};

export interface Translated {
	params: Record<string, unknown>;
	files: { name: string; data: string }[];
	/** Where each output folder's files go here: `o1` → a folder, or `o2` → one file. */
	outputs: Map<string, { dir: string } | { file: string }>;
}

/** The job's params as the runtime takes them, with its input files and where its outputs go. */
export function translate(params: Record<string, unknown>, options: { scratch?: boolean } = {}): Translated {
	const files: Translated["files"] = [];
	const outputs: Translated["outputs"] = new Map();
	if (options.scratch) outputs.set("scratch", { dir: mkdtempSync(join(tmpdir(), "gs-runtime-")) });
	const sent = new Map<string, string>();
	let bytes = 0;
	let slots = 0;
	const input = (path: string): Json => {
		const known = sent.get(path);
		if (known) return { $in: known };
		const name = `in-${files.length}/${fileName(path)}`;
		const data = readFileSync(path);
		bytes += data.length;
		if (bytes > MAX_INPUT_BYTES) throw new RuntimeError(`The job's files are more than ${MAX_INPUT_BYTES / 1024 / 1024} MB together: too much to send to the model runtime`);
		files.push({ name, data: data.toString("base64") });
		sent.set(path, name);
		return { $in: name };
	};
	const walk = (value: Json, key: string | null, depth: number): Json => {
		if (depth > 8) return value;
		if (typeof value === "string") {
			if (key === "out_dir" && isAbsolute(value)) {
				const slot = `o${++slots}`;
				outputs.set(slot, { dir: value });
				return { $out: slot };
			}
			if (key === "out" && isAbsolute(value)) {
				const slot = `o${++slots}`;
				outputs.set(slot, { file: value });
				return { $out: `${slot}/${fileName(value)}` };
			}
			if (isAbsolute(value) && existsSync(value) && statSync(value).isFile()) return input(value);
			return value;
		}
		if (Array.isArray(value)) return value.map((v) => walk(v, null, depth + 1));
		if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k, depth + 1)]));
		return value;
	};
	// SAFETY: a job's params are JSON: they go to a worker as a JSON line.
	const out = walk(params as Json, null, 0) as Record<string, unknown>;
	if (options.scratch) out.scratch_dir = { $out: "scratch" };
	return { params: out, files, outputs };
}

/** Where an output named in the job's folder goes here, or null when it isn't one of the job's outputs. */
export function localPath(name: string, outputs: Translated["outputs"]): string | null {
	const [slot, ...rest] = name.split("/");
	const place = outputs.get(slot);
	if (!place) return null;
	if ("file" in place) return rest.length ? place.file : null;
	return rest.length ? join(place.dir, ...rest) : place.dir;
}

/** A result with every `{"$out": name}` the path it was written to here. */
export function untranslate(value: Json, outputs: Translated["outputs"], depth = 0): Json {
	if (depth > 8 || value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((v) => untranslate(v, outputs, depth + 1));
	const keys = Object.keys(value);
	const out = value.$out;
	if (keys.length === 1 && typeof out === "string") return localPath(out, outputs) ?? out;
	return Object.fromEntries(keys.map((k) => [k, untranslate(value[k], outputs, depth + 1)]));
}

export interface RemoteRun {
	/** Every change to the job, as the runtime says it. */
	onUpdate(job: RemoteJob): void;
	/** Set once submitted: how to stop it. */
	setCancel(cancel: () => void): void;
	label: string;
	sessionId?: string;
}

/** Runs one job in the runtime: sends it, follows it, fetches what it made. Throws in words when it didn't succeed. */
export async function runRemote(runtime: RuntimeClient, kind: GenJobKind, params: Record<string, unknown>, run: RemoteRun): Promise<Record<string, unknown>> {
	const target = remoteFor(kind);
	if (!target) throw new RuntimeError(`${kind} isn't a model's job`);
	const t = translate(params, { scratch: SCRATCH_KINDS.includes(kind) });
	let latest: RemoteJob | null = null;
	let settle: (() => void) | null = null;
	const ended = () => latest !== null && REMOTE_ENDED.includes(latest.status);
	const take = (job: RemoteJob) => {
		if (latest && job.id !== latest.id) return;
		latest = job;
		run.onUpdate(job);
		if (ended()) settle?.();
	};
	const off = runtime.onEvent((e) => {
		if (e.event === "job" && latest && e.job.id === latest.id) take(e.job);
	});
	// The runtime gone and back (an update, a restart): where the job stands now is asked again.
	const offChange = runtime.onChange(() => {
		if (runtime.connected && latest && !ended())
			void runtime
				.call("jobs.get", { id: latest.id })
				.then((r) => {
					const job = asJob(r.job);
					if (job) take(job);
				})
				.catch(() => {});
	});
	try {
		const submitted = asJob((await runtime.call("jobs.submit", { job: { model: target.model, op: target.op, params: t.params, label: run.label }, files: t.files }, { timeoutMs: 120_000 })).job);
		if (!submitted) throw new RuntimeError("Nexus's model runtime answered with something that isn't a job");
		const id = submitted.id;
		run.setCancel(() => void runtime.call("jobs.cancel", { id }).catch(() => {}));
		take(submitted);
		await new Promise<void>((resolve, reject) => {
			let gone: NodeJS.Timeout | undefined;
			const check = () => {
				clearTimeout(gone);
				gone = undefined;
				if (ended()) return resolve();
				if (!runtime.connected) gone = setTimeout(() => reject(new RuntimeError("Nexus's model runtime stopped answering while the job ran: try again")), COME_BACK_MS);
			};
			settle = () => {
				clearTimeout(gone);
				offWatch();
				resolve();
			};
			const offWatch = runtime.onChange(check);
			check();
		});
		const done = latest as RemoteJob | null;
		if (!done) throw new RuntimeError("The job was lost");
		if (done.status === "cancelled") throw new RuntimeError(`${run.label}: cancelled`);
		if (done.status === "failed") throw new RuntimeError(done.error ?? "failed in Nexus's model runtime");
		for (const output of done.outputs ?? []) {
			const to = localPath(output.name, t.outputs);
			if (!to) continue;
			const pieces: Buffer[] = [];
			const got = await runtime.call("jobs.output", { id, name: output.name }, { onData: (chunk) => pieces.push(chunk), timeoutMs: 0 });
			const bytes = Buffer.concat(pieces);
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			if (bytes.length !== output.bytes || sha256 !== output.sha256 || got.sha256 !== sha256) throw new RuntimeError(`${output.name} didn't arrive whole from the model runtime`);
			mkdirSync(dirname(to), { recursive: true });
			writeFileSync(to, bytes);
		}
		await runtime.call("jobs.forget", { id }).catch(() => {});
		// SAFETY: a worker's result is a JSON object (the protocol's `done`), and untranslating keeps its shape.
		return untranslate((done.result ?? {}) as Json, t.outputs) as Record<string, unknown>;
	} finally {
		off();
		offChange();
	}
}

const asJob = (v: unknown): RemoteJob | null => asRemoteJob(v);
