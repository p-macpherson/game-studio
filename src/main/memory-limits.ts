// The main process's side of the memory limits (`src/shared/memory-limits.ts`): whether systemd scopes can be used
// here, the total on `gamestudio.slice`, and running one of the studio's own jobs (Blender) in a scope.
import { execFile } from "node:child_process";
import { type CommandScope, type MemoryLimitSettings, STUDIO_SLICE, scopeArgs, sliceProperties } from "../shared/memory-limits";

function run(cmd: string, args: string[], timeoutMs = 5000): Promise<{ ok: boolean; out: string }> {
	return new Promise((resolve) =>
		execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}`.trim() })),
	);
}

let available: Promise<boolean> | undefined;

/**
 * Whether commands can run in scopes of their own: Linux with a systemd user manager this process can reach (not
 * GAME_STUDIO_MEMORY_LIMITS=off). Asked once: it starts and ends one empty scope.
 */
export function scopesAvailable(): Promise<boolean> {
	if (process.env.GAME_STUDIO_MEMORY_LIMITS === "off" || process.platform !== "linux") return Promise.resolve(false);
	available ??= run("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--", "true"]).then((r) => r.ok);
	return available;
}

/** Puts the total (or no limit, when they're off) on the slice everything the studio runs under a limit goes in. */
export async function applySliceLimits(limits: MemoryLimitSettings): Promise<void> {
	if (!(await scopesAvailable())) return;
	const r = await run("systemctl", ["--user", "set-property", "--runtime", STUDIO_SLICE, ...sliceProperties(limits)]);
	if (!r.ok) console.error(`memory limits: couldn't set ${STUDIO_SLICE}'s limits: ${r.out}`);
}

/** `[command, args]` that run `cmd args` in a scope of its own (`unit`), or as they are with no scope. */
export function scoped(cmd: string, args: string[], scope: CommandScope | null, unit: string): [string, string[]] {
	return scope ? ["systemd-run", [...scopeArgs(scope, unit), "--", cmd, ...args]] : [cmd, args];
}

/**
 * Whether a scope's command was killed for going over its memory limit (the user journal's "The kernel OOM killer killed some processes in this unit"). systemd
 * writes that line a moment after the process dies: looked for a few times over a second.
 */
export async function wasOomKilled(unit: string): Promise<boolean> {
	for (let i = 0; i < 10; i++) {
		const r = await run("journalctl", ["--user", "-q", "-o", "cat", "-u", `${unit}.scope`]);
		if (r.out.includes("OOM killer killed")) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return false;
}
