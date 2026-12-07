// The plugin's lines: what OnDisk has for the person right now, for ToolBelt's menu bar popover
// and paired devices. Pure functions of the scan and the suggestions; no I/O.
import { LINE_LIMITS, type Line } from "@toolbelt/sdk";
import type { ScanResult, Step, Suggestion, Volume } from "./model";
import { gb } from "./suggest";
import { volumeOf } from "./volumes";

/** Safe suggestions this size or bigger count on the badge and get a line. */
export const WORTH_A_LINE = 1e9;
/** Suggestion lines sent at once: the biggest ones. */
const SUGGESTION_LINES = 5;

/** The mount point a step frees space on, when it frees any. */
function stepMount(scan: ScanResult, volumes: Map<string, string>, st: Step): string | undefined {
	for (const id of st.items) {
		const mount = volumes.get(id);
		if (mount) return mount;
	}
	const path = st.op.type === "hold" ? st.op.paths[0] : st.op.type === "clone" ? st.op.dup : st.op.type === "worktree-remove" ? st.op.path : st.op.type === "move-link" ? st.op.from : undefined;
	return path ? volumeOf(scan.volumes, path)?.mount : undefined;
}

export type VolumeShare = { suggestion: Suggestion; /** Bytes its checked steps free on the volume. */ bytes: number; /** Its steps on the volume. */ steps: Step[] };

/** The safe suggestions that free space on one volume, biggest first. */
export function safeOn(scan: ScanResult, suggestions: Suggestion[], mount: string): VolumeShare[] {
	const volumes = new Map(scan.items.map((i) => [i.id, i.volume]));
	const out: VolumeShare[] = [];
	for (const suggestion of suggestions) {
		if (suggestion.confidence !== "safe") continue;
		const steps = suggestion.steps.filter((st) => st.bytes > 0 && stepMount(scan, volumes, st) === mount);
		const bytes = steps.filter((st) => st.preselected).reduce((t, st) => t + st.bytes, 0);
		if (bytes > 0) out.push({ suggestion, bytes, steps });
	}
	return out.sort((a, b) => b.bytes - a.bytes);
}

/** The volume a `full:<mount>` issue is about, while the scan still reports it. */
export function fullVolume(scan: ScanResult | undefined, id: string | undefined): Volume | undefined {
	if (!scan || !id?.startsWith("full:") || !scan.issues.some((i) => i.id === id)) return undefined;
	return scan.volumes.find((v) => v.mount === id.slice("full:".length));
}

/** Up to six facts: size first, then what it is; the last one says how many more there are. */
function facts(rows: { bytes: number; title: string }[], more: string): { label: string; value: string }[] {
	const shown = rows.length > LINE_LIMITS.facts ? rows.slice(0, LINE_LIMITS.facts - 1) : rows;
	return [...shown.map((r) => ({ label: gb(r.bytes), value: r.title })), ...(rows.length > shown.length ? [{ label: "More", value: `${rows.length - shown.length} ${more}` }] : [])];
}

/**
 * One line per nearly full drive (the scan's `full:<mount>` issue), then the biggest safe
 * suggestions the badge counts. A suggestion a nearly full drive's line already lists gets no
 * line of its own.
 */
export function lines(scan: ScanResult | undefined, suggestions: Suggestion[]): Line[] {
	if (!scan) return [];
	const out: Line[] = [];
	const listed = new Set<string>();
	for (const issue of scan.issues) {
		const v = fullVolume(scan, issue.id);
		if (!v) continue;
		const shares = safeOn(scan, suggestions, v.mount);
		const reclaim = shares.reduce((t, s) => t + s.bytes, 0);
		const percent = Math.floor((v.free / v.total) * 100);
		const rows = shares.map((s) => ({ bytes: s.bytes, title: s.suggestion.title }));
		for (const s of shares.slice(0, rows.length > LINE_LIMITS.facts ? LINE_LIMITS.facts - 1 : LINE_LIMITS.facts)) listed.add(s.suggestion.id);
		out.push({
			id: issue.id,
			title: `${v.name} has ${gb(v.free)} left`,
			reason: `${percent < 1 ? "Under 1%" : `${percent}%`} free${reclaim ? ` · ${gb(reclaim)} is safe to reclaim` : ""}`,
			urgency: "late",
			screen: "drives",
			...(issue.detail || rows.length ? { detail: { ...(issue.detail ? { note: issue.detail } : {}), ...(rows.length ? { facts: facts(rows, "more safe suggestions in the review") } : {}) } } : {}),
			...(reclaim ? { actions: [{ id: "review", label: "Review…", leaves: true }] } : {}),
		});
	}
	const worth = suggestions.filter((x) => x.confidence === "safe" && x.bytes >= WORTH_A_LINE && !listed.has(x.id)).sort((a, b) => b.bytes - a.bytes);
	for (const x of worth.slice(0, SUGGESTION_LINES)) {
		const steps = [...x.steps].sort((a, b) => Number(b.preselected) - Number(a.preselected) || b.bytes - a.bytes);
		out.push({
			id: x.id,
			title: `${x.title} · ${gb(x.bytes)}`,
			reason: x.why,
			urgency: "later",
			detail: { ...(x.why.length > LINE_LIMITS.reason ? { note: x.why } : {}), facts: facts(steps, "more steps in the review") },
			actions: [
				{ id: "review", label: "Review…", leaves: true },
				{ id: "snooze", label: "Not now" },
			],
		});
	}
	return out.slice(0, LINE_LIMITS.lines);
}
