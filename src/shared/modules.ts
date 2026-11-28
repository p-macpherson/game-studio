/** The module contract: one studio section per part of the game. See the vault note "Modules". */

export interface ModuleInfo {
	id: string;
	name: string;
	icon: string;
	/** Folders in the project (repo-relative) holding this module's assets. */
	roots: string[];
	extensions: string[];
	/** Agent type used for "modify" and "new" sessions. */
	agentType: string;
	/** Singular noun for UI text, e.g. "doc". */
	noun: string;
	/** Paths containing any of these aren't assets (e.g. "/candidates/": generation records inside an asset's folder). */
	exclude?: string[];
	/** Roots (repo-relative) under which `<name>/<name>.<ext>` is a folder-shaped asset: one leaf named <name>. */
	folderAssets?: string[];
	/**
	 * Pictures this section also lists as assets of their own (`.png` for UI art a game's own tools made: no studio file
	 * beside it). One with a same-named asset file beside it (`coin.png` by `coin.json`) is part of that asset, not listed.
	 */
	imageFiles?: string[];
	/** Assets listed before the others at the top of the tree, in this order (the standard design docs). */
	first?: string[];
}

/** True if `path` (repo-relative) is one of this module's assets. */
export function moduleOwns(info: ModuleInfo, path: string): boolean {
	return (
		info.roots.some((r) => path.startsWith(`${r}/`)) &&
		[...info.extensions, ...(info.imageFiles ?? [])].some((e) => path.toLowerCase().endsWith(e)) &&
		!(info.exclude ?? []).some((x) => path.includes(x))
	);
}

/** True if `path` is one of the pictures a section lists beside its own files (`ModuleInfo.imageFiles`). */
export const isImageFile = (info: ModuleInfo, path: string) => (info.imageFiles ?? []).some((e) => path.toLowerCase().endsWith(e));

export interface AssetSummary {
	path: string;
	title: string;
	excerpt: string;
	/** A design doc's status (see shared/design-docs.ts). */
	status?: string;
	/** Exists in the project's main checkout. */
	inMain: boolean;
	updatedAt?: string;
	/** In a worktree: it added, changed or removed this asset (not in the game until the worktree is merged). */
	change?: "added" | "modified" | "deleted";
}

/** What moving or renaming an asset (or a folder of them) did. */
export interface MoveResult {
	/** Where it is now (an asset's path, or a folder). */
	to: string;
	/** How many files moved. */
	files: number;
	/** Files whose references to what moved were rewritten. */
	updated: string[];
	/** Game code or tests moved or changed: build and test before merging. */
	code: boolean;
}

export interface AssetSearchHit {
	path: string;
	line: number;
	text: string;
}
