// Memory limits for what agents and the studio's jobs run (2026-12-21). Every agent shell command, and every Blender
// job, runs in a systemd scope of its own with a memory limit, inside `gamestudio.slice`, which has a limit for all of
// them together. A command over its limit is killed by itself; the studio carries on. Before this a 21 GB Blender script
// beside a model job ran the machine out of memory, and the kernel's kill took the whole studio down with it (KDE starts
// it as a unit with OOMPolicy=stop).

/** Settings → General → Memory. */
export interface MemoryLimitSettings {
	enabled: boolean;
	/** The most one command (or Blender job) may use, in GB. */
	perCommandGB: number;
	/** The most everything agents and the studio's jobs run may use together, in GB. */
	totalGB: number;
}

export const MEMORY_DEFAULTS: MemoryLimitSettings = { enabled: true, perCommandGB: 8, totalGB: 16 };

/** The settings with defaults filled in and kept sensible: a command's limit is never above the total. */
export function memoryLimits(s?: Partial<MemoryLimitSettings>): MemoryLimitSettings {
	const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback);
	const totalGB = Math.min(1024, Math.max(1, num(s?.totalGB, MEMORY_DEFAULTS.totalGB)));
	const perCommandGB = Math.min(totalGB, Math.max(0.5, num(s?.perCommandGB, MEMORY_DEFAULTS.perCommandGB)));
	return { enabled: s?.enabled !== false, perCommandGB, totalGB };
}

/** Everything the studio starts under a limit: agents' commands and the studio's own jobs, each in a slice inside it. */
export const STUDIO_SLICE = "gamestudio.slice";
/** A `-` in a slice's name nests it: these two sit inside STUDIO_SLICE. */
export const AGENTS_SLICE = "gamestudio-agents.slice";
export const JOBS_SLICE = "gamestudio-jobs.slice";

/**
 * No swap on top of the limits, so a limit means what it says (with swap allowed, a 300 MB job under a 128 MB limit
 * just swapped). Agents' commands are short-lived, and swap is usually full here anyway.
 */
const SWAP = "MemorySwapMax=0";

/** How one command is run: in which slice, with what limit. */
export interface CommandScope {
	slice: string;
	maxGB: number;
	totalGB: number;
}

export function commandScope(limits: MemoryLimitSettings, slice: string): CommandScope | null {
	return limits.enabled ? { slice, maxGB: limits.perCommandGB, totalGB: limits.totalGB } : null;
}

const mb = (gb: number) => `${Math.round(gb * 1024)}M`;

/** The properties `systemctl --user set-property --runtime gamestudio.slice` gets: the total, or none when off. */
export function sliceProperties(limits: MemoryLimitSettings): string[] {
	if (!limits.enabled) return ["MemoryHigh=infinity", "MemoryMax=infinity", "MemorySwapMax=infinity"];
	// Past MemoryHigh the kernel reclaims hard from the slice, slowing it, before MemoryMax has to kill anything.
	return [`MemoryHigh=${mb(limits.totalGB * 0.9)}`, `MemoryMax=${mb(limits.totalGB)}`, SWAP];
}

/**
 * `systemd-run` arguments that run a command in a scope of its own (`unit`), killed alone if it goes over its limit.
 * The command runs in place of systemd-run (same pid and process group), so killing it, or its group, still works.
 * `--expand-environment=no`: otherwise systemd-run expands `$VAR` and `$$` in the command itself.
 */
export function scopeArgs(scope: CommandScope, unit: string): string[] {
	return [
		"--user",
		"--scope",
		"--quiet",
		"--collect",
		"--expand-environment=no",
		`--unit=${unit}`,
		`--slice=${scope.slice}`,
		"-p",
		`MemoryMax=${mb(scope.maxGB)}`,
		"-p",
		SWAP,
		"-p",
		"OOMPolicy=continue",
	];
}

/** A unit name systemd accepts, unique enough: `gamestudio-<what>-<time>-<random>`. */
export function scopeUnit(what: string): string {
	const safe = what.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 60);
	return `gamestudio-${safe}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Single-quotes a string for bash. */
export function shellQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** What the agent reads when a command went over its limit. */
export function oomNote(scope: CommandScope, what = "This command"): string {
	return (
		`${what} was stopped by the studio: it went over its memory limit (${scope.maxGB} GB for one command, ${scope.totalGB} GB for everything agents run together; ` +
		"Settings → General → Memory). Make it use less memory and run it again: smaller meshes, fewer subdivisions or samples, " +
		"one model or file at a time rather than all at once. Don't try to get round the limit: it keeps the computer from running out of memory."
	);
}

/**
 * An agent's shell command, run in a scope of its own. On exit 137 (SIGKILL) the scope's lines in the user journal say
 * whether it was the memory limit ("The kernel OOM killer killed some processes in this unit"; with --collect there's
 * no "Failed with result 'oom-kill'" line), and if so the agent is told so on stderr. The exit code is the command's own.
 * systemd writes that line a moment after the process dies, so it's looked for a few times over a second.
 */
export function scopedShellCommand(command: string, scope: CommandScope, unit: string): string {
	const note = shellQuote(`\n[studio] ${oomNote(scope)}`);
	return [
		`systemd-run ${scopeArgs(scope, unit).map(shellQuote).join(" ")} -- bash -c ${shellQuote(command)}`,
		"__studio_rc=$?",
		`if [ "$__studio_rc" -eq 137 ]; then for __studio_i in 1 2 3 4 5 6 7 8 9 10; do if journalctl --user -q -o cat -u ${shellQuote(`${unit}.scope`)} 2>/dev/null | grep -q "OOM killer killed"; then echo ${note} >&2; break; fi; sleep 0.1; done; fi`,
		'exit "$__studio_rc"',
	].join("\n");
}
