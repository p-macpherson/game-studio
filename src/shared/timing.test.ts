import { describe, expect, it } from "vitest";
import { clockTime, duration, fullTime, spanOf, workTiming, workTooltip } from "./timing";

const at = (h: number, m: number, s: number, day = 21) => new Date(2026, 11, day, h, m, s).getTime();

describe("spanOf", () => {
	it("reads an assistant step as its request's start plus how long the response took", () => {
		expect(spanOf({ role: "assistant", timestamp: 1000, durationMs: 4800 })).toEqual({ start: 1000, end: 5800 });
		expect(spanOf({ role: "assistant", timestamp: 1000 })).toEqual({ start: 1000, end: undefined });
	});
	it("reads a tool's result as its end, and works out when the tool started", () => {
		expect(spanOf({ role: "toolResult", timestamp: 9000, durationMs: 2000 })).toEqual({ start: 7000, end: 9000 });
		expect(spanOf({ role: "toolResult", timestamp: 9000 })).toEqual({ start: undefined, end: 9000 });
	});
	it("reads a person's message as a moment, and a message with no time as nothing", () => {
		expect(spanOf({ role: "user", timestamp: 1000 })).toEqual({ start: 1000, end: 1000 });
		expect(spanOf({ role: "user" })).toEqual({});
	});
});

describe("clockTime and fullTime", () => {
	it("shows the time of day today, and the date too on another day", () => {
		expect(clockTime(at(14, 5, 32), at(20, 0, 0))).toBe("14:05:32");
		expect(clockTime(at(9, 3, 7, 20), at(1, 0, 0))).toBe("20 Dec 09:03:07");
		expect(fullTime(at(14, 5, 32))).toBe("Mon 21 Dec 2026, 14:05:32");
	});
});

describe("duration", () => {
	it("says tenths under ten seconds, then seconds, minutes and hours", () => {
		expect(duration(0)).toBe("0.0 s");
		expect(duration(420)).toBe("0.4 s");
		expect(duration(4820)).toBe("4.8 s");
		expect(duration(48_400)).toBe("48 s");
		expect(duration(185_000)).toBe("3 min 5 s");
		expect(duration(180_000)).toBe("3 min");
		expect(duration(3_720_000)).toBe("1 h 2 min");
		expect(duration(7_200_000)).toBe("2 h");
		expect(duration(-5)).toBe("0.0 s");
	});
});

describe("workTiming", () => {
	const call = (id: string, name: string) => ({ id, name, summary: `${name} ${id}` });
	it("spans from the first step's request to the last result, and splits model time from tool time", () => {
		const steps = [
			{ message: { role: "assistant", timestamp: 1000, durationMs: 2000 }, calls: [call("a", "bash"), call("b", "read")] },
			{ message: { role: "assistant", timestamp: 20_000, durationMs: 3000 }, calls: [call("c", "bash")] },
		];
		const results = new Map([
			["a", { role: "toolResult", timestamp: 15_000, durationMs: 12_000 }],
			["b", { role: "toolResult", timestamp: 4000, durationMs: 1000 }],
			["c", { role: "toolResult", timestamp: 40_000, durationMs: 17_000 }],
		]);
		const t = workTiming(steps, results);
		expect(t).toMatchObject({ start: 1000, end: 40_000, modelMs: 5000, toolMs: 30_000, steps: 2, calls: 3 });
		expect(t.slowest.map((s) => s.summary)).toEqual(["bash c", "bash a", "read b"]);
		const tip = workTooltip(t);
		expect(tip).toContain("Model: 5.0 s thinking and writing over 2 steps");
		expect(tip).toContain("Tools: 30 s over 3 calls");
		expect(tip).toContain("17 s  bash c");
	});
	it("doesn't count the wait for a person's answer as tool time, and copes with old records", () => {
		const steps = [{ message: { role: "assistant", timestamp: 1000 }, calls: [call("q", "ask_user"), call("r", "read")] }];
		const results = new Map([
			["q", { role: "toolResult", timestamp: 600_000, durationMs: 599_000 }],
			["r", { role: "toolResult", timestamp: 2000 }],
		]);
		const t = workTiming(steps, results);
		expect(t).toMatchObject({ start: 1000, end: 600_000, modelMs: 0, toolMs: 0, calls: 2, slowest: [] });
		expect(workTooltip(t)).not.toContain("Tools:");
	});
});
