// N5 phase 6: the studio as a client of Nexus's Model Runtime, against a stand-in of the runtime's door. A model's job
// goes there with its files and comes back where it asked; waiting is said in the runtime's words; a cancel reaches
// it; the studio's own workers are what it falls back to, and they ask the runtime for the card while it is up, giving
// it back when told. (`gen-runtime.live.test.ts` runs the same against a real runtime.)
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GenJob } from "../shared/gen";
import { GenService } from "./gen";
import { localPath, translate, untranslate } from "./gen-remote";
import { GpuGuard } from "./gpu-guard";
import { RuntimeClient } from "./model-runtime";
import { tempDir, waitFor } from "./test-helpers";

const codeDir = resolve("gen");
const stops: (() => unknown)[] = [];
afterEach(async () => {
	for (const s of stops.splice(0).reverse()) await s();
});

interface Held {
	id: string;
	status: string;
	params?: Record<string, unknown>;
	files?: { name: string; data: string }[];
	lease?: true;
	model: string;
	op: string;
	outputs?: { name: string; bytes: number; sha256: string }[];
	result?: Record<string, unknown>;
	error?: string;
	waiting_for?: string;
}

/** The runtime's door, as little of it as the studio uses. What a job does is the test's to say (`onSubmit`). */
async function standIn(families = [{ id: "image.flux2-klein-4b", ops: ["image", "surface"], gpu: "required", need_mb: 5000 }, { id: "shape.hunyuan3d-2", ops: ["shape", "texture"], gpu: "required", need_mb: 7000 }]) {
	const dir = tempDir();
	const path = join(dir, "runtime.sock");
	const jobs = new Map<string, Held>();
	const files = new Map<string, Buffer>();
	const peers = new Set<Socket>();
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	let n = 0;
	const state = { onSubmit: null as null | ((job: Held) => void) };
	const say = (event: unknown) => {
		for (const p of peers) p.write(`${JSON.stringify(event)}\n`);
	};
	const update = (job: Held, change: Partial<Held>) => {
		Object.assign(job, change);
		const { params: _p, files: _f, ...rest } = job;
		say({ event: "job", job: { ...rest, family: job.model, label: "x", requester: { client: "game-studio", principal: "studio-x" } } });
	};
	const finish = (job: Held, outputs: Record<string, string>, result: Record<string, unknown>) => {
		for (const [name, text] of Object.entries(outputs)) files.set(`${job.id}/${name}`, Buffer.from(text));
		update(job, { status: "done", result, outputs: Object.entries(outputs).map(([name, text]) => ({ name, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") })) });
	};
	const view = (job: Held) => {
		const { params: _p, files: _f, ...rest } = job;
		return { ...rest, family: job.model, label: "x", requester: { client: "game-studio", principal: "studio-x" } };
	};
	const server: Server = createServer((socket) => {
		socket.on("error", () => {});
		let hello = false;
		let buf = "";
		socket.on("data", (chunk) => {
			buf += chunk.toString();
			for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
				const line = buf.slice(0, at);
				buf = buf.slice(at + 1);
				const m = JSON.parse(line);
				if (!hello) {
					hello = m.hello?.client === "game-studio";
					if (hello) peers.add(socket);
					continue;
				}
				const reply = (result: unknown) => socket.write(`${JSON.stringify({ id: m.id, ok: true, result })}\n`);
				calls.push({ method: m.method, params: m.params });
				switch (m.method) {
					case "runtime.state":
						reply({ state: "online", why: null, families });
						break;
					case "jobs.submit": {
						const job: Held = { id: `job_${String(++n).padStart(10, "0")}`, status: "queued", params: m.params.job.params, files: m.params.files, model: m.params.job.model, op: m.params.job.op };
						jobs.set(job.id, job);
						reply({ job: view(job) });
						setTimeout(() => state.onSubmit?.(job), 10);
						break;
					}
					case "jobs.get":
						reply({ job: view(jobs.get(m.params.id) as Held) });
						break;
					case "jobs.cancel":
						update(jobs.get(m.params.id) as Held, { status: "cancelled" });
						reply({});
						break;
					case "jobs.output": {
						const bytes = files.get(`${m.params.id}/${m.params.name}`) as Buffer;
						socket.write(`${JSON.stringify({ id: m.id, data: bytes.toString("base64") })}\n`);
						reply({ bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
						break;
					}
					case "jobs.forget":
					case "lease.pids":
						reply({});
						break;
					case "lease.ask": {
						const job: Held = { id: `job_${String(++n).padStart(10, "0")}`, status: "queued", lease: true, model: m.params.model, op: "lease" };
						jobs.set(job.id, job);
						reply({ job: view(job) });
						setTimeout(() => update(job, { status: "running" }), 20);
						break;
					}
					case "lease.release": {
						const job = jobs.get(m.params.id) as Held;
						update(job, { status: job.status === "running" ? "done" : "cancelled" });
						reply({});
						break;
					}
					default:
						socket.write(`${JSON.stringify({ id: m.id, ok: false, error: "no such method" })}\n`);
				}
			}
		});
		socket.on("close", () => peers.delete(socket));
	});
	await new Promise<void>((r) => server.listen(path, r));
	const kick = () => {
		for (const p of peers) p.destroy();
	};
	stops.push(() => new Promise<void>((r) => (kick(), server.close(() => r()))));
	return { path, jobs, calls, state, update, finish, say, kick, server };
}

async function studio(path: string | null, opts: { local?: boolean; fake?: boolean } = {}) {
	const runtime = new RuntimeClient({ socket: path ?? "off", retryMs: 50 });
	const root = tempDir();
	const seen: GenJob[] = [];
	const gen = new GenService({ root, codeDir, emit: (e) => e.type === "gen_job" && seen.push(structuredClone(e.job)), fake: opts.fake ?? false, runtime, local: opts.local, gpu: opts.fake ? new GpuGuard(root, async () => null, runtime) : undefined, gpuPollMs: 50 });
	stops.push(() => gen.dispose());
	if (path) await runtime.ready(3000);
	const said = (id: string) => seen.filter((j) => j.id === id).map((j) => j.progress?.message ?? "");
	return { gen, runtime, said, root };
}

describe("a job's files on their way to the runtime and back", () => {
	it("sends every input file by a name of its own, and gives each output a folder that leads back to where it goes", () => {
		const dir = tempDir();
		const photo = join(dir, "my photo.png");
		writeFileSync(photo, "png");
		const t = translate({ prompt: "a chest", image: photo, references: [photo, "not/a/path.png"], out_dir: join(dir, "out"), out: join(dir, "m", "chest.glb"), seed: 3 });
		expect(t.params).toEqual({ prompt: "a chest", image: { $in: "in-0/my_photo.png" }, references: [{ $in: "in-0/my_photo.png" }, "not/a/path.png"], out_dir: { $out: "o1" }, out: { $out: "o2/chest.glb" }, seed: 3 });
		expect(t.files).toEqual([{ name: "in-0/my_photo.png", data: Buffer.from("png").toString("base64") }]);
		expect(localPath("o1/image-3.png", t.outputs)).toBe(join(dir, "out", "image-3.png"));
		expect(localPath("o2/chest.glb", t.outputs)).toBe(join(dir, "m", "chest.glb"));
		expect(localPath("o9/x", t.outputs)).toBeNull();
		expect(untranslate({ images: [{ $out: "o1/image-3.png" }], mesh: { $out: "o2/chest.glb" }, seeds: [3] }, t.outputs)).toEqual({ images: [join(dir, "out", "image-3.png")], mesh: join(dir, "m", "chest.glb"), seeds: [3] });
		// What a worker shows besides its outputs (a contact sheet) has a scratch folder of the job's, and comes back to one here.
		const sheets = translate({ prompt: "a crate", out_dir: join(dir, "out") }, { scratch: true });
		expect(sheets.params).toEqual({ prompt: "a crate", out_dir: { $out: "o1" }, scratch_dir: { $out: "scratch" } });
		const sheet = localPath("scratch/tmpab12.jpg", sheets.outputs) as string;
		expect(sheet.startsWith(tmpdir())).toBe(true);
		expect(untranslate({ sheet: { $out: "scratch/tmpab12.jpg" } }, sheets.outputs)).toEqual({ sheet });
	});
});

describe("Game Studio as a client of Nexus's Model Runtime (N5 phase 6)", () => {
	it("sends a model's job to the runtime, says where it waits in the runtime's words, and puts what it made where it was asked", async () => {
		const door = await standIn();
		door.state.onSubmit = (job) => {
			door.update(job, { status: "deferred", waiting_for: "Deferred while a game is running (Steam). It carries on 2 minutes after the game closes" });
			setTimeout(() => door.finish(job, { "o1/image-7.png": "picture" }, { images: [{ $out: "o1/image-7.png" }], seeds: [7], model: "flux.2-klein-4b" }), 100);
		};
		const { gen, said } = await studio(door.path);
		const dir = tempDir();
		const reference = join(dir, "ref.png");
		writeFileSync(reference, "reference");
		const job = gen.submit("image", { prompt: "a chest", out_dir: join(dir, "out"), references: [reference], seed: 7 });
		const done = await gen.wait(job.id);
		expect(done).toMatchObject({ status: "done", result: { images: [join(dir, "out", "image-7.png")], seeds: [7] } });
		expect(readFileSync(join(dir, "out", "image-7.png"), "utf8")).toBe("picture");
		expect(said(job.id)).toContain("Deferred while a game is running (Steam). It carries on 2 minutes after the game closes");
		const sent = door.calls.find((c) => c.method === "jobs.submit")?.params as { job: { model: string; op: string; params: unknown }; files: { name: string; data: string }[] };
		expect(sent.job).toMatchObject({ model: "image.flux2-klein-4b", op: "image", params: { prompt: "a chest", out_dir: { $out: "o1" }, references: [{ $in: "in-0/ref.png" }], scratch_dir: { $out: "scratch" } } });
		expect(Buffer.from(sent.files[0].data, "base64").toString()).toBe("reference");
		expect(door.calls.some((c) => c.method === "jobs.forget")).toBe(true);
		// No worker of the studio's own was started, and the studio's status says where its models run.
		expect(gen.status().worker).toBeNull();
		expect(gen.status().runtime).toMatchObject({ connected: true, state: "online", local: false });
	});

	it("stops a job in the runtime when it is cancelled here, and fails one the runtime failed, in its words", async () => {
		const door = await standIn();
		const { gen } = await studio(door.path);
		const dir = tempDir();
		door.state.onSubmit = (job) => door.update(job, { status: "running" });
		const a = gen.submit("shape", { image: join(dir, "none.png"), out: join(dir, "a.glb") });
		await waitFor(() => door.jobs.size === 1);
		gen.cancel(a.id);
		expect((await gen.wait(a.id)).status).toBe("cancelled");
		expect(door.calls.some((c) => c.method === "jobs.cancel")).toBe(true);
		door.state.onSubmit = (job) => door.update(job, { status: "failed", error: "shape.hunyuan3d-2 needs 7.0 GB of GPU memory, and this card has 6.0 GB for models at most" });
		const b = await gen.wait(gen.submit("shape", { out: join(dir, "b.glb") }).id);
		expect(b).toMatchObject({ status: "failed", error: "shape.hunyuan3d-2 needs 7.0 GB of GPU memory, and this card has 6.0 GB for models at most" });
	});

	it("carries a job on when the runtime comes back mid-way (an update restarts it)", async () => {
		const door = await standIn();
		const { gen, runtime } = await studio(door.path);
		const dir = tempDir();
		let held: Held | undefined;
		door.state.onSubmit = (job) => {
			held = job;
			door.update(job, { status: "running" });
		};
		const job = gen.submit("shape", { out: join(dir, "a.glb") });
		await waitFor(() => held?.status === "running");
		door.kick();
		await waitFor(() => !runtime.connected);
		// Done while the studio was away: it asks where the job stands once it is back.
		door.finish(held as Held, { "o1/a.glb": "mesh" }, { mesh: { $out: "o1/a.glb" } });
		expect(await gen.wait(job.id)).toMatchObject({ status: "done", result: { mesh: join(dir, "a.glb") } });
		expect(readFileSync(join(dir, "a.glb"), "utf8")).toBe("mesh");
	});

	it("runs its own workers when the runtime can't be reached, or doesn't run that model", async () => {
		const { gen } = await studio(null, { fake: true });
		const dir = tempDir();
		expect(await gen.wait(gen.submit("shape", { image: "x.png", out: join(dir, "a.glb") }).id)).toMatchObject({ status: "done" });
		expect(existsSync(join(dir, "a.glb"))).toBe(true);
		expect(gen.status().runtime).toMatchObject({ connected: false, socket: null });
		const door = await standIn([{ id: "image.flux2-klein-4b", ops: ["image"], gpu: "required", need_mb: 5000 }]);
		const other = await studio(door.path, { fake: true });
		expect((await other.gen.wait(other.gen.submit("shape", { image: "x.png", out: join(dir, "b.glb") }).id)).status).toBe("done");
		expect(door.calls.some((c) => c.method === "jobs.submit")).toBe(false);
		// Its own worker asked the runtime for the card first, and said which processes are its.
		expect(door.calls.find((c) => c.method === "lease.ask")?.params).toMatchObject({ model: "shape.hunyuan3d-2", exclusive: true, mb: 7168 });
		await waitFor(() => door.calls.some((c) => c.method === "lease.pids"));
	});

	it("its own worker under the runtime's lease gives the card back after its job for a game, and at once for a reserve", async () => {
		const door = await standIn();
		const { gen, said } = await studio(door.path, { local: true, fake: true });
		const dir = tempDir();
		const workerOf = () => (gen as unknown as { worker: { alive: boolean } | null }).worker;
		// A game: the job in hand finishes, then the worker goes and the lease is given back.
		const a = gen.submit("shape", { image: "x.png", out: join(dir, "a.glb"), sleep: 0.5 });
		await waitFor(() => [...door.jobs.values()].some((j) => j.lease && j.status === "running") && workerOf() !== null);
		const lease = [...door.jobs.values()].find((j) => j.lease) as Held;
		door.say({ event: "lease.end", id: lease.id, now: false, why: "Deferred while a game is running (Steam)" });
		expect((await gen.wait(a.id)).status).toBe("done");
		await waitFor(() => workerOf() === null && lease.status === "done");
		// A reserve: the job in hand is stopped, queued again, and runs once the card is given again.
		const b = gen.submit("shape", { image: "x.png", out: join(dir, "b.glb"), sleep: 1 });
		await waitFor(() => [...door.jobs.values()].filter((j) => j.lease && j.status === "running").length === 1 && said(b.id).includes("Faking shape"));
		const second = [...door.jobs.values()].filter((j) => j.lease).at(-1) as Held;
		door.say({ event: "lease.end", id: second.id, now: true, why: "Deferred: the GPU is reserved for you" });
		await waitFor(() => said(b.id).includes("Stopped part-way: the GPU was reserved. It starts again from the beginning after"));
		expect((await gen.wait(b.id)).status).toBe("done");
		expect([...door.jobs.values()].filter((j) => j.lease).length).toBe(3);
	});
});
