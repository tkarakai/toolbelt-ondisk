// The suggestion engine: rules that turn a scan into ranked, reviewable suggestions. Each step
// says exactly how it's done and which checks run right before it. Nothing here touches the disk.
import { modelKey, sameModel, supersedes } from "./identity";
import type { Check, FileRef, Item, ScanResult, Step, Suggestion, Volume } from "./model";
import { BUILT_IN } from "./profiles/registry";
import type { Profile } from "./profiles/schema";
import { fillCommand } from "./profiles/registry";
import type { Decisions, Settings } from "./settings";
import { lastUsed, useCount } from "./usage";

const DAY = 86_400_000;
export const gb = (n: number) => (n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} KB`);
const short = (s: string) => Bun.hash(s).toString(36).slice(0, 8);

export type Context = { scan: ScanResult; settings: Settings; decisions: Decisions; now: number; profiles?: Profile[] };

const quote = (p: string) => (/[\s'"$]/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p);
const tilde = (p: string, home?: string) => (home && p.startsWith(home) ? "~" + p.slice(home.length) : p);

/** The step that removes one item the way its owner removes things. */
export function removalStep(ctx: Context, item: Item, preselected: boolean, rule: string, home?: string): Step | undefined {
	const r = item.removal;
	if (!r) return undefined;
	const id = `${rule}-${short(item.id)}`;
	const bytes = item.unique ?? item.bytes;
	if (r.kind === "hold") {
		const paths = item.meta.paths ? item.meta.paths.split("\n").filter(Boolean) : [item.path];
		return {
			id,
			title: item.title,
			how: paths.length === 1 ? `mv ${quote(tilde(paths[0]!, home))} → holding area` : `mv ${paths.length} files → holding area`,
			bytes,
			restore: "instant",
			op: { type: "hold", paths, after: item.restore },
			checks: [{ kind: "exists", label: "still there" }, { kind: "not-open", label: "not open in any app" }],
			preselected,
			items: [item.id],
		};
	}
	if (r.kind === "worktree") {
		return {
			id,
			title: `${item.title} (${item.meta.branch ?? "worktree"})`,
			how: `git -C ${quote(tilde(r.repo, home))} worktree remove ${quote(tilde(item.path, home))}`,
			bytes,
			restore: "rebuild",
			op: { type: "worktree-remove", repo: r.repo, path: item.path, branch: item.meta.branch ?? "" },
			checks: [
				{ kind: "git-clean", label: "no uncommitted changes" },
				{ kind: "git-pushed", label: "every commit pushed" },
				{ kind: "not-open", label: "no app working in it" },
			],
			preselected,
			items: [item.id],
		};
	}
	const profile = (ctx.profiles ?? BUILT_IN).find((p) => p.id === r.profile);
	const command = profile?.commands?.[r.action];
	if (!profile || !command) return undefined;
	const argv = fillCommand(command, r.args);
	if (typeof argv === "string") return undefined;
	const checks: Check[] = [{ kind: "installed", label: `${argv[0]} is installed`, arg: argv[0] }];
	if (command.requires === "running") checks.push({ kind: "app-running", label: `${profile.name} is running`, arg: profile.id });
	if (command.requires === "stopped") checks.push({ kind: "app-stopped", label: `${profile.name} is quit`, arg: profile.id });
	return {
		id,
		title: r.args.tag ? item.title : `${profile.name}: ${command.describe.split(".")[0]!.replace(/^Removes/, "remove").replace(/^Cleans/, "clean")}`,
		how: argv.map(quote).join(" "),
		bytes,
		restore: item.restore === "rebuild" ? "rebuild" : "redownload",
		op: { type: "command", profile: profile.id, argv },
		checks,
		preselected,
		items: [item.id],
	};
}

const unusedFor = (item: Item, now: number, days: number) => {
	const last = lastUsed(item);
	return last ? now - last > days * DAY : true;
};
const usedWithin = (item: Item, now: number, days: number) => {
	const last = lastUsed(item);
	return !!last && now - last <= days * DAY;
};
const usageText = (item: Item, now: number) => {
	const last = lastUsed(item);
	if (!last) return "no use on record";
	const days = Math.floor((now - last) / DAY);
	return days <= 0 ? "used today" : days === 1 ? "used yesterday" : `last used ${days} days ago`;
};

/** Identical model files kept twice: matching repos (LM Studio ↔ Hugging Face), file names and sizes, or digests. */
export function exactDuplicates(items: Item[]): { keep: Item; dup: Item; pairs: { keep: string; dup: string }[]; bytes: number }[] {
	const models = items.filter((i) => i.kind === "model" && i.files?.length);
	const out: { keep: Item; dup: Item; pairs: { keep: string; dup: string }[]; bytes: number }[] = [];
	const seen = new Set<string>();
	const weights = (i: Item) => (i.files ?? []).filter((f) => f.bytes > 50e6);
	for (const a of models) {
		for (const b of models) {
			if (a === b || a.path === b.path) continue;
			const sameOwner = a.owner === b.owner;
			const pair = [a.id, b.id].sort().join("|");
			if (seen.has(pair)) continue;
			const wa = weights(a);
			const wb = weights(b);
			if (!wa.length || !wb.length) continue;
			/** Matched files as [a's, b's]. */
			let matched: [FileRef, FileRef][] = [];
			const byDigest = new Map(wb.filter((f) => f.digest).map((f) => [f.digest!, f]));
			const digestMatch = wa.filter((f) => f.digest && byDigest.has(f.digest));
			// Within one app a shared digest is one stored file (Ollama's blobs): nothing to gain.
			if (digestMatch.length === wa.length) {
				if (sameOwner) continue;
				matched = digestMatch.map((f) => [f, byDigest.get(f.digest!)!]);
			} else if (!sameOwner && a.meta.repo && a.meta.repo === b.meta.repo) {
				const byName = new Map(wb.map((f) => [f.rel.split("/").pop(), f]));
				if (wa.length === wb.length && wa.every((f) => byName.get(f.rel.split("/").pop())?.bytes === f.bytes)) matched = wa.map((f) => [f, byName.get(f.rel.split("/").pop())!]);
			} else if (wa.length === 1 && wb.length >= 1) {
				// A single model file and the same file elsewhere: llama.cpp's flat and folder layouts,
				// or a Hugging Face repo. llama.cpp's flat names carry "<org>_<repo>-GGUF_" in front.
				const plain = (rel: string) => rel.split("/").pop()!.replace(/^[^_/]+_[^_/]+?-GGUF_/i, "");
				const match = wb.find((f) => plain(f.rel) === plain(wa[0]!.rel) && f.bytes === wa[0]!.bytes);
				if (match && (a.meta.repo === b.meta.repo || !a.meta.repo || !b.meta.repo)) matched = [[wa[0]!, match]];
			}
			if (!matched.length) continue;
			seen.add(pair);
			// Keep the copy with use on record, else the one an app (not a download cache) reads.
			const rank = (i: Item) => useCount(i) * 10 + (i.owner === "huggingface" ? 0 : 1);
			const aKeeps = rank(a) >= rank(b);
			const [keep, dup] = aKeeps ? [a, b] : [b, a];
			const pairs = matched.map(([fa, fb]) => (aKeeps ? { keep: fa.path, dup: fb.path } : { keep: fb.path, dup: fa.path }));
			const bytes = matched.reduce((s, [fa]) => s + fa.bytes, 0);
			out.push({ keep, dup, pairs, bytes });
		}
	}
	return out;
}

export function suggest(ctx: Context, home?: string): Suggestion[] {
	const { scan, settings, decisions, now } = ctx;
	const kept = (i: Item) => !!decisions.keep[i.id];
	const items = scan.items.filter((i) => !kept(i));
	const volume = (mount: string): Volume | undefined => scan.volumes.find((v) => v.mount === mount);
	const out: Suggestion[] = [];
	const add = (s: Suggestion) => {
		if (!s.steps.length) return;
		s.bytes = s.steps.reduce((t, st) => t + st.bytes, 0);
		if (s.bytes < 1e6 && !s.backup) return;
		const snoozed = decisions.snoozed[s.id];
		if (snoozed && snoozed.until > now) return;
		out.push(s);
	};
	const taken = new Set<string>();

	// 1. Identical model files stored twice (and not already sharing their blocks).
	for (const d of exactDuplicates(items)) {
		if (d.pairs.every((p) => decisions.shared?.[`${p.keep}|${p.dup}`] !== undefined)) {
			d.dup.notes.push(`Shares its disk blocks with ${d.keep.title} (cloned by OnDisk)`);
			continue;
		}
		const sameVolume = d.keep.volume === d.dup.volume && volume(d.dup.volume)?.fs === "APFS";
		const steps: Step[] = [];
		if (sameVolume) {
			steps.push({
				id: `dup-${short(d.dup.id)}`,
				title: `${ownerName(d.dup.owner)}'s copy shares ${ownerName(d.keep.owner)}'s files`,
				how: `cp -c (APFS clone) ${d.pairs.length} file${d.pairs.length === 1 ? "" : "s"} from ${tilde(d.keep.path, home)}`,
				bytes: d.bytes,
				restore: "instant",
				op: { type: "clone", keep: d.keep.path, dup: d.dup.path, pairs: d.pairs },
				checks: [{ kind: "same-bytes", label: "byte-for-byte identical" }, { kind: "not-open", label: "not open in any app" }],
				preselected: true,
				items: [d.dup.id],
			});
		} else {
			const s = removalStep(ctx, d.dup, false, "dup", home);
			if (s) steps.push(s);
		}
		taken.add(d.dup.id);
		add({
			id: `dup:${short(d.dup.id)}`,
			rule: "duplicate",
			title: `Identical copy: ${d.keep.model?.display ?? d.keep.title}`,
			why: sameVolume
				? `${ownerName(d.dup.owner)} and ${ownerName(d.keep.owner)} each keep the same ${gb(d.bytes)}. Cloning makes both share one copy on disk; both apps keep working.`
				: `${ownerName(d.dup.owner)} keeps a copy of what ${ownerName(d.keep.owner)} has, on another drive.`,
			bytes: 0,
			confidence: "safe",
			tags: ["duplicate", sameVolume ? "both apps keep working" : "re-download to restore"],
			screen: "models",
			steps,
		});
	}

	// 2. Unfinished downloads.
	{
		const steps: Step[] = [];
		for (const i of items) {
			if (i.meta.partial === "1") {
				const s = removalStep(ctx, { ...i, removal: { kind: "hold" } }, true, "partial", home);
				if (s) steps.push({ ...s, restore: "redownload" });
			} else if (Number(i.meta.partialBytes) > 1e6 && i.meta.partialPaths) {
				const paths = i.meta.partialPaths.split("\n");
				steps.push({
					id: `partial-${short(i.id)}`,
					title: `${i.title}: unfinished parts`,
					how: `mv ${paths.length} .incomplete file${paths.length === 1 ? "" : "s"} → holding area`,
					bytes: Number(i.meta.partialBytes),
					restore: "redownload",
					op: { type: "hold", paths, after: "redownload" },
					checks: [{ kind: "exists", label: "still there" }, { kind: "not-open", label: "no download in progress" }],
					preselected: true,
					items: [],
				});
			}
		}
		add({ id: "partial", rule: "partial", title: "Unfinished downloads", why: "Downloads that stopped partway. The app starts them again if you download the model again.", bytes: 0, confidence: "safe", tags: ["safe"], screen: "models", steps });
	}

	// 3. The same model stored more than once (other formats or apps), unused copies.
	const models = items.filter((i) => i.kind === "model" && i.model && !taken.has(i.id) && i.meta.partial !== "1");
	const groups = new Map<string, Item[]>();
	for (const m of models) groups.set(modelKey(m.model!), [...(groups.get(modelKey(m.model!)) ?? []), m]);
	for (const [key, copies] of groups) {
		const real = copies.filter((c) => (c.unique ?? c.bytes) > 100e6);
		if (real.length < 2 || !real[0]!.model?.params) continue;
		const used = real.filter((c) => usedWithin(c, now, settings.unusedDays));
		const unused = real.filter((c) => unusedFor(c, now, settings.unusedDays) && c.removal);
		if (!unused.length || unused.length === real.length) continue;
		const steps = unused.map((c) => removalStep(ctx, c, false, "copy", home)).filter((s): s is Step => !!s);
		for (const c of unused) taken.add(c.id);
		add({
			id: `copies:${short(key)}`,
			rule: "copies",
			title: `${real[0]!.model!.display} is stored ${real.length} times`,
			why: `${used.map((c) => `${ownerName(c.owner)} (${c.model?.format ?? ""}, ${usageText(c, now)})`).join(", ")} is in use; the other copies have ${unused.every((c) => !lastUsed(c)) ? "no use on record" : `not been used in ${settings.unusedDays} days`}.`,
			bytes: 0,
			confidence: "review",
			tags: ["same model, other format", `unused ${settings.unusedDays}d`],
			screen: "models",
			steps,
		});
	}

	// 4. Older generations you don't use.
	{
		const steps: Step[] = [];
		for (const m of models) {
			if (taken.has(m.id) || !unusedFor(m, now, settings.unusedDays) || (m.unique ?? m.bytes) < 500e6) continue;
			// The newest generation, the same size if there is one.
			const newer = models
				.filter((n) => n !== m && supersedes(n.model!, m.model!))
				.sort((x, y) => Number(y.model!.params === m.model!.params) - Number(x.model!.params === m.model!.params) || (y.model!.generation ?? 0) - (x.model!.generation ?? 0))[0];
			if (!newer) continue;
			const s = removalStep(ctx, m, false, "old", home);
			if (s) {
				steps.push({ ...s, title: `${s.title} (newer: ${newer.model!.display})` });
				taken.add(m.id);
			}
		}
		add({ id: "superseded", rule: "superseded", title: "Older model generations you don't use", why: `Each has a newer generation on your drives and ${settings.unusedDays}+ days without use. Nothing is checked: pick what you don't need.`, bytes: 0, confidence: "review", tags: ["superseded", "review"], screen: "models", steps });
	}

	// 5. Worktrees that are clean, pushed and idle.
	const worktrees = items.filter((i) => i.kind === "worktree" && i.meta.clean && i.meta.pushed && i.meta.stashes === "0" && !i.meta.inUse && now - (i.modified ?? now) > settings.worktreeDays * DAY);
	const byRepo = new Map<string, Item[]>();
	for (const w of worktrees) byRepo.set(w.meta.project!, [...(byRepo.get(w.meta.project!) ?? []), w]);
	if (worktrees.length) {
		add({
			id: "worktrees",
			rule: "worktrees",
			title: `${worktrees.length} worktree${worktrees.length === 1 ? " is" : "s are"} clean, pushed and idle`,
			why: `${[...byRepo].map(([p, w]) => `${p} (${w.length})`).join(", ")}. No uncommitted changes, no unpushed commits, no stashes, nothing open in them, untouched for ${settings.worktreeDays}+ days.${worktrees.some((w) => w.meta.madeBy) ? " Ones an app made (T3 Code, Orca) are unchecked: removing them there keeps the app's record in sync." : ""}`,
			bytes: 0,
			confidence: "safe",
			tags: ["safe", "git verified"],
			screen: "developer",
			// Worktrees an app made (T3 Code, Orca) are better removed from that app: unchecked.
			steps: worktrees
				.map((w) => {
					const s = removalStep(ctx, w, !w.meta.madeBy, "wt", home);
					return s && w.meta.madeBy ? { ...s, title: `${s.title} · made by ${w.meta.madeBy}`, how: `${s.how} (or archive it in ${w.meta.madeBy}, which keeps its record in sync)` } : s;
				})
				.filter((s): s is Step => !!s),
		});
	}
	const removedTrees = new Set(worktrees.map((w) => w.path));

	// 6. Build output of idle projects.
	{
		const builds = items.filter((i) => i.kind === "build" && !removedTrees.has(i.meta.tree!) && !i.meta.inUse && now - (i.modified ?? now) > settings.buildDays * DAY);
		add({
			id: "build",
			rule: "build",
			title: "Build output of projects you haven't touched",
			why: `Rebuildable folders (node_modules, .venv, target…) in projects untouched for ${settings.buildDays}+ days. They come back with the project's install or build.`,
			bytes: 0,
			confidence: "safe",
			tags: ["safe", "rebuildable"],
			screen: "developer",
			steps: builds.map((b) => removalStep(ctx, b, true, "build", home)).filter((s): s is Step => !!s).map((s, i) => ({ ...s, restore: "rebuild", how: `${s.how} · ${builds[i]?.meta.rebuild ?? ""} to restore` })),
		});
	}

	// 7. Docker.
	add({
		id: "docker",
		rule: "docker",
		title: "Docker: unused images and build cache",
		why: "Images no container uses and the build cache. Docker downloads and rebuilds them when needed.",
		bytes: 0,
		confidence: "safe",
		tags: ["needs Docker running"],
		screen: "developer",
		steps: items.filter((i) => i.owner === "docker" && i.removal).map((i) => removalStep(ctx, i, true, "docker", home)).filter((s): s is Step => !!s),
	});

	// 8. Package caches.
	{
		const caches = items.filter((i) => i.kind === "cache" && i.location === "cache" && i.bytes >= 500e6 && i.removal);
		add({
			id: "caches",
			rule: "caches",
			title: "Package manager caches",
			why: "Downloaded packages the tools keep for speed. Each is cleaned with the tool's own command; they refill as projects install.",
			bytes: 0,
			confidence: "safe",
			tags: ["regenerable"],
			screen: "developer",
			steps: caches.map((c) => removalStep(ctx, c, c.removal?.kind === "command", "cache", home)).filter((s): s is Step => !!s),
		});
	}

	// 9. Derived model caches (oMLX) for models not used lately.
	{
		const derived = items.filter((i) => i.owner === "omlx" && i.kind === "cache" && unusedFor(i, now, 30) && i.removal);
		add({ id: "derived", rule: "derived", title: "Caches for models you haven't used in 30 days", why: "Per-model caches an app builds while serving a model. They're rebuilt the next time it's used.", bytes: 0, confidence: "safe", tags: ["rebuildable"], screen: "models", steps: derived.map((d) => removalStep(ctx, d, true, "derived", home)).filter((s): s is Step => !!s) });
	}

	// 10. Installers for apps you have.
	{
		const installers = items.filter((i) => i.kind === "installer");
		add({
			id: "installers",
			rule: "installers",
			title: "Installers in Downloads",
			why: "Disk images and packages. The ones for apps that are already installed are checked.",
			bytes: 0,
			confidence: "safe",
			tags: ["safe"],
			screen: "overview",
			steps: installers.map((i) => removalStep(ctx, i, !!i.meta.app, "dl", home)).filter((s): s is Step => !!s),
		});
	}

	// 11. Re-downloadable data in Time Machine.
	{
		const steps: Step[] = [];
		let backup = 0;
		for (const p of scan.profiles) {
			for (const l of p.locations) {
				if (!l.backup || l.tmExcluded !== false || !l.path || l.bytes < 1e9) continue;
				backup += l.bytes;
				steps.push({ id: `tm-${short(l.path)}`, title: `${p.name} ${l.label.toLowerCase()}`, how: `tmutil addexclusion ${quote(tilde(l.path, home))}`, bytes: 0, restore: "instant", op: { type: "tm-exclude", path: l.path }, checks: [{ kind: "exists", label: "still there" }], preselected: true, items: [] });
			}
		}
		if (steps.length) add({ id: "backup", rule: "backup", title: `${gb(backup)} of downloadable models and caches are in Time Machine`, why: "They can be downloaded again, so backing them up costs backup space and time. This frees backup space, not disk space.", bytes: 0, backup, confidence: "safe", tags: ["backup space"], screen: "drives", steps });
	}

	// 12. Placement: cold models on the internal disk, hot ones on a USB drive.
	{
		const steps: Step[] = [];
		const externals = scan.volumes.filter((v) => !v.internal);
		for (const m of models) {
			if (taken.has(m.id) || m.removal?.kind !== "hold" || (m.unique ?? m.bytes) < 5e9) continue;
			const internal = volume(m.volume)?.internal;
			if (internal && unusedFor(m, now, 30) && now - (m.modified ?? now) > 30 * DAY) {
				const target = externals.filter((v) => v.free > m.bytes * 1.2 + 20e9).sort((a, b) => b.free - a.free)[0];
				if (!target) continue;
				const to = `${target.mount}/OnDisk/${m.owner}/${m.path.split("/").slice(-2).join("/")}`;
				steps.push({ id: `move-${short(m.id)}`, title: `${m.title} → ${target.name} (${usageText(m, now)})`, how: `cp -R to ${to}, then link ${tilde(m.path, home)} → it`, bytes: m.bytes, restore: "instant", op: { type: "move-link", from: m.path, to }, checks: [{ kind: "free-space", label: `room on ${target.name}`, arg: target.mount }, { kind: "not-open", label: "not open in any app" }], preselected: false, items: [m.id] });
			}
		}
		add({ id: "placement", rule: "placement", title: "Models to keep on a USB drive", why: "Large models with no use in 30 days. Moved to the drive and linked back, so apps still find them while the drive is connected.", bytes: 0, confidence: "review", tags: ["review", "drive must be connected to use"], screen: "drives", steps });
	}

	return out.sort((a, b) => (a.confidence === b.confidence ? b.bytes + (b.backup ?? 0) / 10 - (a.bytes + (a.backup ?? 0) / 10) : a.confidence === "safe" ? -1 : 1));
}

const NAMES: Record<string, string> = { dev: "Projects", downloads: "Downloads" };
export const ownerName = (id: string) => NAMES[id] ?? BUILT_IN.find((p) => p.id === id)?.name ?? id;

/** Copies of the same model as `item` (for the details drawer). */
export const copiesOf = (items: Item[], item: Item) => (item.model ? items.filter((i) => i.model && sameModel(i.model, item.model!)) : [item]);
