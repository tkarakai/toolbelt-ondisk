// OnDisk: what's on your disks and USB drives, and reclaiming space safely. This wires the
// scanner, suggestion engine, review/apply and holding area to ToolBelt's screens.
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, InvalidInput, PERSON, type Context, type EventInfo, type Node, type PluginDefinition } from "@toolbelt/sdk";
import { applySteps } from "./apply";
import { expand, realEnv, type Env } from "./env";
import { emptyEntry, restoreEntry, type HoldEntry } from "./hold";
import { fullVolume, lines, safeOn, WORTH_A_LINE } from "./lines";
import type { Item, Step, Suggestion, TrendPoint } from "./model";
import { loadProfiles, type LoadedProfile } from "./profiles/registry";
import { profileProblems, type Profile } from "./profiles/schema";
import { sandboxEnv } from "./sandbox";
import { scan } from "./scan";
import { DEFAULT_SETTINGS, type Settings } from "./settings";
import { Store, type Activity } from "./store";
import { gb, removalStep, suggest } from "./suggest";
import * as ui from "./ui";
import { volumeOf } from "./volumes";

const DAY = 86_400_000;

export type PluginOptions = {
	/** Overrides for tests: the system and the data folder. */
	env?: Env;
	dir?: string;
};

export function createPlugin(options: PluginOptions = {}): PluginDefinition {
	let store: Store;
	let env: Env;
	let profiles: LoadedProfile[] = [];
	let suggestions: Suggestion[] = [];
	let job: ui.Job | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let cancelled = false;
	let lastPaint = 0;
	let history = false;
	let sandbox = false;
	const drafts = new Map<string, ui.ReviewDraft>();
	const importing = new Map<string, { path: string; error?: string }>();

	const state = (): ui.UIState => ({ data: store, suggestions, job, sandbox, now: Date.now(), home: env.home, profiles, history });
	const profileList = (): Profile[] => profiles.map((p) => p.profile);

	const recompute = (ctx: Context) => {
		suggestions = store.scan ? suggest({ scan: store.scan, settings: store.settings, decisions: store.decisions, now: Date.now(), profiles: profileList() }, env.home) : [];
		const count = suggestions.filter((x) => x.confidence === "safe" && x.bytes >= WORTH_A_LINE).length;
		ctx.badge(count || null);
		ctx.lines(lines(store.scan, suggestions));
	};

	const paint = (ctx: Context, force = false) => {
		const now = Date.now();
		if (!force && now - lastPaint < 400) return;
		lastPaint = now;
		ctx.invalidate();
	};

	const reloadProfiles = async () => {
		const r = await loadProfiles(store.profilesDir);
		profiles = r.profiles;
		return r.errors;
	};

	const startScan = async (ctx: Context, ledger = true) => {
		if (job) return;
		cancelled = false;
		job = { kind: "scan", text: "Starting", fraction: 0, at: Date.now() };
		paint(ctx, true);
		try {
			await reloadProfiles();
			const previous = store.scan;
			const result = await scan(env, {
				profilesDir: store.profilesDir,
				trusted: store.decisions.trusted,
				projectRoots: store.settings.projectRoots,
				catalogues: store.catalogues,
				ledger,
				progress: (text, fraction) => {
					if (job) job = { ...job, text, fraction: fraction ?? job.fraction };
					paint(ctx);
				},
			});
			if (cancelled) return;
			const { catalogues, ...rest } = result;
			if (!ledger && previous) rest.ledger = previous.ledger;
			store.scan = rest;
			store.catalogues = catalogues;
			if (ledger) store.addTrend(trendPoint(rest));
			store.save("scan", "catalogues", "trend");
			recompute(ctx);
		} catch (error) {
			console.error("scan failed:", error);
			ctx.toast(`Scan failed: ${(error as Error).message}`, "error");
		} finally {
			job = undefined;
			paint(ctx, true);
		}
	};

	const trendPoint = (r: { volumes: { mount: string; total: number; free: number }[]; ledger: { id: string; bytes: number }[] }): TrendPoint => ({
		day: new Date().toLocaleDateString("sv"),
		used: Object.fromEntries(r.volumes.map((v) => [v.mount, v.total - v.free])),
		owners: Object.fromEntries(r.ledger.map((e) => [e.id, e.bytes])),
	});

	const purgeExpired = async () => {
		const now = Date.now();
		const expired = store.hold.filter((e) => e.expires < now);
		if (!expired.length) return;
		for (const e of expired) await emptyEntry(e).catch((error) => console.error("purge:", error));
		store.hold = store.hold.filter((e) => !expired.includes(e));
		store.addActivity({ id: `purge-${now}`, at: now, by: "OnDisk", title: `Deleted ${expired.length} expired item${expired.length === 1 ? "" : "s"} from the holding area`, bytes: expired.reduce((t, e) => t + e.bytes, 0), results: expired.map((e) => ({ title: e.title, ok: true, message: "Deleted", bytes: e.bytes })) });
		store.save("hold", "activity");
	};

	const openReview = (instance: string, title: string, description: string, steps: Step[], checkAll = false) => {
		const unique = [...new Map(steps.map((s) => [s.id, s])).values()];
		drafts.set(instance, { title, description, steps: unique, checked: new Set(unique.filter((s) => checkAll || s.preselected).map((s) => s.id)) });
	};

	const itemById = (id: string): Item | undefined => store.scan?.items.find((i) => i.id === id);

	const runApply = async (ctx: Context, steps: Step[], by: string) => {
		cancelled = false;
		job = { kind: "apply", text: "Starting", fraction: 0, at: Date.now() };
		paint(ctx, true);
		const volumes = store.scan?.volumes ?? [];
		try {
			const results = await applySteps(
				{
					env,
					profiles: profileList(),
					mountOf: (p) => volumeOf(volumes, p)?.mount ?? "/",
					holdDays: store.settings.holdDays,
					by,
					cancelled: () => cancelled,
					progress: (text, fraction) => {
						job = { kind: "apply", text, fraction, at: job?.at ?? Date.now() };
						paint(ctx);
					},
				},
				steps,
			);
			const ok = results.filter((r) => r.ok);
			const freed = ok.reduce((t, r) => t + r.bytes, 0);
			for (const r of ok) {
				if (r.hold) store.hold.push(r.hold);
				for (const s of r.shared ?? []) store.decisions.shared[`${s.keep}|${s.dup}`] = s.bytes;
			}
			store.save("decisions");
			store.addActivity({ id: `apply-${Date.now()}`, at: Date.now(), by, title: `Applied ${ok.length} of ${results.length} step${results.length === 1 ? "" : "s"}`, bytes: freed, results: results.map(({ title, ok, message, bytes }) => ({ title, ok, message, bytes })) });
			store.save("hold", "activity");
			const skipped = results.length - ok.length;
			ctx.toast(`${freed ? `Freed ${gb(freed)}` : "Done"}${skipped ? ` · ${skipped} skipped (see Holding area → Activity)` : ""}`, skipped && !ok.length ? "error" : "success");
		} finally {
			job = undefined;
			paint(ctx, true);
		}
		await startScan(ctx, false);
	};

	const page = (s: ui.UIState, instance: string, children: Node[], extra: Partial<Extract<Node, { type: "page" }>> = {}): Node => {
		const draft = drafts.get(instance);
		return { type: "page", summary: ui.pageSummary(s), actions: ui.toolbar(s), children, ...extra, ...(draft ? { dialog: ui.reviewDialog(draft) } : {}) };
	};

	const record = (ctx: Context, row: string, field: string, from: string, to: string, revert: unknown) => ctx.recorded({ row, field, from, to, revert });

	const definition: PluginDefinition = {
		actions: ui.ACTIONS as unknown as PluginDefinition["actions"],
		forms: ui.FORMS as unknown as PluginDefinition["forms"],
		views: {
			"screen:models": { search: true, filters: { status: [], app: [] } },
		},
		history: { exclude: ["cache", "sandbox"] },

		async start(ctx) {
			const dir = options.dir ?? dataDir();
			sandbox = ctx.sandbox;
			env = options.env ?? (ctx.sandbox ? await sandboxEnv(join(dir, "sandbox"), ctx.mode === "active") : realEnv());
			store = new Store(dir).load();
			history = ctx.capabilities.has("ui.history");
			await reloadProfiles();
			recompute(ctx);
			if (ctx.mode !== "active") return;
			await purgeExpired();
			const due = () => store.settings.scanHours > 0 && (!store.scan || Date.now() - store.scan.at > store.settings.scanHours * 3_600_000);
			timer = setInterval(() => {
				void purgeExpired();
				if (due()) void startScan(ctx);
				else recompute(ctx);
			}, 3_600_000);
			if (due() || (sandbox && !store.scan)) void startScan(ctx);
		},

		prepare(reason) {
			if (job?.kind === "apply") return { ready: false, reason: "OnDisk is applying changes; try again when it's done." };
			void reason;
			cancelled = true;
			return { ready: true };
		},

		stop() {
			cancelled = true;
			if (timer) clearInterval(timer);
		},

		render: {
			"screen:overview": (_ctx, view) => page(state(), view.instance, ui.overview(state())),
			"screen:models": (_ctx, view) => {
				const s = state();
				const r = ui.models(s, view.search ?? "", view.filters?.status ?? [], view.filters?.app ?? []);
				const owners = r.filters.apps;
				return page(s, view.instance, r.nodes, {
					search: { placeholder: "Search models" },
					filters: [
						{ id: "status", label: "Status", icon: "filter", options: r.filters.status.map((k) => ({ value: k, label: ui.STATUS_LABELS[k] ?? k })), selected: [] },
						{ id: "app", label: "App", icon: "app-window", options: owners.map((o) => ({ value: o, label: profiles.find((p) => p.profile.id === o)?.profile.name ?? o })), selected: [] },
					],
				});
			},
			"screen:drives": (_ctx, view) => page(state(), view.instance, ui.drives(state())),
			"screen:developer": (_ctx, view) => page(state(), view.instance, ui.developer(state())),
			"screen:holding": (_ctx, view) => page(state(), view.instance, ui.holding(state())),
			"screen:apps": (_ctx, view) => {
				const s = state();
				const r = ui.apps(s, importing.get(view.instance));
				return { ...page(s, view.instance, r.nodes), actions: [{ id: "import-profile", label: "Import profile…", icon: "upload" }, ...ui.toolbar(s)], ...(r.dialog && !drafts.has(view.instance) ? { dialog: r.dialog } : {}) };
			},
			"screen:settings": (_ctx, view) => page(state(), view.instance, ui.settings(state())),
		},

		async onEvent(surface, name, payload, ctx, event: EventInfo) {
			const instance = event.instance;
			const rowId: string | undefined = payload?.rowId;
			const by = event.origin === "agent" ? `${event.agent ?? "An agent"} (you approved)` : "You";
			/** The held entries an event names: one row's actions send `rowId`, bulk actions `rowIds`. */
			const heldEntries = (p: any): HoldEntry[] => {
				const ids = new Set<string>(Array.isArray(p?.rowIds) ? p.rowIds : p?.rowId ? [p.rowId] : []);
				return store.hold.filter((e) => ids.has(e.id));
			};
			switch (name) {
				case "rescan":
					if (job) return false;
					void startScan(ctx);
					return;
				case "review-all": {
					const safe = suggestions.filter((x) => x.confidence === "safe");
					if (!safe.length) return false;
					openReview(instance, "Review suggestions", `${safe.length} safe suggestions.`, safe.flatMap((x) => x.steps));
					break;
				}
				case "review": {
					// A nearly full drive's line reviews the safe suggestions on that drive.
					const full = fullVolume(store.scan, rowId);
					if (full) {
						const shares = safeOn(store.scan!, suggestions, full.mount);
						if (!shares.length) return false;
						openReview(instance, `Free space on ${full.name}`, `${gb(full.free)} left. ${shares.length} safe suggestion${shares.length === 1 ? "" : "s"} on this drive.`, shares.flatMap((s) => s.steps));
						// From a line, the review opens on the screen that shows the row.
						if (surface === "lines") ctx.navigate("drives", { select: rowId });
						break;
					}
					const x = suggestions.find((s) => s.id === rowId);
					if (!x) return false;
					openReview(instance, x.title, x.why, x.steps);
					if (surface === "lines") ctx.navigate("overview", { select: x.id });
					break;
				}
				case "review-item": {
					const item = rowId ? itemById(rowId) : undefined;
					if (!item) return false;
					const existing = suggestions.flatMap((x) => x.steps).filter((st) => st.items.includes(item.id));
					const step = existing[0] ?? removalStep({ scan: store.scan!, settings: store.settings, decisions: store.decisions, now: Date.now(), profiles: profileList() }, item, true, "manual", env.home);
					if (!step) {
						ctx.toast(`${item.title} can't be removed from OnDisk: its app gives no way to.`, "error");
						return false;
					}
					openReview(instance, `Remove ${item.title}`, `${gb(item.unique ?? item.bytes)} on ${item.volume === "/" ? "the internal disk" : item.volume}.`, [step], true);
					break;
				}
				case "field": {
					if (payload?.form === "review") {
						const d = drafts.get(instance);
						if (!d || !d.steps.some((s) => s.id === payload.field)) return false;
						if (payload.value) d.checked.add(payload.field);
						else d.checked.delete(payload.field);
						break;
					}
					if (payload?.form === "import") {
						importing.set(instance, { path: String(payload.value ?? "") });
						break;
					}
					if (payload?.form === "settings") {
						const key = payload.field as keyof Settings;
						if (!(key in DEFAULT_SETTINGS)) return false;
						const before = String(store.settings[key]);
						if (key === "projectRoots") store.settings.projectRoots = String(payload.value).split("\n").map((l) => l.trim()).filter(Boolean);
						else {
							const n = Number(payload.value);
							if (!Number.isFinite(n) || n < 0) throw new InvalidInput("Choose one of the listed values.");
							(store.settings as Record<string, unknown>)[key] = n;
						}
						store.save("settings");
						recompute(ctx);
						void before;
						break;
					}
					return false;
				}
				case "dialog-close":
					drafts.delete(instance);
					importing.delete(instance);
					break;
				case "apply": {
					const d = drafts.get(instance);
					if (!d || job) return false;
					const steps = d.steps.filter((s) => d.checked.has(s.id));
					if (!steps.length) return false;
					drafts.delete(instance);
					void runApply(ctx, steps, by);
					ctx.invalidate();
					return { data: { steps: steps.map((s) => s.id) } };
				}
				case "snooze": {
					const x = suggestions.find((s) => s.id === rowId);
					if (!x) return false;
					store.decisions.snoozed[x.id] = { until: Date.now() + 30 * DAY, title: x.title };
					store.save("decisions");
					record(ctx, x.id, "Suggestion", "Shown", "Hidden for 30 days", { kind: "snooze", id: x.id });
					ctx.toast("Hidden for 30 days", "success", { id: "unsnooze", label: "Undo", payload: { rowId: x.id } });
					recompute(ctx);
					break;
				}
				case "unsnooze": {
					if (!rowId || !store.decisions.snoozed[rowId]) return false;
					delete store.decisions.snoozed[rowId];
					store.save("decisions");
					record(ctx, rowId, "Suggestion", "Hidden for 30 days", "Shown", { kind: "snooze-again", id: rowId });
					recompute(ctx);
					break;
				}
				case "keep":
				case "unkeep": {
					const item = rowId ? itemById(rowId) : undefined;
					if (!item) return false;
					if (name === "keep") store.decisions.keep[item.id] = { at: Date.now(), title: item.title };
					else delete store.decisions.keep[item.id];
					store.save("decisions");
					record(ctx, item.id, "Kept", name === "keep" ? "No" : "Yes", name === "keep" ? "Yes" : "No", { kind: "keep", id: item.id, title: item.title, keep: name !== "keep" });
					if (name === "keep") ctx.toast("Kept: not suggested again", "success", { id: "unkeep", label: "Undo", payload: { rowId: item.id } });
					recompute(ctx);
					break;
				}
				case "reveal": {
					const held = store.hold.find((e) => e.id === rowId);
					const path = held ? held.files[0]?.to : rowId ? itemById(rowId)?.path : undefined;
					if (!path) return false;
					await env.exec(["/usr/bin/open", "-R", path], { timeout: 10_000 });
					return;
				}
				case "restore": {
					const entries = heldEntries(payload);
					if (!entries.length) return false;
					const results: Activity["results"] = [];
					const restored: HoldEntry[] = [];
					for (const entry of entries) {
						try {
							await restoreEntry(entry);
							restored.push(entry);
							results.push({ title: entry.title, ok: true, message: "Restored", bytes: 0 });
						} catch (error) {
							results.push({ title: entry.title, ok: false, message: (error as Error).message, bytes: 0 });
						}
					}
					store.hold = store.hold.filter((e) => !restored.includes(e));
					if (entries.length === 1 && !restored.length) throw new InvalidInput(results[0]!.message);
					const title = entries.length === 1 ? `Restored ${entries[0]!.title}` : `Restored ${restored.length} of ${entries.length} items`;
					store.addActivity({ id: `restore-${Date.now()}`, at: Date.now(), by, title, bytes: 0, results: entries.length === 1 ? entries[0]!.files.map((f) => ({ title: f.from, ok: true, message: "Restored", bytes: 0 })) : results });
					store.save("hold", "activity");
					const failed = entries.length - restored.length;
					ctx.toast(`${title}${failed ? ` · ${failed} couldn't be (see Activity)` : ""}`, restored.length ? "success" : "error");
					if (restored.length) void startScan(ctx, false);
					break;
				}
				case "empty-held": {
					const entries = heldEntries(payload);
					if (!entries.length) return false;
					for (const entry of entries) await emptyEntry(entry);
					store.hold = store.hold.filter((e) => !entries.includes(e));
					const bytes = entries.reduce((t, e) => t + e.bytes, 0);
					const title = entries.length === 1 ? `Deleted ${entries[0]!.title} for good` : `Deleted ${entries.length} held items for good`;
					store.addActivity({ id: `empty-${Date.now()}`, at: Date.now(), by, title, bytes, results: entries.length === 1 ? [] : entries.map((e) => ({ title: e.title, ok: true, message: "Deleted", bytes: e.bytes })) });
					store.save("hold", "activity");
					if (entries.length > 1) ctx.toast(`Freed ${gb(bytes)}`, "success");
					break;
				}
				case "import-profile":
					importing.set(instance, { path: "" });
					break;
				case "import-save": {
					const draft = importing.get(instance);
					if (!draft?.path.trim()) return false;
					const file = expand(env, draft.path.trim());
					let value: unknown;
					try {
						value = JSON.parse(readFileSync(file, "utf8"));
					} catch (error) {
						importing.set(instance, { ...draft, error: `Couldn't read it: ${(error as Error).message}` });
						break;
					}
					const problems = profileProblems(value);
					if (problems.length) {
						importing.set(instance, { ...draft, error: `Not a usable profile: ${problems.slice(0, 3).join(" ")}` });
						break;
					}
					const p = value as Profile;
					mkdirSync(store.profilesDir, { recursive: true });
					copyFileSync(file, join(store.profilesDir, `${p.id}.json`));
					delete store.decisions.trusted[p.id];
					store.save("decisions");
					importing.delete(instance);
					ctx.toast(`Imported the ${p.name} profile${p.commands ? ". Its commands run once you trust them." : ""}`, "success");
					void startScan(ctx, false);
					break;
				}
				case "export-profile": {
					const p = profiles.find((x) => `profile:${x.profile.id}` === rowId);
					if (!p) return false;
					const out = join(env.home, "Downloads", `ondisk-${p.profile.id}.json`);
					mkdirSync(join(env.home, "Downloads"), { recursive: true });
					writeFileSync(out, JSON.stringify(p.profile, null, 2) + "\n");
					ctx.toast(`Saved ${out.replace(env.home, "~")}`, "success");
					return;
				}
				case "trust-profile":
				case "untrust-profile": {
					const p = profiles.find((x) => `profile:${x.profile.id}` === rowId && x.source === "imported");
					if (!p) return false;
					if (name === "trust-profile") store.decisions.trusted[p.profile.id] = p.profile.revision;
					else delete store.decisions.trusted[p.profile.id];
					store.save("decisions");
					void startScan(ctx, false);
					break;
				}
				case "delete-profile": {
					const p = profiles.find((x) => `profile:${x.profile.id}` === rowId && x.source === "imported");
					if (!p?.file) return false;
					rmSync(p.file, { force: true });
					delete store.decisions.trusted[p.profile.id];
					store.save("decisions");
					void startScan(ctx, false);
					break;
				}
				default:
					return false;
			}
			ctx.invalidate();
		},

		onPreview(_surface, name, _payload, _ctx, event) {
			if (name !== "apply") return null;
			const d = drafts.get(event.instance);
			if (!d) return { unavailable: "No review is open; open one first." };
			const steps = d.steps.filter((s) => d.checked.has(s.id));
			const bytes = steps.reduce((t, s) => t + s.bytes, 0);
			const lines = steps.slice(0, 25).map((s) => `- ${s.title}${s.bytes ? ` (${gb(s.bytes)})` : ""}: \`${s.how.slice(0, 120)}\``);
			return { text: `Runs **${steps.length} step${steps.length === 1 ? "" : "s"}**${bytes ? `, freeing about **${gb(bytes)}**` : ""}. Each step's checks run first; a failed check skips it.\n\n${lines.join("\n")}${steps.length > 25 ? `\n- …and ${steps.length - 25} more` : ""}`.slice(0, 2000) };
		},

		onRevert(record, ctx) {
			const r = record.revert as { kind: string; id: string; title?: string; keep?: boolean };
			if (r?.kind === "snooze") {
				if (!store.decisions.snoozed[r.id]) throw new InvalidInput("That suggestion is shown already.");
				delete store.decisions.snoozed[r.id];
				store.save("decisions");
				ctx.recorded({ row: r.id, field: "Suggestion", from: "Hidden for 30 days", to: "Shown", revert: { kind: "snooze-again", id: r.id } });
			} else if (r?.kind === "keep") {
				if (r.keep) store.decisions.keep[r.id] = { at: Date.now(), title: r.title ?? r.id };
				else delete store.decisions.keep[r.id];
				store.save("decisions");
				ctx.recorded({ row: r.id, field: "Kept", from: r.keep ? "No" : "Yes", to: r.keep ? "Yes" : "No", revert: { ...r, keep: !r.keep } });
			} else if (r?.kind === "snooze-again") {
				const x = suggestions.find((s) => s.id === r.id);
				store.decisions.snoozed[r.id] = { until: Date.now() + 30 * DAY, title: x?.title ?? r.id };
				store.save("decisions");
				ctx.recorded({ row: r.id, field: "Suggestion", from: "Shown", to: "Hidden for 30 days", revert: { kind: "snooze", id: r.id } });
			} else return false;
			recompute(ctx);
			ctx.invalidate();
		},
	};
	return definition;
}

export { PERSON };
