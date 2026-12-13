// Screens, as pure functions of the plugin's state. No I/O here.
import type { Action, Cell, DetailItem, Node, Row, Tag, TimelineEntry } from "@toolbelt/sdk";
import { modelKey } from "./identity";
import { OWNERS } from "./ledger";
import type { HoldEntry } from "./hold";
import type { Item, ScanResult, Step, Suggestion, Volume } from "./model";
import type { LoadedProfile } from "./profiles/registry";
import type { Activity, Data } from "./store";
import { runway } from "./store";
import { gb, ownerName } from "./suggest";
import { lastUsed, useCount } from "./usage";

/** What OnDisk is busy with: a scan, an apply, or restoring/deleting held items. */
export type Job = { kind: "scan" | "apply" | "hold"; text: string; fraction?: number; at: number; stopping?: boolean };

export type UIState = {
	data: Data;
	suggestions: Suggestion[];
	job?: Job;
	sandbox: boolean;
	now: number;
	home: string;
	profiles: LoadedProfile[];
	history: boolean;
};

export type ReviewDraft = { title: string; description: string; steps: Step[]; checked: Set<string> };

const DAY = 86_400_000;
const tilde = (s: UIState, p: string) => (p.startsWith(s.home) ? "~" + p.slice(s.home.length) : p);
const pct = (v: Volume) => (v.total ? (v.total - v.free) / v.total : 0);
const volumeName = (scan: ScanResult | undefined, mount: string) => scan?.volumes.find((v) => v.mount === mount)?.name ?? mount;

export const ACTIONS = {
	rescan: { effect: "write", describe: "Scans the drives again. Reads only; changes nothing on disk." },
	"review-all": { effect: "view", describe: "Opens the review of every safe suggestion. Nothing runs until Apply." },
	review: { effect: "view", describe: "Opens the review of one suggestion (rowId), or of the safe suggestions on a nearly full drive (rowId full:<mount>). Nothing runs until Apply." },
	"review-item": { effect: "view", describe: "Opens a review that removes one item (rowId) the way its app does. Nothing runs until Apply." },
	apply: { effect: "destructive", preview: true, describe: "Runs the checked steps of the open review: moves files to the holding area, runs apps' own cleanup commands, removes clean worktrees." },
	snooze: { effect: "write", revertible: true, describe: "Hides a suggestion (rowId) for 30 days." },
	unsnooze: { effect: "write", revertible: true, describe: "Shows a hidden suggestion (rowId) again." },
	keep: { effect: "write", revertible: true, describe: "Keeps an item (rowId): OnDisk never suggests removing it." },
	unkeep: { effect: "write", revertible: true, describe: "Stops keeping an item (rowId)." },
	reveal: { effect: "external", describe: "Shows the item in Finder." },
	restore: { effect: "write", describe: "Puts held items (rowId, or rowIds) back where they were." },
	"empty-held": { effect: "view", describe: "Opens the confirmation for deleting held items (rowId, or rowIds) for good: how many, how much, and what brings each kind back. Nothing is deleted until delete-held." },
	"delete-held": { effect: "destructive", preview: true, describe: "Deletes the held items of the open confirmation for good, one by one, with progress." },
	"stop-hold": { effect: "write", describe: "Stops restoring or deleting held items after the current one." },
	activity: { effect: "view", describe: "Opens the activity: what OnDisk did, and what it skipped and why." },
	"import-profile": { effect: "view", describe: "Opens the dialog to import an app profile from a JSON file." },
	"import-save": { effect: "write", describe: "Imports the app profile at the dialog's path." },
	"export-profile": { effect: "external", describe: "Saves an app profile (rowId) as JSON in Downloads." },
	"trust-profile": { effect: "write", agent: false, describe: "Lets an imported profile run its cleanup commands." },
	"untrust-profile": { effect: "write" },
	"delete-profile": { effect: "destructive", describe: "Removes an imported profile (rowId); a built-in one takes its place." },
} as const;

export const FORMS = {
	review: { effect: "view" },
	import: { effect: "view" },
	settings: { effect: "write" },
} as const;

const jobNode = (s: UIState): Node[] => (s.job ? [{ type: "progress", label: s.job.text, value: s.job.fraction, at: s.job.at }] : []);

const scannedText = (s: UIState) => {
	const scan = s.data.scan;
	if (s.job) return s.job.kind === "scan" ? "Scanning…" : s.job.kind === "hold" ? "Working on the holding area…" : "Applying changes…";
	if (!scan) return "Not scanned yet";
	const min = Math.round((s.now - scan.at) / 60_000);
	return `Scanned ${min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 1440 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`}${s.sandbox ? " · Sandbox: fake drives and apps" : ""}`;
};

const toolbar = (s: UIState, extra: Action[] = []): Action[] => [
	...extra,
	{ id: "rescan", label: s.job?.kind === "scan" ? "Scanning…" : "Rescan", icon: "refresh-cw", key: "r", disabled: !!s.job },
	{ id: "review-all", label: "Review suggestions…", icon: "list-checks", primary: true, disabled: !!s.job || !s.suggestions.some((x) => x.confidence === "safe") },
];

const sugTags = (x: Suggestion): Tag[] => x.tags.map((t) => ({ text: t, color: t === "safe" || t === "git verified" || t === "both apps keep working" ? "success" : t.startsWith("unused") || t === "superseded" || t.startsWith("needs") ? "warning" : t === "review" ? "muted" : "info" }));

export function suggestionsTable(s: UIState, list: Suggestion[], id = "suggestions"): Node {
	return {
		type: "table",
		id,
		columns: [
			{ key: "size", title: "Frees", align: "right", width: 112 },
			{ key: "title", title: "Suggestion", grow: true },
			{ key: "steps", title: "Steps", align: "right", width: 70, optional: true },
		],
		rows: list.map(
			(x): Row => ({
				id: x.id,
				cells: {
					size: { text: x.bytes ? gb(x.bytes) : x.backup ? `${gb(x.backup)} backup` : "—", style: { bold: true } },
					title: { text: x.title, sub: x.why, tags: sugTags(x) },
					steps: `${x.steps.filter((st) => st.preselected).length}/${x.steps.length}`,
				},
				actions: ["review", "snooze"],
				details: x.steps.slice(0, 40).map((st) => ({ label: gb(st.bytes), value: `${st.preselected ? "☑" : "☐"} ${st.title}\n${st.how}`, section: "Steps", mono: false })),
			}),
		),
		actions: [
			{ id: "review", label: "Review…", icon: "list-checks", inline: true, primary: true },
			{ id: "snooze", label: "Not now", icon: "bell-off", group: "later" },
		],
		empty: { title: s.data.scan ? "Nothing to suggest" : "Not scanned yet", description: s.data.scan ? "Your drives look tidy." : "Rescan to look at your drives.", icon: "sparkles" },
		enter: "review",
	};
}

/** The review dialog: every step with how it's done, what restores it and the checks that run first. */
export function reviewDialog(d: ReviewDraft): NonNullable<Extract<Node, { type: "page" }>["dialog"]> {
	const checked = d.steps.filter((st) => d.checked.has(st.id));
	const bytes = checked.reduce((t, st) => t + st.bytes, 0);
	const restoreText = { instant: "restorable from the holding area", rebuild: "rebuilt on demand", redownload: "download again to restore", irreplaceable: "can't be restored" } as const;
	return {
		id: "review",
		title: d.title,
		description: `${d.description} ${checked.length} of ${d.steps.length} steps checked${bytes ? ` · frees ${gb(bytes)}` : ""}. Nothing has run yet.`,
		wide: true,
		resizable: true,
		children: [
			{
				type: "form",
				id: "review",
				fields: d.steps.map((st) => ({
					type: "switch" as const,
					id: st.id,
					label: `${st.title}${st.bytes ? ` · ${gb(st.bytes)}` : ""}`,
					value: d.checked.has(st.id),
					description: `${st.how} · ${st.op.type === "clone" ? "both copies stay usable" : st.op.type === "tm-exclude" ? `undo: tmutil removeexclusion` : restoreText[st.restore]} · checks first: ${st.checks.map((c) => c.label).join(", ")}`,
				})),
			},
			{ type: "text", tone: "muted", text: "Files go to the holding area and stay restorable until they expire. Removing through an app (ollama rm, docker prune) can only be undone by downloading again. A step whose check fails is skipped." },
		],
		actions: [{ id: "apply", label: checked.length ? `Apply ${checked.length} step${checked.length === 1 ? "" : "s"}` : "Apply", primary: true, disabled: !checked.length, icon: "check" }],
	};
}

export function overview(s: UIState): Node[] {
	const scan = s.data.scan;
	const internal = scan?.volumes.find((v) => v.internal);
	const safe = s.suggestions.filter((x) => x.confidence === "safe").reduce((t, x) => t + x.steps.filter((st) => st.preselected).reduce((a, st) => a + st.bytes, 0), 0);
	const run = internal ? runway(s.data.trend, internal.mount, internal.free) : undefined;
	const stats: Extract<Node, { type: "stats" }>["items"] = [];
	for (const v of scan?.volumes ?? []) stats.push({ label: `${v.name} free`, value: gb(v.free), hint: `of ${gb(v.total)} · ${Math.round(pct(v) * 100)}% used`, tone: pct(v) > 0.9 ? "danger" : pct(v) > 0.8 ? "warning" : "default" });
	stats.push({ label: "Safe to reclaim", value: gb(safe), hint: `${s.suggestions.filter((x) => x.confidence === "safe").length} suggestions`, tone: "success" });
	stats.push({ label: "Runway", value: run ? (run.days > 365 ? "over a year" : `~${Math.max(1, Math.round(run.days / 7))} weeks`) : "learning…", hint: run ? `+${gb(run.perWeek)} a week` : "needs a week of scans" });
	const ledger = scan?.ledger ?? [];
	const trendOf = (id: string) => s.data.trend.slice(-30).map((p) => p.owners[id] ?? 0);
	return [
		...jobNode(s),
		...(scan ? [{ type: "stats", items: stats } as Node] : []),
		...(scan?.volumes ?? []).map((v): Node => ({ type: "progress", label: `${v.name} · ${v.fs}${v.internal ? "" : ` · ${v.protocol ?? "external"}`} — ${gb(v.total - v.free)} used of ${gb(v.total)}`, value: pct(v), tone: pct(v) > 0.9 ? "danger" : pct(v) > 0.8 ? "warning" : "default" })),
		{ type: "card", title: "Suggestions", description: "Ranked by what they free and how sure OnDisk is. Nothing runs without your review.", children: [suggestionsTable(s, s.suggestions.filter((x) => x.screen !== "drives" || x.confidence === "safe"))] },
		...(ledger.length
			? [
					{
						type: "card",
						title: "Where the space goes",
						description: `${internal?.name ?? "Internal disk"}, by owner. Physical size: sparse files and shared blobs count once.`,
						children: [
							{
								type: "table",
								id: "ledger",
								columns: [
									{ key: "owner", title: "Owner", grow: true },
									{ key: "size", title: "Size", align: "right", width: 90 },
									{ key: "restorable", title: "Restorable", align: "right", width: 100, optional: true },
								],
								rows: ledger.map(
									(e): Row => ({
										id: `ledger:${e.id}`,
										cells: { owner: { text: e.label, spark: s.data.trend.length > 2 ? trendOf(e.id) : undefined }, size: gb(e.bytes), restorable: e.restorable ? gb(e.restorable) : "—" },
										children: e.parts.map((p) => ({ id: `ledger:${e.id}:${p.path}`, cells: { owner: { text: p.label, mono: true }, size: gb(p.bytes), restorable: "" } })),
									}),
								),
							},
						],
					} as Node,
				]
			: []),
	];
}

const lastText = (i: Item): Cell => {
	const last = lastUsed(i);
	if (last) return { text: "", at: last, sub: `${useCount(i)} uses · ${i.usage.map((u) => u.source).join(", ")}` };
	return { text: "no record", tone: "muted" };
};

export function itemStatus(s: UIState, item: Item): Tag[] {
	const tags: Tag[] = [];
	if (s.data.decisions.keep[item.id]) tags.push({ text: "kept", color: "muted", icon: "pin" });
	for (const x of s.suggestions) {
		const step = x.steps.find((st) => st.items.includes(item.id));
		if (!step) continue;
		const text = { duplicate: "identical copy", copies: "other copy unused", superseded: "older generation", partial: "unfinished", worktrees: "clean · pushed", build: "idle project", derived: "cache of unused model", placement: "move to drive?", caches: "cleanable", docker: "prunable", installers: "app installed" }[x.rule] ?? x.rule;
		tags.push({ text, color: x.rule === "partial" ? "danger" : x.confidence === "safe" ? "info" : "warning" });
	}
	if (item.meta.partial === "1") tags.push({ text: "unfinished", color: "danger" });
	const last = lastUsed(item);
	if (last && s.now - last < 7 * DAY) tags.push({ text: "in use", color: "success" });
	if (item.meta.aliasOf) tags.push({ text: `alias of ${item.meta.aliasOf}`, color: "muted" });
	return tags;
}

const itemDetails = (s: UIState, item: Item): DetailItem[] => [
	{ label: "Path", value: tilde(s, item.path), mono: true, copy: true, section: "Where" },
	{ label: "Drive", value: volumeName(s.data.scan, item.volume), section: "Where" },
	{ label: "App", value: ownerName(item.owner), section: "Where" },
	...(item.model ? [{ label: "Model", value: `${item.model.display}${item.model.quant ? ` · ${item.model.quant}` : ""} · ${item.model.format}`, section: "Identity" }] : []),
	{ label: "Size", value: gb(item.bytes) + (item.unique !== undefined && item.unique < item.bytes ? ` (${gb(item.unique)} its own)` : ""), section: "Identity" },
	{ label: "Restore", value: { instant: "From the holding area", rebuild: "Rebuilt on demand", redownload: "Download again", irreplaceable: "Can't be restored" }[item.restore], section: "Identity" },
	...(item.modified ? [{ label: "Downloaded or built", value: new Date(item.modified).toISOString().slice(0, 10), section: "Identity" }] : []),
	...item.usage.map((u) => ({ label: u.source, value: `${u.count ?? "?"} uses${u.last ? `, last ${new Date(u.last).toISOString().slice(0, 10)}` : ""}`, section: "Usage" })),
	...(item.usage.length ? [] : [{ label: "Usage", value: "No use on record. Some apps keep no records, and logs only go back a few weeks.", section: "Usage" }]),
	...item.notes.map((n) => ({ label: "Note", value: n, section: "Notes" })),
	...(item.meta.sharedWith ? [{ label: "Also read by", value: item.meta.sharedWith.split(",").map(ownerName).join(", "), section: "Notes" }] : []),
];

const itemActions = (s: UIState, item: Item) => [
	...(item.removal && !s.data.decisions.keep[item.id] ? ["review-item"] : []),
	s.data.decisions.keep[item.id] ? "unkeep" : "keep",
	"reveal",
];

const ITEM_ACTIONS: Action[] = [
	{ id: "review-item", label: "Remove…", icon: "trash-2", group: "change" },
	{ id: "keep", label: "Keep", icon: "pin", key: "k", group: "change" },
	{ id: "unkeep", label: "Stop keeping", icon: "pin-off", group: "change" },
	{ id: "reveal", label: "Show in Finder", icon: "folder-open", group: "open" },
];

export const MODEL_FILTERS = ["duplicate", "unused", "used", "superseded", "partial", "kept"] as const;

export function models(s: UIState, search: string, status: string[], apps: string[]): { nodes: Node[]; filters: { status: string[]; apps: string[] } } {
	const all = (s.data.scan?.items ?? []).filter((i) => i.kind === "model" || (i.owner === "omlx" && i.kind === "cache") || i.meta.partial === "1");
	const q = search.trim().toLowerCase();
	const statusOf = (i: Item) => {
		const tags = itemStatus(s, i).map((t) => t.text);
		const out = new Set<string>();
		if (tags.includes("identical copy") || tags.includes("other copy unused")) out.add("duplicate");
		if (tags.includes("older generation")) out.add("superseded");
		if (tags.includes("unfinished")) out.add("partial");
		if (tags.includes("kept")) out.add("kept");
		const last = lastUsed(i);
		out.add(last && s.now - last < s.data.settings.unusedDays * DAY ? "used" : "unused");
		return out;
	};
	const shown = all.filter((i) => (!q || `${i.title} ${i.model?.display ?? ""} ${ownerName(i.owner)}`.toLowerCase().includes(q)) && (!status.length || status.some((x) => statusOf(i).has(x))) && (!apps.length || apps.includes(i.owner)));
	const groups = new Map<string, Item[]>();
	for (const i of shown) {
		const key = i.model ? modelKey(i.model) : `other:${i.title}`;
		groups.set(key, [...(groups.get(key) ?? []), i]);
	}
	const rows: Row[] = [];
	for (const [key, list] of [...groups].sort((a, b) => b[1].reduce((t, i) => t + (i.unique ?? i.bytes), 0) - a[1].reduce((t, i) => t + (i.unique ?? i.bytes), 0))) {
		const total = list.reduce((t, i) => t + (i.unique ?? i.bytes), 0);
		const label = list[0]!.model?.display ?? list[0]!.title;
		for (const i of list.sort((a, b) => b.bytes - a.bytes)) {
			const vol = s.data.scan?.volumes.find((v) => v.mount === i.volume);
			rows.push({
				id: i.id,
				group: [{ id: key, label, summary: { label: "copies", value: `${list.length} · ${gb(total)}` } }],
				cells: {
					copy: { text: i.title.split("/").pop()!, mono: true, sub: [i.title.includes("/") && !i.title.startsWith("hf.co") ? i.title.split("/").slice(0, -1).join("/") : "", i.model ? `${i.model.format}${i.model.quant ? ` · ${i.model.quant}` : ""}` : i.notes[0]].filter(Boolean).join(" · ") },
					app: ownerName(i.owner),
					drive: { text: vol?.name ?? i.volume, tags: vol && !vol.internal ? [{ text: vol.protocol === "USB" ? "USB" : "external", color: "muted" }] : undefined },
					size: gb(i.unique ?? i.bytes),
					last: lastText(i),
					status: { text: "", tags: itemStatus(s, i) },
				},
				actions: itemActions(s, i),
				details: itemDetails(s, i),
			});
		}
	}
	const counts = (k: string) => all.filter((i) => statusOf(i).has(k)).length;
	const owners = [...new Set(all.map((i) => i.owner))];
	const total = shown.reduce((t, i) => t + (i.unique ?? i.bytes), 0);
	return {
		filters: { status: MODEL_FILTERS.filter((k) => counts(k) > 0), apps: owners },
		nodes: [
			...jobNode(s),
			{
				type: "table",
				id: "models",
				columns: [
					{ key: "copy", title: "Copy", grow: 2, minWidth: 220 },
					{ key: "app", title: "App", width: 110 },
					{ key: "drive", title: "Drive", width: 130, optional: true },
					{ key: "size", title: "Size", align: "right", width: 90 },
					{ key: "last", title: "Last used", width: 130 },
					{ key: "status", title: "Status", grow: 1, minWidth: 140, optional: true },
				],
				rows,
				actions: ITEM_ACTIONS,
				empty: { title: s.data.scan ? "No models match" : "Not scanned yet", icon: "box" },
			},
			{ type: "text", tone: "muted", text: `${shown.length} copies · ${gb(total)}. Use comes from the apps' own records (Ollama's logs, oMLX's usage database, LM Studio's logs), not file dates.` },
		],
	};
}

export const STATUS_LABELS: Record<string, string> = { duplicate: "Duplicates", unused: "Unused", used: "In use", superseded: "Older generations", partial: "Unfinished", kept: "Kept" };

export function drives(s: UIState): Node[] {
	const scan = s.data.scan;
	const out: Node[] = [...jobNode(s)];
	for (const v of scan?.volumes ?? []) {
		const issues = (scan?.issues ?? []).filter((i) => i.volume === v.mount);
		const models = (scan?.items ?? []).filter((i) => i.volume === v.mount && i.kind === "model");
		out.push({
			type: "card",
			id: `drive:${v.mount}`,
			title: `${v.name}${v.internal ? "" : " · external"}`,
			description: `${v.fs}${v.protocol ? ` · ${v.protocol}` : ""}${v.device ? ` · ${v.device}` : ""} — ${gb(v.free)} free of ${gb(v.total)}`,
			tone: pct(v) > 0.9 ? "danger" : undefined,
			children: [
				{ type: "progress", value: pct(v), label: `${Math.round(pct(v) * 100)}% used`, tone: pct(v) > 0.9 ? "danger" : pct(v) > 0.8 ? "warning" : "default" },
				{
					type: "details",
					items: [
						{ label: "Models here", value: models.length ? `${models.length} · ${gb(models.reduce((t, i) => t + (i.unique ?? i.bytes), 0))}` : "none" },
						{ label: "Spotlight", value: v.spotlight ? "indexing" : "off" },
						...(v.internal ? [{ label: "Local snapshots", value: `${v.snapshots ?? 0} (space you remove returns when they expire)` }] : [{ label: "Time Machine", value: v.timeMachineExcluded ? "excluded" : v.timeMachineExcluded === false ? "backed up" : "unknown" }]),
					],
				},
				...(issues.length ? [{ type: "list", id: `issues:${v.mount}`, items: issues.map((i) => ({ id: i.id, title: i.title, subtitle: i.detail, dot: i.tone === "danger" ? "danger" : i.tone === "warning" ? "warning" : "info" })) } as Node] : []),
			],
		});
	}
	for (const c of s.data.catalogues.filter((c) => !scan?.volumes.some((v) => v.uuid === c.uuid))) {
		out.push({
			type: "card",
			id: `away:${c.uuid}`,
			title: `${c.name} · not connected`,
			description: `${c.fs} — last seen ${new Date(c.lastSeen).toISOString().slice(0, 10)}, ${gb(c.free)} free of ${gb(c.total)}. Its catalogue:`,
			tone: "muted",
			children: [{ type: "list", id: `catalogue:${c.uuid}`, items: c.entries.slice(0, 60).map((e) => ({ id: `${c.uuid}:${e.path}`, title: e.title ?? e.path.split("/").pop()!, meta: gb(e.bytes), subtitle: e.path })) }],
		});
	}
	const placement = s.suggestions.filter((x) => x.screen === "drives");
	if (placement.length) out.push({ type: "card", title: "Drive suggestions", description: "Backups and where models live.", children: [suggestionsTable(s, placement, "drive-suggestions")] });
	return out;
}

export function developer(s: UIState): Node[] {
	const items = s.data.scan?.items ?? [];
	const offered = new Set(s.suggestions.flatMap((x) => x.steps.flatMap((st) => st.items)));
	const blocked = (i: Item) => {
		if (i.kind !== "worktree") return undefined;
		if (!i.meta.clean) return `${i.meta.changes} uncommitted change${i.meta.changes === "1" ? "" : "s"}`;
		if (!i.meta.pushed) return "commits not pushed";
		if (i.meta.stashes !== "0") return "has stashes";
		if (i.meta.inUse) return "open in an app";
		return undefined;
	};
	const row = (i: Item): Row => {
		const why = blocked(i);
		const tags: Tag[] = [...(why ? [{ text: why, color: "danger" as const }] : []), ...(i.meta.madeBy ? [{ text: `made by ${i.meta.madeBy}`, color: "muted" as const }] : []), ...(i.meta.merged ? [{ text: "merged", color: "success" as const }] : []), ...(i.meta.gone ? [{ text: "branch gone on remote", color: "muted" as const }] : []), ...itemStatus(s, i)];
		return {
			id: i.id,
			group: { worktree: "worktrees", build: "build", docker: "docker", cache: "caches" }[i.kind as "worktree"] ?? "caches",
			cells: {
				item: { text: i.title, sub: i.kind === "worktree" ? i.meta.branch : i.kind === "build" ? i.meta.rebuild && `${i.notes[0]} · ${i.meta.rebuild} to restore` : i.notes.join(" · ") },
				size: gb(i.bytes),
				last: i.modified ? { text: "", at: i.modified } : "",
				state: { text: "", tags: tags.length ? tags : [{ text: offered.has(i.id) ? "offered" : "not offered yet", color: "muted" }] },
			},
			actions: itemActions(s, i),
			details: itemDetails(s, i),
		};
	};
	const pick = items.filter((i) => i.kind === "worktree" || i.kind === "build" || i.owner === "docker" || (i.kind === "cache" && i.location === "cache"));
	const sum = (k: (i: Item) => boolean) => gb(pick.filter(k).reduce((t, i) => t + i.bytes, 0));
	return [
		...jobNode(s),
		{ type: "text", tone: "muted", text: "Worktrees are offered only when git says they're clean, pushed and have no stashes, and no app is working in them. Build output is offered for projects you haven't touched in a while." },
		{
			type: "table",
			id: "developer",
			sections: [
				{ id: "worktrees", label: `Worktrees · ${sum((i) => i.kind === "worktree")}`, empty: "No worktrees found in your project folders." },
				{ id: "build", label: `Build output · ${sum((i) => i.kind === "build")}`, collapsed: true, empty: "No build output found." },
				{ id: "docker", label: `Docker · ${sum((i) => i.owner === "docker" && !i.id.endsWith("disk-image"))}`, empty: "Docker isn't installed." },
				{ id: "caches", label: `Package caches · ${sum((i) => i.kind === "cache")}`, empty: "No package caches found." },
			],
			columns: [
				{ key: "item", title: "Item", grow: true },
				{ key: "size", title: "Size", align: "right", width: 90 },
				{ key: "last", title: "Last activity", width: 120, optional: true },
				{ key: "state", title: "State", width: 200, optional: true },
			],
			rows: pick.sort((a, b) => b.bytes - a.bytes).map(row),
			actions: ITEM_ACTIONS,
		},
		...(s.suggestions.some((x) => x.screen === "developer") ? [{ type: "card", title: "Suggestions", children: [suggestionsTable(s, s.suggestions.filter((x) => x.screen === "developer"), "developer-suggestions")] } as Node] : []),
	];
}

const ACTIVITY_ENTRIES = 50;
const ACTIVITY_LINES = 12;

/** An activity entry's text, at most ACTIVITY_LINES lines: failures first, then successes. */
export function activityText(a: Activity): string {
	if (!a.results.length) return "Nothing ran.";
	const line = (r: Activity["results"][number]) => `- ${r.ok ? "✓" : "✗"} ${r.title}${r.ok ? "" : ` — ${r.message}`}`;
	if (a.results.length <= ACTIVITY_LINES) return a.results.map(line).join("\n");
	const failed = a.results.filter((r) => !r.ok);
	const done = a.results.length - failed.length;
	const shown = failed.slice(0, ACTIVITY_LINES - 1).map(line);
	const more = failed.length - shown.length;
	return [`${done} done${failed.length ? ` · ${failed.length} skipped` : ""}`, ...shown, ...(more ? [`- and ${more} more skipped`] : [])].join("\n");
}

/** The holding screen's toolbar: Activity… first, then the usual buttons. */
export const holdingToolbar = (s: UIState): Action[] =>
	toolbar(s, [...(s.job?.kind === "hold" ? [{ id: "stop-hold", label: s.job.stopping ? "Stopping…" : "Stop", icon: "square", disabled: !!s.job.stopping }] : []), { id: "activity", label: "Activity…", icon: "history" }]);

/** What brings a held item back once it's deleted from the holding area. */
export const AFTER_TEXT: Record<NonNullable<HoldEntry["after"]> | "unknown", string> = {
	rebuild: "Rebuilt on demand",
	redownload: "Download again",
	instant: "Download again",
	irreplaceable: "Can't be brought back",
	unknown: "Not recorded",
};
const afterOf = (e: HoldEntry): keyof typeof AFTER_TEXT => e.after ?? "unknown";

/**
 * The holding area. The table fills the page, so nothing long may sit beside it: a tall sibling
 * squeezes it to no rows, and the page doesn't scroll. The activity lives in its own dialog.
 */
export function holding(s: UIState): Node[] {
	const held = [...s.data.hold].sort((a, b) => b.at - a.at);
	const total = held.reduce((t, e) => t + e.bytes, 0);
	const internal = s.data.scan?.volumes.find((v) => v.internal);
	const busy = !!s.job;
	return [
		...jobNode(s),
		{ type: "text", tone: "muted", text: `${held.length} held · ${gb(total)} · kept for ${s.data.settings.holdDays} days, then deleted.${internal?.snapshots ? ` Space you free on ${internal.name} may not show at once: ${internal.snapshots} Time Machine local snapshots still hold removed files until they expire (within a day).` : ""}` },
		{
			type: "table",
			id: "holding",
			columns: [
				{ key: "item", title: "Item", grow: true },
				{ key: "size", title: "Size", align: "right", width: 90 },
				{ key: "after", title: "After deletion", width: 150, optional: true },
				{ key: "removed", title: "Removed", width: 130 },
				{ key: "expires", title: "Deleted", width: 130, optional: true },
			],
			rows: held.map(
				(e: HoldEntry): Row => ({
					id: e.id,
					cells: {
						item: { text: e.title, sub: e.files.map((f) => tilde(s, f.from)).join(", ").slice(0, 200), mono: false, ...(e.deleting && { tags: [{ text: "partly deleted", color: "warning" as const, tooltip: "A delete stopped partway: what's left can only be deleted." }] }) },
						size: gb(e.bytes),
						after: { text: AFTER_TEXT[afterOf(e)], ...(afterOf(e) === "unknown" || afterOf(e) === "irreplaceable" ? { tone: "warning" as const } : {}) },
						removed: { text: "", at: e.at, sub: `by ${e.by}` },
						expires: e.deleting ? { text: "Partly deleted", tone: "warning" as const } : { text: "", at: e.expires },
					},
					// A partly deleted entry can't be restored: only deleting the rest is offered.
					...(e.deleting && { actions: ["reveal", "empty-held"] }),
					details: e.files.map((f) => ({ label: "From", value: tilde(s, f.from), mono: true, copy: true })),
				}),
			),
			actions: [
				{ id: "restore", label: "Restore", icon: "undo-2", inline: true, disabled: busy },
				{ id: "reveal", label: "Show in Finder", icon: "folder-open", group: "open" },
				{ id: "empty-held", label: "Delete now…", icon: "trash-2", tone: "destructive", group: "delete", disabled: busy },
			],
			bulkActions: [
				{ id: "restore", label: "Restore", icon: "undo-2", disabled: busy },
				{ id: "empty-held", label: "Delete now…", icon: "trash-2", tone: "destructive", disabled: busy },
			],
			empty: { title: "The holding area is empty", description: "Removed files wait here before they're deleted for good.", icon: "archive" },
		},
	];
}

/**
 * The confirmation before deleting held items for good: how many, how much, what brings each
 * kind back, and the biggest ones by name. Items whose way back isn't recorded, or that can't be
 * brought back, are called out first.
 */
export function deleteDialog(s: UIState, ids: string[]): NonNullable<Extract<Node, { type: "page" }>["dialog"]> {
	const picked = s.data.hold.filter((e) => ids.includes(e.id)).sort((a, b) => b.bytes - a.bytes);
	const bytes = picked.reduce((t, e) => t + e.bytes, 0);
	const groups = new Map<keyof typeof AFTER_TEXT, HoldEntry[]>();
	for (const e of picked) groups.set(afterOf(e), [...(groups.get(afterOf(e)) ?? []), e]);
	const order: (keyof typeof AFTER_TEXT)[] = ["irreplaceable", "unknown", "redownload", "instant", "rebuild"];
	const groupText: Record<keyof typeof AFTER_TEXT, string> = {
		rebuild: "rebuildable (build output, packages, environments)",
		redownload: "download again to get back (models, caches, downloads)",
		instant: "download again to get back",
		irreplaceable: "can't be brought back",
		unknown: "way back not recorded: check these",
	};
	const warn = (k: string) => k === "irreplaceable" || k === "unknown";
	const partly = picked.filter((e) => e.deleting).length;
	const internal = s.data.scan?.volumes.find((v) => v.internal);
	const n = `${picked.length} item${picked.length === 1 ? "" : "s"}`;
	return {
		id: "delete-held",
		title: `Delete ${n} for good?`,
		description: `${gb(bytes)} in the holding area. They can't be restored afterwards.`,
		wide: true,
		children: [
			{ type: "stats", items: [{ label: "Items", value: String(picked.length) }, { label: "Size", value: gb(bytes) }, ...(internal ? [{ label: `Free on ${internal.name} now`, value: gb(internal.free) }] : [])] },
			{
				type: "details",
				items: order
					.filter((k) => groups.has(k))
					.map((k) => ({ label: `${groups.get(k)!.length} · ${gb(groups.get(k)!.reduce((t, e) => t + e.bytes, 0))}`, value: groupText[k], ...(warn(k) ? { tone: "warning" as const } : {}) })),
			},
			{ type: "markdown", text: `**Biggest:**\n${picked.slice(0, 8).map((e) => `- ${e.title} · ${gb(e.bytes)}${warn(afterOf(e)) ? ` · _${AFTER_TEXT[afterOf(e)].toLowerCase()}_` : ""}`).join("\n")}${picked.length > 8 ? `\n- …and ${picked.length - 8} more` : ""}` },
			{
				type: "text",
				tone: "muted",
				text: `Deleted one by one; you can stop after the current item, and what's left stays held.${partly ? ` ${partly} ${partly === 1 ? "is" : "are"} partly deleted already.` : ""}${internal?.snapshots ? ` Space may come back over a day: ${internal.snapshots} Time Machine local snapshots still hold these files until they expire.` : ""}`,
			},
		],
		actions: [{ id: "delete-held", label: `Delete ${n}`, icon: "trash-2", tone: "destructive", primary: true, disabled: !picked.length }],
	};
}

/** The activity, newest first, in a dialog that scrolls. */
export function activityDialog(s: UIState): Extract<Node, { type: "page" }>["dialog"] {
	const entries: TimelineEntry[] = s.data.activity.slice(0, ACTIVITY_ENTRIES).map((a: Activity) => ({
		id: a.id,
		at: a.at,
		author: a.by,
		title: `${a.title}${a.bytes ? ` · ${gb(a.bytes)}` : ""}`,
		text: activityText(a),
	}));
	return { id: "activity", title: "Activity", description: "What OnDisk did, and what it skipped and why.", wide: true, resizable: true, children: [{ type: "timeline", id: "activity", entries, empty: { title: "Nothing done yet", icon: "history" } }] };
}

export function apps(s: UIState, importing?: { path: string; error?: string }): { nodes: Node[]; dialog?: Extract<Node, { type: "page" }>["dialog"] } {
	const states = new Map((s.data.scan?.profiles ?? []).map((p) => [p.id, p]));
	const rows: Row[] = s.profiles.map(({ profile, source }) => {
		const st = states.get(profile.id);
		const bytes = st?.locations.reduce((t, l) => t + l.bytes, 0) ?? 0;
		const tags: Tag[] = [
			{ text: source, color: source === "imported" ? "info" : "muted" },
			...(st?.outdated ? [{ text: "out of date: sizes only", color: "warning" as const, tooltip: st.outdated }] : []),
			...(source === "imported" && !st?.trusted && profile.commands ? [{ text: "commands not trusted", color: "warning" as const }] : []),
		];
		return {
			id: `profile:${profile.id}`,
			cells: {
				name: { text: profile.name, sub: profile.description, tags },
				installed: st?.installed ? { text: st.version ?? "installed", dot: "success" } : { text: "not found", tone: "muted" },
				size: bytes ? gb(bytes) : "—",
			},
			actions: ["export-profile", ...(source === "imported" ? [st?.trusted ? "untrust-profile" : "trust-profile", "delete-profile"] : [])],
			details: [
				{ label: "Revision", value: String(profile.revision), section: "Profile" },
				...(profile.tested ? [{ label: "Checked with", value: profile.tested, section: "Profile" }] : []),
				...(st?.outdated ? [{ label: "Out of date", value: st.outdated, tone: "warning" as const, section: "Profile" }] : []),
				...(st?.locations ?? []).map((l) => ({ label: l.label, value: l.path ? `${tilde(s, l.path)} · ${gb(l.bytes)} · ${l.items} item${l.items === 1 ? "" : "s"}${l.configured && l.configured !== l.path ? ` (via ${tilde(s, l.configured)})` : ""}` : "not on this Mac", mono: true, section: "Locations" })),
				...Object.entries(profile.commands ?? {}).map(([name, c]) => ({ label: name, value: `${c.argv.join(" ")} — ${c.describe}`, mono: true, section: "Commands" })),
				...(st?.problems ?? []).map((p) => ({ label: "Problem", value: p, tone: "warning" as const, section: "Problems" })),
			],
		};
	});
	return {
		nodes: [
			{ type: "text", tone: "muted", text: "Each app OnDisk understands has a profile: where its files are, what restores them, what says they're used and how the app removes things. Import a profile to teach OnDisk a new app or an app's new layout; export one to share or edit it." },
			{
				type: "table",
				id: "profiles",
				columns: [
					{ key: "name", title: "App", grow: true },
					{ key: "installed", title: "On this Mac", width: 130 },
					{ key: "size", title: "Size", align: "right", width: 90 },
				],
				rows,
				actions: [
					{ id: "export-profile", label: "Export…", icon: "download", group: "share" },
					{ id: "trust-profile", label: "Trust its commands", icon: "shield-check", group: "trust" },
					{ id: "untrust-profile", label: "Stop trusting", icon: "shield-off", group: "trust" },
					{ id: "delete-profile", label: "Remove import", icon: "trash-2", tone: "destructive", confirm: "Remove this imported profile? The built-in one, if any, is used again.", group: "delete" },
				],
			},
			...((s.data.scan?.errors ?? []).length ? [{ type: "card", title: "Couldn't read", tone: "warning", children: [{ type: "list", id: "errors", items: s.data.scan!.errors.map((e, i) => ({ id: `e${i}`, title: e })) }] } as Node] : []),
		],
		dialog: importing
			? {
					id: "import",
					title: "Import an app profile",
					description: "A profile is a JSON file describing one app. Its commands run only after you trust them, and every command is shown in the review before it runs.",
					children: [{ type: "form", id: "import", fields: [{ type: "text", id: "path", label: "File", value: importing.path, placeholder: "~/Downloads/myapp.json", autofocus: true }] }, ...(importing.error ? [{ type: "text", tone: "danger", text: importing.error } as Node] : [])],
					actions: [{ id: "import-save", label: "Import", primary: true, disabled: !importing.path.trim() }],
				}
			: undefined,
	};
}

export function settings(s: UIState): Node[] {
	const set = s.data.settings;
	const days = (n: number[]) => n.map((d) => ({ value: String(d), label: `${d} days` }));
	return [
		{
			type: "card",
			title: "Settings",
			description: "Changes are saved as you make them.",
			children: [
					{
						type: "form",
						id: "settings",
						fields: [
							{ type: "textarea", id: "projectRoots", label: "Project folders", value: set.projectRoots.join("\n"), description: "One per line. Git projects and worktrees in them are checked.", rows: 4 },
							{ type: "select", id: "worktreeDays", label: "Offer worktrees untouched for", value: String(set.worktreeDays), options: days([3, 7, 14, 30, 60]) },
							{ type: "select", id: "buildDays", label: "Offer build output of projects untouched for", value: String(set.buildDays), options: days([7, 14, 30, 60, 90]) },
							{ type: "select", id: "unusedDays", label: "A model copy is unused after", value: String(set.unusedDays), options: days([30, 60, 90, 180, 365]) },
							{ type: "select", id: "holdDays", label: "Keep removed items for", value: String(set.holdDays), options: days([3, 7, 14, 30]) },
							{ type: "select", id: "scanHours", label: "Scan automatically", value: String(set.scanHours), options: [{ value: "0", label: "Only when I ask" }, { value: "6", label: "Every 6 hours" }, { value: "24", label: "Daily" }, { value: "168", label: "Weekly" }] },
						],
					},
				],
			},
	];
}

export const pageSummary = scannedText;
export { toolbar };
export const ownerLabel = (id: string) => OWNERS[id as keyof typeof OWNERS] ?? id;
