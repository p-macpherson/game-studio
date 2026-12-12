// N5 phase 6, against a real Model Runtime: every model job the studio makes, through the runtime's door and back,
// and its own worker under the runtime's lease. Only when GAME_STUDIO_TEST_RUNTIME names a runtime's socket, one whose
// workers are this studio's own fake worker (Nexus: `NEXUS_MODELS=studio-fake pnpm dev`, which prints the socket, or
// nexus-host with NEXUS_MODELS_FAKE=studio:<this checkout>/gen/workers/fake_worker.py). No GPU, no model.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GenJobKind } from "../shared/gen";
import { GenService } from "./gen";
import { GpuGuard } from "./gpu-guard";
import { RuntimeClient } from "./model-runtime";
import { tempDir, waitFor } from "./test-helpers";

const socket = process.env.GAME_STUDIO_TEST_RUNTIME;
const codeDir = resolve("gen");
const stops: (() => unknown)[] = [];
afterEach(async () => {
	for (const s of stops.splice(0).reverse()) await s();
});

async function studio(local = false) {
	const runtime = new RuntimeClient({ socket, retryMs: 100 });
	const root = tempDir();
	const gen = new GenService({ root, codeDir, emit: () => {}, fake: local, runtime, local, gpu: local ? new GpuGuard(root, async () => null, runtime) : undefined, gpuPollMs: 50 });
	stops.push(() => gen.dispose());
	expect(await runtime.ready(5000)).toBe(true);
	return { gen, runtime };
}

describe.skipIf(!socket)("Game Studio through a real Model Runtime (N5 phase 6)", () => {
	it("every model job goes there and back: its files in, its outputs where it asked, its result's paths here", async () => {
		const { gen, runtime } = await studio();
		expect(runtime.state?.families.map((f) => f.id)).toEqual(expect.arrayContaining(["image.flux2-klein-4b", "image-edit.surface", "shape.hunyuan3d-2", "rig.unirig", "sfx.stable-audio-3-small", "tts.qwen3-tts-voicedesign"]));
		const dir = tempDir();
		const run = async (kind: GenJobKind, params: Record<string, unknown>) => {
			const job = await gen.wait(gen.submit(kind, params).id);
			expect(job.status, `${kind}: ${job.error}`).toBe("done");
			return job.result as Record<string, unknown>;
		};
		const image = await run("image", { prompt: "a chest", out_dir: join(dir, "concepts"), name: "chest", count: 2, seed: 4 });
		expect(image.images).toEqual([join(dir, "concepts", "chest-4.png"), join(dir, "concepts", "chest-5.png")]);
		for (const f of image.images as string[]) expect(existsSync(f)).toBe(true);
		expect(gen.status().worker).toBeNull();
		const shape = await run("shape", { image: join(dir, "concepts", "chest-4.png"), out: join(dir, "model", "source", "shape.glb") });
		expect(shape.mesh).toBe(join(dir, "model", "source", "shape.glb"));
		const texture = await run("texture", { mesh: shape.mesh, image: join(dir, "concepts", "chest-4.png"), out: join(dir, "model", "source", "textured.glb") });
		expect(readFileSync(texture.mesh as string).length).toBeGreaterThan(0);
		const rig = await run("rig", { mesh: texture.mesh, out: join(dir, "model", "source", "rigged.glb") });
		expect(existsSync(rig.mesh as string)).toBe(true);
		const sound = await run("sound", { prompt: "a door creaks", seconds: 0.5, seeds: [1, 2], out_dir: join(dir, "sound", "takes"), name: "door" });
		expect((sound.takes as { path: string }[]).map((t) => t.path)).toEqual([join(dir, "sound", "takes", "door-1.wav"), join(dir, "sound", "takes", "door-2.wav")]);
		const voice = await run("voice", { text: "Hello there", instruct: "warm", seeds: [3], out_dir: join(dir, "voice", "takes"), name: "hello" });
		expect(existsSync((voice.takes as { path: string }[])[0].path)).toBe(true);
		const source = join(dir, "candidate.png");
		writeFileSync(source, readFileSync(join(codeDir, "workers/fixtures/concept.png")));
		const made = await run("surface_make", { source, out_dir: join(dir, "textures", "stone"), name: "stone" });
		expect(made.files).toEqual(["", "_normal", "_roughness"].map((s) => join(dir, "textures", "stone", `stone${s}.png`)));
		// The preview the worker made beside its outputs comes back too, to a temporary folder of the studio's.
		expect(existsSync(made.preview as string)).toBe(true);
		const cut = await run("ui_cut", { images: [source], out_dir: join(dir, "ui", "candidates"), kind: "button" });
		expect((cut.candidates as { file: string }[])[0].file).toBe(join(dir, "ui", "candidates", "candidate.png"));
	});

	it("its own worker takes the card as the runtime's lease, and gives it back when it stops", async () => {
		const { gen, runtime } = await studio(true);
		const dir = tempDir();
		const job = await gen.wait(gen.submit("shape", { image: "x.png", out: join(dir, "a.glb") }).id);
		expect(job.status).toBe("done");
		expect(existsSync(join(dir, "a.glb"))).toBe(true);
		expect(gen.status().worker?.family).toBe("hunyuan3d");
		const leases = (await runtime.call("jobs.list")).jobs as { lease?: true; status: string }[];
		expect(leases.filter((j) => j.lease).map((j) => j.status)).toEqual(["running"]);
		await gen.dispose();
		await waitFor(() => !runtime.connected);
	});
});
