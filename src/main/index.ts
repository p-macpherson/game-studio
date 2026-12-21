import { existsSync, type FSWatcher, readFileSync, watch } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Menu, powerSaveBlocker, shell } from "electron";
import { KeepAwake, isWorking } from "./keep-awake";
import { quitWarning } from "./quit-warning";
import { leafName } from "../shared/asset-names";
import { EditHistory } from "./edit-history";
import type { StudioApi, StudioEvent, StudioMethod } from "../shared/ipc";
import { REMOTE_DEFAULT_PORT, type NewSessionRequest, type ProjectInfo, type RemoteStatus, type Target } from "../shared/types";
import { agentTypeCache } from "./agent-types";
import { withModelSettings } from "../shared/agent-models";
import { AssetService, MODULES, safeJoin } from "./assets";
import * as g from "./git";
import { utilityHostLink } from "./host-link";
import { applySliceLimits, scopesAvailable } from "./memory-limits";
import { AGENTS_SLICE, commandScope, JOBS_SLICE, memoryLimits } from "../shared/memory-limits";
import { createProject, forkProject, readProject, publishProject } from "./project";
import { GenService, soundfontPath } from "./gen";
import { RuntimeClient } from "./model-runtime";
import { assetRequests, moveStep } from "./asset-move";
import { designDocRequests } from "./design-docs";
import { workerAudio } from "./audio-runner";
import { modelRequests, ModelPipeline } from "./models";
import { MusicPipeline, musicRequests } from "./music";
import { sceneRequests } from "./scenes";
import { SoundPipeline, soundRequests, soundUsages } from "./sounds";
import { VoicePipeline, voiceRequests } from "./voices";
import { studioRequests } from "./studio-requests";
import { ImagePipeline, imageRequests } from "./images";
import { TexturePipeline, textureRequests } from "./textures";
import { effectRequests, ParticleTexturePipeline } from "./effects";
import { ReleaseService, releaseRequests } from "./release-service";
import { UpdateService } from "./updates";
import { openInStudioRequests } from "./open-in-studio";
import { gatherSessionAssets } from "./session-assets";
import { gatherReview, reviewRequests, scenarioRequests } from "./review";
import { ReviewCheckService } from "./review-checks";
import { StyleCheckService } from "./style-check";
import { STYLE_REVIEWER, checksMessage } from "../shared/review";
import { runInBrowser, serveFolder } from "./web-runner";
import { shaderRequests } from "./shaders";
import { UiArtPipeline, uiRequests } from "./ui";
import { texturePaths } from "../modules/textures/info";
import { RunService, type SceneView } from "./runner";
import { SessionService } from "./sessions";
import { SettingsStore, projectPath } from "./settings";
import { registerStudioFileScheme, serveStudioFiles } from "./studio-files";
import { type RemoteServer, startRemoteServer } from "./remote-server";
import { PlayBuildService } from "./play-builds";
import { openTerminal } from "./terminal";

// A separate user-data dir lets a second studio instance (tests, studio-engineer sessions) run alongside.
if (process.env.GAME_STUDIO_USER_DATA) app.setPath("userData", process.env.GAME_STUDIO_USER_DATA);
// Automated runs (the e2e, the updater's startup check) make no sound: the window's audio (music, sound previews) is
// muted, and every game the studio starts gets --no-audio (runArgs).
const MUTED = process.env.GAME_STUDIO_MUTE === "1" || process.env.GAME_STUDIO_STARTUP_CHECK === "1";
if (MUTED) {
	app.commandLine.appendSwitch("mute-audio");
	// And each page's own mute (the switch alone left Chromium's audio stream open): checkable with isAudioMuted().
	app.on("web-contents-created", (_e, contents) => contents.setAudioMuted(true));
}

registerStudioFileScheme();

const appRoot = app.getAppPath();
const piDir = join(app.getPath("userData"), "pi");
const settings = new SettingsStore(join(app.getPath("userData"), "settings.json"));
let project: ProjectInfo | null = null;
let win: BrowserWindow | null = null;

/** Holds the computer's sleep off while agents work (keep-awake.ts); `refreshAwake` re-reads whether any do. */
const awake = new KeepAwake({ start: () => powerSaveBlocker.start("prevent-app-suspension"), stop: (id) => powerSaveBlocker.stop(id) });
// While a game runs from Play & Test the screen doesn't dim: a gamepad isn't activity to the desktop, so it dimmed
// mid-play. A game in its own window also asks for itself (engines from 2026-11-28); this covers Run in studio (the game
// is hidden and streamed here) and games on older engines.
const screenAwake = new KeepAwake({ start: () => powerSaveBlocker.start("prevent-display-sleep"), stop: (id) => powerSaveBlocker.stop(id) });
let refreshAwake: (() => void) | undefined;
/** What to warn about before the window closes (sessions still in progress), once the sessions are loaded. */
let sessionsWarning: (() => ReturnType<typeof quitWarning>) | undefined;
/** Set when a close has been agreed to already. */
let closeUnasked = false;

/** The remote page's server while remote access is on (`remote-server.ts`). */
let remote: RemoteServer | undefined;

function emit(event: StudioEvent): void {
	win?.webContents.send("studio:event", event);
	remote?.broadcast(event);
	if (event.type === "sessions_changed") refreshAwake?.();
	if (event.type === "run_changed") screenAwake.update(event.run.state === "running");
	// Assets change when an agent's tool writes files in a worktree, or a session is merged/discarded.
	if ((event.type === "session_event" && (event.event.type === "tool_execution_end" || event.event.type === "agent_settled")) || event.type === "sessions_changed") {
		assetsChanged();
	}
}

let assetsTimer: NodeJS.Timeout | undefined;
function assetsChanged(): void {
	clearTimeout(assetsTimer);
	assetsTimer = setTimeout(() => {
		win?.webContents.send("studio:event", { type: "assets_changed" } satisfies StudioEvent);
		remote?.broadcast({ type: "assets_changed" });
	}, 250);
}

/** Watches every module's asset folders in the open project's main checkout. */
let watchers: FSWatcher[] = [];
function watchProject(path: string | undefined): void {
	for (const w of watchers) w.close();
	watchers = [];
	if (!path) return;
	for (const root of MODULES.flatMap((m) => m.info.roots)) {
		const dir = join(path, root);
		if (existsSync(dir)) watchers.push(watch(dir, { recursive: true }, assetsChanged));
	}
}

async function main(): Promise<void> {
	await app.whenReady();
	// Sub-agents run side by side in the one session host, each maybe with a codemode script (Pi's default is 2 workers).
	const host = await utilityHostLink(piDir, { PI_CODEMODE_MAX_WORKERS: "8", ...(process.env.GAME_STUDIO_FAUX === "1" ? { GAME_STUDIO_FAUX: "1" } : {}) });
	// Memory limits (Settings → General → Memory, `memory-limits.ts`): every agent shell command and Blender job in a
	// systemd scope of its own, all inside a slice with a total, so a runaway one is killed alone and the studio carries on.
	const scopes = await scopesAvailable();
	const memory = () => memoryLimits(settings.get().memoryLimits);
	const applyMemoryLimits = async () => {
		if (!scopes) return;
		await applySliceLimits(memory());
		await host.call("setCommandScope", commandScope(memory(), AGENTS_SLICE)).catch((err: Error) => console.error(`memory limits: ${err.message}`));
	};
	void applyMemoryLimits();
	host.onRestart(() => void applyMemoryLimits()); // a new host starts with none
	const cachedAgentTypes = agentTypeCache(join(appRoot, "agent-types"));
	const agentTypes = () => withModelSettings(cachedAgentTypes(project?.path), settings.get().agentModels);
	const genRoot = process.env.GAME_STUDIO_GEN ?? join(app.getPath("home"), ".local/share/game-studio/gen");
	const fakeGen = process.env.GAME_STUDIO_GEN_FAKE === "1";
	// Nexus's Model Runtime (N5 phase 6): models' jobs go there while it can be reached. With the fake workers (tests,
	// the e2e) only one named by GAME_STUDIO_RUNTIME (a test's own), never the stable install's.
	const runtime = fakeGen && !process.env.GAME_STUDIO_RUNTIME ? null : new RuntimeClient();
	const gen = new GenService({
		root: genRoot,
		codeDir: join(appRoot, "gen"),
		emit,
		fake: fakeGen,
		runtime,
		local: process.env.GAME_STUDIO_GEN_LOCAL === "1",
		jobScope: () => (scopes ? commandScope(memory(), JOBS_SLICE) : null),
	});
	const pipeline = new ModelPipeline(gen);
	// Decoding, mixing and encoding whole pieces happens in a worker thread, not on this one (the UI's and the game view's).
	const audio = workerAudio(join(import.meta.dirname, "audio-worker.js"));
	const music = new MusicPipeline({ soundfont: () => soundfontPath(genRoot), audio });
	const sounds = new SoundPipeline({ gen, audio });
	const voices = new VoicePipeline({ gen, audio });
	const textures = new TexturePipeline(gen);
	const uiArt = new UiArtPipeline(gen);
	const imagePipeline = new ImagePipeline(gen);
	// Every part of the studio brings its own requests: a new section adds a line here.
	const moduleInfos = MODULES.map((m) => m.info);
	const particles = new ParticleTexturePipeline(gen);
	const requests = studioRequests(
		gen,
		modelRequests(pipeline, (sessionId, name) => previewModel(sessionId, name)),
		musicRequests(music),
		soundRequests(sounds),
		voiceRequests(voices),
		textureRequests(textures),
		imageRequests(imagePipeline),
		sceneRequests((sessionId, p) => runner.previewScene(sessionId, String(p.scene), p.views as SceneView[] | undefined)),
		uiRequests(uiArt, (sessionId, p) => runner.previewUi(sessionId, p.screen, p.values)),
		shaderRequests({ check: (sessionId, name) => runner.checkShader(sessionId, name), preview: (sessionId, p) => runner.previewShader(sessionId, p) }),
		effectRequests(particles, (sessionId, p) => runner.previewEffect(sessionId, p)),
		assetRequests(moduleInfos),
		designDocRequests(),
		reviewRequests((sessionId, p) => runner.captureClip(sessionId, p)),
		scenarioRequests(),
		releaseRequests(() => release, () => project?.name ?? "Game"),
		openInStudioRequests(moduleInfos, (id, path) => sessions.adoptLinkedAsset(id, path)),
	);
	const sessions = new SessionService({
		host,
		settings: () => settings.get(),
		projectPath: () => project?.path ?? null,
		agentTypes,
		skillsDir: join(appRoot, "skills"),
		emit,
		idleTimeoutMs: 10 * 60_000,
		studioRequest: requests.studioRequest,
		cancelStudioRequest: requests.cancelStudioRequest,
		// Only the game has a build and tests the studio knows how to run.
		reviewRequested: (s) => {
			if (s.target !== "project" || s.worktree !== "active") return;
			void checks
				.request(s.worktreeId)
				.then(async () => {
					// Work that doesn't build or pass its tests goes back to its agent before it reaches the person (once).
					const failed = checksMessage(checks.get(s.worktreeId) ?? { worktreeId: s.worktreeId, state: "running", commit: "", startedAt: "", tests: [] });
					if (failed && (await sessions.bounceReview(s.id, failed))) emit({ type: "review_checks", worktreeId: s.worktreeId });
				})
				.catch((err) => console.error("review checks failed:", err));
		},
	});

	sessionsWarning = () => quitWarning(sessions.list());
	refreshAwake = () => awake.update(settings.get().keepAwake !== false && sessions.list().some(isWorking));
	const runner = new RunService({ projectPath: () => project?.path ?? null, sessions, emit });
	const checks = new ReviewCheckService({
		head: async (id) => (await g.revParse(sessions.checkoutPath(id), "HEAD")).trim(),
		compile: (id) => runner.compileForChecks(id),
		tests: (id) => runner.tests(id),
		test: (id, script) => runner.checkTest(id, script),
		// Side by side against one build: 88 scripts took 2.6 min instead of 9 (4 at a time; 8 was no faster).
		parallel: 4,
		changed: (worktreeId) => emit({ type: "review_checks", worktreeId }),
	});
	/** The main checkout (null or "main"), a worktree (by id), or a session's worktree (by session id). */
	const checkoutRoot = (checkout: string | null): string => {
		if (!checkout || checkout === "main") {
			if (!project) throw new Error("No project is open");
			return project.path;
		}
		return sessions.checkoutPath(checkout);
	};
	serveStudioFiles(checkoutRoot);

	// Remote access: started, stopped or moved to another port as its setting changes, one change at a time.
	let remoteStatus: RemoteStatus = { running: false, port: REMOTE_DEFAULT_PORT };
	let remoteTurn = Promise.resolve();
	const applyRemote = () =>
		(remoteTurn = remoteTurn.then(async () => {
			const want = settings.get().remoteAccess;
			const port = want?.port ?? REMOTE_DEFAULT_PORT;
			if (remote && (!want?.enabled || remoteStatus.port !== port)) {
				await remote.close();
				remote = undefined;
			}
			remoteStatus = { ...remoteStatus, running: false, port, error: undefined };
			if (!want?.enabled) return;
			if (remote) {
				remoteStatus.running = true;
				return;
			}
			try {
				remote = await startRemoteServer({
					port,
					dispatch: async (method, args) => (handlers[method] as (...a: unknown[]) => unknown)(...args),
					pageDir: join(import.meta.dirname, "../renderer"),
					fileOf: (checkout, path) => safeJoin(checkoutRoot(checkout), path),
					playDir: (checkout) => playBuilds.dirOf(checkout),
					logins: () => settings.get().remoteAccess?.logins ?? [],
					refused: (who) => (remoteStatus.lastRefused = { who, at: new Date().toISOString() }),
				});
				remoteStatus.running = true;
			} catch (err) {
				remoteStatus.error = err instanceof Error ? err.message : String(err);
			}
		}));
	const updates = new UpdateService(appRoot, emit);
	// A failed build is looked into by the Gameplay Engineer (the game's code, tests and build): in the build's worktree,
	// or from main in one of its own.
	const investigateBuild = async (checkout: string | null, title: string, prompt: string) =>
		(await sessions.create({ agentType: "gameplay-engineer", target: "project", prompt, title, ...(checkout ? { worktreeId: checkout } : { worktreeLabel: title }) } as NewSessionRequest)).id;
	const playBuilds = new PlayBuildService({
		dataDir: join(app.getPath("userData"), "play"),
		checkoutRoot,
		projectName: () => project?.name ?? "Game",
		engineRepo: () => settings.get().engineRepo,
		emit,
		investigate: investigateBuild,
	});
	/** Web builds a person has opened: each package folder stays served until the studio quits. */
	const webServers = new Map<string, string>();
	const release = new ReleaseService({
		browser: runInBrowser,
		openWeb: async (dir) => {
			if (!webServers.has(dir)) webServers.set(dir, (await serveFolder(dir)).url);
			await shell.openExternal(webServers.get(dir)!);
		},
		checkoutRoot,
		projectName: () => project?.name ?? "Game",
		engineRepo: () => settings.get().engineRepo,
		dataDir: app.getPath("userData"),
		emit,
		butler: process.env.GAME_STUDIO_BUTLER,
		appimagetool: process.env.GAME_STUDIO_APPIMAGETOOL,
		investigate: investigateBuild,
	});
	const assets = new AssetService(checkoutRoot, sessions);
	const style = new StyleCheckService({
		head: async (id) => (await g.revParse(sessions.checkoutPath(id), "HEAD")).trim(),
		items: async (id) => (await gatherReview(id, sessions, assets, checkoutRoot)).items,
		ask: (id, brief, started) => sessions.ask({ agentType: STYLE_REVIEWER, target: "project", model: "", worktreeId: id, prompt: brief, title: "Style check" }, (s) => started(s.id)),
		changed: (worktreeId) => emit({ type: "review_checks", worktreeId }),
	});
	/** A generation job queued or running for a worktree (a section's step, or one of its sessions' tools). */
	const generating = (w: { id: string; sessionIds: string[] }) =>
		gen.list().some((j) => (j.status === "queued" || j.status === "running") && !!j.sessionId && (j.sessionId === w.id || w.sessionIds.includes(j.sessionId)));
	// Undo/redo of people's manual edits, per worktree, in memory (snapshots under userData, cleared at each launch).
	const history = new EditHistory(join(app.getPath("userData"), "edit-history"));
	/** A model rendered by the game's engine (for the In engine tab and the agents' preview_model tool). */
	async function previewModel(checkout: string | null, name: string) {
		const manifest = pipeline.manifest({ cwd: checkoutRoot(checkout) }, name);
		if (!manifest?.stats) throw new Error(`"${name}" has no 3D model yet`);
		return runner.preview(checkout, `assets/models/${name}/${leafName(name)}.glb`, manifest.height ?? 1);
	}
	const repo = (target: Target) => sessions.repoFor(target);
	/** Leaves the open project for another (or none): its working sessions are interrupted first, to be resumed later. */
	const switchProject = async (info: ProjectInfo | null) => {
		if (project && info?.path !== project.path) await sessions.leaveProject();
		return setProject(info);
	};
	const setProject = (info: ProjectInfo | null) => {
		void runner.stop();
		project = info;
		if (info) settings.rememberProject(info.path);
		else settings.update({ lastProject: undefined });
		sessions.load();
		watchProject(info?.path);
		emit({ type: "project_changed" });
		return info;
	};
	/** The engine a checkout of the game pins (main's, or an open game worktree's branch) against the engine's latest. */
	const engineInfo = async (checkout?: string | null) => {
		if (!project) return null;
		const dir = checkout ? checkoutRoot(checkout) : project.path;
		if (!existsSync(join(dir, "engine/.git"))) return null;
		// A worktree: what its branch records (its folder may lag an update from main until it's next looked at).
		const pinned = checkout ? (await g.git(dir, ["rev-parse", "HEAD:engine"])).trim() : await g.revParse(join(dir, "engine"), "HEAD");
		const engineRepo = settings.get().engineRepo;
		const latest = await g.revParse(engineRepo, "main");
		const behind = Number((await g.git(engineRepo, ["rev-list", "--count", `${pinned}..${latest}`]).catch(() => "0")).trim());
		return { pinned, latest, behind };
	};

	const handlers: StudioApi = {
		"host.info": () => host.call("info"),

		"settings.get": async () => settings.get(),
		"remote.status": async () => remoteStatus,
		"play.status": async (checkout) => playBuilds.status(checkout),
		"play.build": async (checkout) => playBuilds.build(checkout),
		"play.investigate": (checkout) => playBuilds.investigate(checkout),
		"settings.update": async (patch) => {
			const next = settings.update(patch);
			refreshAwake?.();
			// Only the repos' places change which sessions there are.
			if (("engineRepo" in patch) || ("studioRepo" in patch) || ("worktreeRoot" in patch)) sessions.load();
			if ("remoteAccess" in patch) await applyRemote();
			if ("memoryLimits" in patch) await applyMemoryLimits();
			return next;
		},

		"studio.awake": async () => awake.active,
		"studio.memoryScopes": async () => scopes,
		"project.current": async () => project,
		"project.open": async (path) => {
			const dir = path ?? (await pickFolder("Open game project"));
			return dir ? switchProject(readProject(projectPath(dir))) : null;
		},
		"project.recent": async () =>
			settings.get().recentProjects.map((path) => {
				try {
					return { path, name: readProject(path).name, exists: true };
				} catch {
					// Moved, deleted, or no longer a project: still listed, so it can be taken off the list.
					return { path, name: basename(path), exists: false };
				}
			}),
		"project.forget": async (path) => {
			settings.forgetProject(path);
		},
		"project.create": async (path, name) => {
			const info = await createProject({ path: projectPath(path), name, templateDir: join(appRoot, "templates/game"), engineRepo: settings.get().engineRepo });
			await switchProject(info);
			return info;
		},
		"project.fork": async (path, name, open) => {
			if (!project) throw new Error("Open the project to fork first");
			const info = await forkProject({ source: project.path, path: projectPath(path), name, engineRepo: settings.get().engineRepo });
			if (open) await switchProject(info);
			else {
				// On the recent list, without becoming the project the studio reopens.
				settings.rememberProject(info.path);
				settings.rememberProject(project.path);
			}
			return info;
		},
		"project.close": async () => {
			await switchProject(null);
		},
		"dialog.pickFolder": (title) => pickFolder(title),

		// hasRemote only here (Source Control): status() runs for every worktree, often, and one more git call each
		// isn't free (and races a worktree being removed).
		"git.status": async (target) => ({ ...(await g.status(repo(target))), hasRemote: !!(await g.git(repo(target), ["remote"])).trim() }),
		"git.diff": async (target, path, staged) => {
			const args = staged ? ["diff", "--cached", "--", path] : ["diff", "--", path];
			const out = await g.git(repo(target), args);
			if (out || staged) return out;
			return g.git(repo(target), ["diff", "--no-index", "/dev/null", path]).catch((err: Error) => err.message.replace(/^git diff: /, ""));
		},
		"git.stage": async (target, paths) => {
			await g.stagePaths(repo(target), paths);
		},
		"git.unstage": async (target, paths) => {
			await g.git(repo(target), ["restore", "--staged", "--", ...paths]);
		},
		"git.discardFile": async (target, path) => {
			const st = await g.status(repo(target));
			const file = st.files.find((f) => f.path === path);
			if (file?.index === "?") await g.git(repo(target), ["clean", "-f", "--", path]);
			else await g.git(repo(target), ["restore", "--", path]);
		},
		"git.commit": async (target, message) => {
			await g.git(repo(target), ["commit", "-q", "-m", message]);
		},
		"git.log": (target, limit) => g.log(repo(target), limit),
		"git.push": (target) => g.git(repo(target), ["push"]),
		"git.pull": (target) => g.git(repo(target), ["pull", "--ff-only"]),
		"git.publish": (url) => publishProject(repo("project"), url),
		"git.engineInfo": engineInfo,
		"git.updateEngine": async (checkout) => {
			const info = await engineInfo(checkout);
			if (!project || !info) throw new Error("This project has no engine submodule");
			if (checkout) {
				await sessions.updateWorktreeEngine(checkout, info.latest);
				history.clear(checkout);
				return;
			}
			const engine = join(project.path, "engine");
			await g.git(engine, ["-c", "protocol.file.allow=always", "fetch", "-q", settings.get().engineRepo, "main"]);
			await g.git(engine, ["checkout", "-q", info.latest]);
			await g.commitPaths(project.path, ["engine"], `Update engine to ${info.latest.slice(0, 7)}`);
		},

		"accounts.providers": async () => host.call("providers"),
		"accounts.login": (loginId, provider, type) => host.call("login", loginId, provider, type),
		"accounts.answer": async (loginId, value) => host.call("loginAnswer", loginId, value),
		"accounts.logout": (provider) => host.call("logout", provider),
		"models.available": () => host.call("models"),

		"agentTypes.list": async () => agentTypes(),

		"modules.list": async () => MODULES.map((m) => m.info),
		"assets.list": (moduleId, checkout) => assets.list(moduleId, checkout ?? null),
		"assets.read": async (path, checkout) => assets.read(path, checkout ?? null),
		"assets.search": async (moduleId, query, checkout) => assets.search(moduleId, query, checkout ?? null),
		"assets.links": async (checkout) => assets.links(checkout ?? null),
		"assets.move": async (moduleId, checkout, from, to) => {
			const step = moveStep(moduleInfos, from, to);
			return history.record(checkout, checkoutRoot(checkout), step.label, step.scopes, async () => assets.move(moduleId, checkout, from, to));
		},

		"run.checkouts": async () => runner.checkouts(),
		"run.current": async () => runner.current(),
		"run.build": (sessionId) => runner.build(sessionId),
		"run.start": (sessionId, mode, options) => runner.start(sessionId, mode, options),
		"run.stop": () => runner.stop(),
		"run.call": (cmd, args, player) => runner.call(cmd, args, player),
		"run.stream": async (on) => runner.setStreaming(on),
		"run.tests": async (sessionId) => runner.tests(sessionId),
		"run.startAt": (sessionId, script) => runner.startAt(sessionId, script),
		"run.test": (sessionId, script) => runner.test(sessionId, script),
		"run.image": async (sessionId, path) => runner.image(sessionId, path),

		"gen.status": async () => gen.status(),
		"gen.jobs": async () => gen.list(),
		"gen.cancel": async (jobId) => gen.cancel(jobId),
		"gen.install": async () => gen.install(),
		// A section's step: a person's manual edit, recorded for undo (previews change nothing and aren't).
		"worktrees.run": (worktreeId, method, params) => {
			const cwd = checkoutRoot(worktreeId);
			const run = () => requests.studioRequest({ sessionId: worktreeId, requestId: `ui-${Date.now()}`, cwd, method, params, progress: () => {} });
			const step = requests.step(method, params);
			return step ? history.record(worktreeId, cwd, step.label, step.scopes, run) : run();
		},
		"worktrees.commits": (id) => sessions.worktreeCommits(id),
		"worktrees.diff": (id) => sessions.worktreeDiff(id),
		"release.info": async (checkout) => release.info(checkout),
		"release.build": (checkout, version, target) => release.build(checkout, version, target),
		"release.manifest": async (checkout, version) => release.manifest(checkout, version),
		"release.investigate": (checkout, version, target) => release.investigate(checkout, version, target),
		"release.deleteBuilds": async (checkout, version) => release.deleteBuilds(checkout, version),
		"release.run": async (checkout, version, target) => release.run(checkout, version, target),
		"release.reveal": async (checkout, version, target) => void (await shell.openPath(release.folder(checkout, version, target))),
		"release.publish": (checkout, version, target) => release.publish(checkout, version, target),
		"release.itchStatus": (checkout) => release.itchStatus(checkout),
		"updates.status": async () => updates.status(),
		"updates.check": () => updates.check(),
		"updates.prepare": () => updates.prepare(),
		// Closing the windows runs the usual shutdown (sessions, workers, the game) before the updater takes over.
		"updates.restart": async () =>
			updates.restart(() => {
				// The Updates panel has said which sessions stop: no second question.
				closeUnasked = true;
				BrowserWindow.getAllWindows().forEach((w) => w.close());
			}),
		"itch.hasKey": async () => release.hasItchKey(),
		"itch.setKey": async (key) => release.setItchKey(key),
		"worktrees.status": (id) => sessions.worktreeStatus(id),
		"worktrees.space": async () => {
			const open = sessions.listWorktrees().filter((w) => w.status === "active");
			return Promise.all(open.map(async (w) => ({ id: w.id, bytes: await sessions.worktreeBytes(w.id), blocker: await sessions.worktreeUnloadBlocker(w.id, generating(w)) })));
		},
		"worktrees.unload": async (id) => {
			const w = sessions.listWorktrees().find((x) => x.id === id);
			await sessions.unloadWorktree(id, !!w && generating(w));
			history.clear(id);
		},
		"worktrees.load": (id) => sessions.loadWorktree(id),
		"music.stems": async (checkout, name) =>
			Promise.all(
				(await music.stems({ cwd: checkoutRoot(checkout) }, name, join(app.getPath("userData"), "music-stems"))).map(async (s) => ({ track: s.track, ogg: new Uint8Array(readFileSync(s.file)) })),
			),
		"music.previewInstrument": async (instrument) => new Uint8Array(await music.preview(instrument, join(app.getPath("userData"), "music-previews"))),
		"worktrees.update": async (id) => {
			const r = await sessions.updateWorktree(id);
			history.clear(id); // the merge changed files under the manual-edit history
			return r;
		},
		"worktrees.abortUpdate": (id) => sessions.abortWorktreeUpdate(id),
		"worktrees.resolveConflicts": (id, model) => sessions.resolveWorktreeConflicts(id, model),
		"history.get": async (worktreeId) => ({ steps: history.steps(worktreeId), unsaved: await sessions.worktreeUnsaved(worktreeId) }),
		"history.undo": async (worktreeId) => history.undo(worktreeId, checkoutRoot(worktreeId)),
		"history.redo": async (worktreeId) => history.redo(worktreeId, checkoutRoot(worktreeId)),
		"worktrees.save": async (id, message) => {
			await sessions.saveWorktree(id, message);
			history.clear(id);
		},
		"worktrees.revert": async (id) => {
			await sessions.revertWorktree(id);
			history.clear(id);
		},
		"models3d.concepts": async (checkout, name) => pipeline.conceptImages({ cwd: checkoutRoot(checkout) }, name),
		"models3d.preview": (checkout, name) => previewModel(checkout, name),
		"textures.candidates": async (checkout, name) => {
			const dir = join(checkoutRoot(checkout), "assets/textures", name, "candidates");
			return Object.entries(textures.candidateRecords(checkoutRoot(checkout), name))
				.filter(([f]) => existsSync(join(dir, f)))
				.map(([f, r]) => ({ source: `candidates/${f}`, ...r }))
				.sort((a, b) => b.at.localeCompare(a.at) || a.source.localeCompare(b.source));
		},
		"effects.textureCandidates": async (checkout, name) =>
			Object.entries(particles.candidateRecords(checkoutRoot(checkout), name) as Record<string, { seed?: number }>).map(([file, r]) => ({ source: `candidates/${file}`, seed: r.seed })),
		"ui.artCandidates": async (checkout, name) =>
			Object.entries(uiArt.candidateRecords(checkoutRoot(checkout), name) as Record<string, { slice?: number[] }>).map(([file, r]) => ({ source: `candidates/${file}`, slice: r.slice ?? [] })),
		"textures.preview": async (checkout, name) => {
			const t = textures.read(checkoutRoot(checkout), name);
			return runner.previewTexture(checkout, texturePaths(name), t?.tile ?? 2);
		},
		"sounds.usages": async (checkout, name) => soundUsages(checkoutRoot(checkout), name),
		"voices.takes": async (checkout, name) => voices.takes(checkoutRoot(checkout), name),

		"gen.image": async (path) => {
			// Only images from generation outputs, the open project or session worktrees.
			const full = resolve(path);
			const allowed = [gen.status().root, project?.path, settings.get().worktreeRoot].filter((r): r is string => !!r).map((r) => resolve(r) + sep);
			if (!/\.(png|jpe?g|webp)$/i.test(full) || !allowed.some((r) => full.startsWith(r))) throw new Error(`Not a studio image: ${path}`);
			const mime = full.endsWith(".png") ? "image/png" : full.endsWith(".webp") ? "image/webp" : "image/jpeg";
			return `data:${mime};base64,${readFileSync(full).toString("base64")}`;
		},

		"sessions.list": async () => sessions.list(),
		"sessions.create": (req) => sessions.create(req),
		"sessions.messages": (id) => sessions.messages(id),
		"sessions.assets": (id) => gatherSessionAssets(id, sessions, assets, checkoutRoot),
		"sessions.send": (id, text, mode, images) => sessions.send(id, text, mode, images),
		"sessions.abort": (id) => sessions.abort(id),
		"sessions.queued": (id) => sessions.queued(id),
		"sessions.unqueue": (id, mode, index) => sessions.unqueue(id, mode, index),
		"sessions.setModel": (id, model) => sessions.setModel(id, model),
		"sessions.context": (id) => sessions.contextUsage(id),
		"sessions.compact": (id) => sessions.compact(id),
		"sessions.answer": (id, questionId, answer) => sessions.answer(id, questionId, answer),
		"sessions.diff": (id) => sessions.diff(id),
		"sessions.changedFiles": (id) => sessions.changedFiles(id),
		"worktrees.list": async () => sessions.listWorktrees(),
		"worktrees.create": (label) => sessions.createWorktree("project", label),
		"worktrees.rename": async (id, label) => sessions.renameWorktree(id, label),
		"worktrees.merge": async (id) => {
			await sessions.mergeWorktree(id);
			history.clear(id);
		},
		"worktrees.discard": async (id) => {
			await sessions.discardWorktree(id);
			history.clear(id);
		},
		"worktrees.changedFiles": (id) => sessions.worktreeChangedFiles(id),
		"worktrees.review": (id) => gatherReview(id, sessions, assets, checkoutRoot),
		"worktrees.style": async (id) => style.get(id),
		"worktrees.checkStyle": (id) => style.start(id),
		"worktrees.checks": async (id) => checks.get(id),
		"worktrees.runChecks": async (id) => void checks.request(id, true).catch((err) => console.error("review checks failed:", err)),
		"sessions.raw": async (id) => sessions.raw(id),
		"sessions.merge": async (id) => {
			const worktree = sessions.get(id).worktreeId;
			await sessions.merge(id);
			history.clear(worktree);
		},
		"sessions.discard": async (id) => {
			const worktree = sessions.get(id).worktreeId;
			await sessions.discard(id);
			history.clear(worktree);
		},
		"sessions.markDone": (id) => sessions.markDone(id),
		"sessions.resume": (id) => sessions.resume(id),
		"sessions.retry": (id) => sessions.retry(id),
		"sessions.archived": async () => sessions.listArchived(),
		"sessions.restore": (id) => sessions.restore(id),
		"sessions.openTerminal": async (id) => {
			const { cwd, sessionFile } = await sessions.releaseForTerminal(id);
			// Like the studio's own sessions, the CLI gets the codemode tool.
			openTerminal(cwd, [join(appRoot, "node_modules/.bin/pi"), "--session", sessionFile, "--tools", "+codemode"], { PI_CODING_AGENT_DIR: piDir });
		},
	};

	ipcMain.handle("studio:call", (_e, method: StudioMethod, args: unknown[]) =>
		(handlers[method] as (...a: unknown[]) => unknown)(...args),
	);

	const last = settings.get().lastProject;
	if (last && existsSync(join(last, ".studio/project.json"))) project = readProject(last);
	sessions.load();
	watchProject(project?.path);
	setMenu();
	createWindow();
	updates.start();
	void applyRemote();

	app.on("window-all-closed", () => {
		runner.dispose();
		updates.dispose();
		void remote?.close();
		sessions.dispose();
		audio.dispose();
		host.kill();
		// Model workers hold the GPU: wait (a few seconds at most) until they have really gone before quitting.
		void Promise.race([gen.dispose(), new Promise((r) => setTimeout(r, 6000))]).finally(() => app.quit());
	});
}

async function pickFolder(title: string): Promise<string | null> {
	const result = await dialog.showOpenDialog(win!, { title, properties: ["openDirectory", "createDirectory"] });
	return result.canceled ? null : result.filePaths[0];
}

/** Electron's default menu, except Undo/Redo: the page decides between text undo and the manual-edit history. */
function setMenu(): void {
	const send = (command: "undo" | "redo") => () => win?.webContents.send("studio:event", { type: "edit_command", command } satisfies StudioEvent);
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			{ role: "fileMenu" },
			{
				label: "Edit",
				submenu: [
					{ label: "Undo", accelerator: "CmdOrCtrl+Z", click: send("undo") },
					{ label: "Redo", accelerator: "CmdOrCtrl+Shift+Z", click: send("redo") },
					{ label: "Redo", accelerator: "CmdOrCtrl+Y", click: send("redo"), visible: false, acceleratorWorksWhenHidden: true },
					{ type: "separator" },
					{ role: "cut" },
					{ role: "copy" },
					{ role: "paste" },
					{ role: "selectAll" },
				],
			},
			{ role: "viewMenu" },
			{ role: "windowMenu" },
		]),
	);
}

/**
 * GAME_STUDIO_STARTUP_CHECK=1 (the updater's check of a new version, with a throwaway userData): open the window hidden,
 * wait for the page to draw its first screen, print "STARTUP OK" and exit, or "STARTUP FAILED: …" with exit code 1.
 */
const STARTUP_CHECK = process.env.GAME_STUDIO_STARTUP_CHECK === "1";

function startupCheck(w: BrowserWindow): void {
	const fail = (why: string) => {
		console.log(`STARTUP FAILED: ${why}`);
		app.exit(1);
	};
	const timer = setTimeout(() => fail("the window didn't finish loading within 60 s"), 60_000);
	// An uncaught exception in the page fails it; other console errors (a blocked resource, say) don't.
	w.webContents.on("console-message", (e) => {
		if (e.level === "error" && /^Uncaught\b/.test(e.message)) fail(`renderer error: ${e.message}`);
	});
	w.webContents.on("did-fail-load", (_e, _code, desc) => fail(`the page didn't load: ${desc}`));
	w.webContents.on("render-process-gone", (_e, d) => fail(`the renderer died: ${d.reason}`));
	w.webContents.on("did-finish-load", async () => {
		// Give React a moment to draw (and any startup error a moment to surface).
		await new Promise((r) => setTimeout(r, 2500));
		const drawn = await w.webContents.executeJavaScript('document.getElementById("root")?.childElementCount ?? 0').catch(() => 0);
		clearTimeout(timer);
		if (!drawn) return fail("the page loaded but drew nothing");
		console.log("STARTUP OK");
		app.exit(0);
	});
}

function createWindow(): void {
	win = new BrowserWindow({
		show: !STARTUP_CHECK,
		width: 1440,
		height: 900,
		title: project ? `${project.name} — Game Studio` : "Game Studio",
		backgroundColor: "#16181d",
		webPreferences: { preload: join(import.meta.dirname, "../preload/index.mjs"), sandbox: false },
	});
	win.webContents.setWindowOpenHandler(({ url }) => {
		void shell.openExternal(url);
		return { action: "deny" };
	});
	// Closing (the window's ✕, Quit, Ctrl+Q) while agents work interrupts them: ask first. Not in automated runs, and
	// not when the person has already been told (restarting to update).
	win.on("close", (e) => {
		if (closeUnasked || process.env.GAME_STUDIO_MUTE) return;
		const warning = sessionsWarning?.();
		if (!warning || !win) return;
		const choice = dialog.showMessageBoxSync(win, { type: "warning", title: "Game Studio", message: warning.message, detail: warning.detail, buttons: ["Keep working", "Quit anyway"], defaultId: 0, cancelId: 0, noLink: true });
		if (choice === 0) e.preventDefault();
	});
	// Shutdown carries on after the window has gone (window-all-closed waits for the model workers, and closing the
	// runtime's socket emits gen_changed): sending to a destroyed window throws "Object has been destroyed".
	win.on("closed", () => {
		win = null;
	});
	if (STARTUP_CHECK) startupCheck(win);
	if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
	else void win.loadFile(join(import.meta.dirname, "../renderer/index.html"));
}

app.on("browser-window-created", (_e, w) => w.on("page-title-updated", (ev) => ev.preventDefault()));
void main().catch((err) => {
	console.error(err);
	if (STARTUP_CHECK) console.log(`STARTUP FAILED: ${err instanceof Error ? err.message : String(err)}`);
	app.exit(1);
});

