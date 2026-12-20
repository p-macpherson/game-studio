import { execFile } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CommandScope, MEMORY_DEFAULTS, memoryLimits, oomNote, scopedShellCommand, scopeUnit, sliceProperties } from "../shared/memory-limits";
import { GenService } from "./gen";
import { scopesAvailable } from "./memory-limits";
import { tempDir } from "./test-helpers";

// A slice of the tests' own, not the running studio's.
const scope: CommandScope = { slice: "gamestudiotest.slice", maxGB: 0.125, totalGB: 1 };
const EAT_300MB = "import os; b = bytearray(os.urandom(1024 * 1024)) * 300; print(len(b))";

function bash(script: string): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) =>
		execFile("bash", ["-c", script], (err, stdout, stderr) => resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr })),
	);
}

describe("memoryLimits", () => {
	it("fills in the defaults and keeps a command's limit within the total", () => {
		expect(memoryLimits()).toEqual(MEMORY_DEFAULTS);
		expect(memoryLimits({ perCommandGB: 20, totalGB: 12 })).toEqual({ enabled: true, perCommandGB: 12, totalGB: 12 });
		expect(memoryLimits({ perCommandGB: -1, totalGB: Number.NaN })).toEqual(MEMORY_DEFAULTS);
		expect(memoryLimits({ enabled: false }).enabled).toBe(false);
	});

	it("puts the total on the slice, or lifts it when the limits are off", () => {
		expect(sliceProperties(memoryLimits({ totalGB: 16 }))).toEqual(["MemoryHigh=14746M", "MemoryMax=16384M", "MemorySwapMax=0"]);
		expect(sliceProperties(memoryLimits({ enabled: false }))).toEqual(["MemoryHigh=infinity", "MemoryMax=infinity", "MemorySwapMax=infinity"]);
	});

	it("names units systemd accepts", () => {
		expect(scopeUnit("20261221-015145-301a")).toMatch(/^gamestudio-20261221-015145-301a-[a-z0-9]+-[a-z0-9]+$/);
		expect(scopeUnit("blender finalize/x")).toMatch(/^gamestudio-blender_finalize_x-/);
	});
});

// These start real systemd scopes, so they need a systemd user session (skipped without one, e.g. in a container).
describe.runIf(await scopesAvailable())("commands in a scope", () => {
	it("runs an agent's command exactly as written, in a scope of its own, with its exit code", async () => {
		const unit = scopeUnit("test");
		const command = `X='it''s'; echo "$X \${HOME} $$ $(echo sub)" | tr -d '\\n'; echo; cat /proc/self/cgroup; exit 3`;
		const r = await bash(scopedShellCommand(command, scope, unit));
		expect(r.code).toBe(3);
		const [first, cgroup] = r.stdout.split("\n");
		// systemd-run would have expanded $HOME and $$ itself without --expand-environment=no
		expect(first).toMatch(new RegExp(`^its ${process.env.HOME} \\d+ sub$`));
		expect(cgroup).toContain(`/gamestudiotest.slice/${unit}.scope`);
	});

	it("kills a command over its limit by itself, and tells the agent why", async () => {
		const r = await bash(`${scopedShellCommand(`python3 -c '${EAT_300MB}'`, scope, scopeUnit("test"))}`);
		expect(r.code).toBe(137);
		expect(r.stderr).toContain(oomNote(scope));
		// An ordinary kill isn't called a memory problem.
		const killed = await bash(scopedShellCommand("kill -9 $$", scope, scopeUnit("test")));
		expect(killed.code).toBe(137);
		expect(killed.stderr).not.toContain("memory limit");
	});

	it("fails a Blender job that goes over its limit with the reason", async () => {
		const dir = tempDir();
		const blender = join(dir, "blender");
		writeFileSync(blender, `#!/usr/bin/env python3\n${EAT_300MB}\n`);
		chmodSync(blender, 0o755);
		const gen = new GenService({ root: dir, codeDir: join(process.cwd(), "gen"), emit: () => {}, fake: true, blender, jobScope: () => scope });
		try {
			const job = await gen.wait(gen.submit("finalize", { glb: join(dir, "in.glb"), out: join(dir, "out") }).id);
			expect(job.status).toBe("failed");
			expect(job.error).toContain("The Blender job was stopped by the studio: it went over its memory limit");
		} finally {
			await gen.dispose();
		}
	});
});
