import { describe, expect, it } from "vitest";
import { headingAnchor, occurrenceBefore } from "./doc-anchors";

describe("doc anchors", () => {
	it("names headings as GitHub does, so links written for it work", () => {
		expect(headingAnchor("Decisions")).toBe("decisions");
		expect(headingAnchor("Starting bundle (Arena)")).toBe("starting-bundle-arena");
		expect(headingAnchor("Health and damage")).toBe("health-and-damage");
		expect(headingAnchor("Teams & colours")).toBe("teams--colours");
		expect(headingAnchor("Map editor: team objects")).toBe("map-editor-team-objects");
	});

	it("finds which shown match a search result's line holds, skipping frontmatter, link targets and comments", () => {
		const text = "---\nstatus: draft\nnote: dash\n---\n# Dash\n\nSee [Dash](Abilities.md#dash). <!-- dash -->\nDash twice: dash.\n";
		const { length } = "---\nstatus: draft\nnote: dash\n---\n";
		const body = text.slice(length);
		expect(occurrenceBefore(text, body, "dash", 5)).toBe(0); // the heading
		expect(occurrenceBefore(text, body, "DASH", 7)).toBe(1); // the heading
		expect(occurrenceBefore(text, body, "dash", 8)).toBe(2); // the heading and the link text, not its target or the comment
	});
});
