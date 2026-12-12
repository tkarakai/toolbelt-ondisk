import { describe, expect, test } from "bun:test";
import { installerName } from "../src/downloads";
import { parseModel, sameModel, supersedes } from "../src/identity";
import type { Item } from "../src/model";
import { parsePlist } from "../src/plist";
import { BUILT_IN, fillCommand } from "../src/profiles/registry";
import { profileProblems } from "../src/profiles/schema";
import { dockerBytes } from "../src/readers";
import { DEFAULT_SETTINGS, EMPTY_DECISIONS } from "../src/settings";
import { runway } from "../src/store";
import { exactDuplicates, suggest } from "../src/suggest";
import { activityText, holding, type UIState } from "../src/ui";

describe("model identity", () => {
	test("the same model across apps", () => {
		const lm = parseModel("Qwen3.8-27B-8bit");
		const ol = parseModel("qwen3.8:27b-mlx");
		expect(lm.family).toBe("qwen3.8");
		expect(sameModel(lm, ol)).toBe(true);
		expect(parseModel("Qwen_Qwen3-Embedding-8B-GGUF_Qwen3-Embedding-8B-Q4_K_M.gguf")).toMatchObject({ family: "qwen3-embedding", params: "8b", quant: "q4_k_m" });
	});
	test("draft models and variants are different models", () => {
		expect(sameModel(parseModel("Qwen3.6-35B-A3B-DFlash2"), parseModel("Qwen3.6-35B-A3B-4bit"))).toBe(false);
		expect(sameModel(parseModel("qwen3.6:27b-coding-mxfp8"), parseModel("qwen3.6:27b"))).toBe(false);
	});
	test("generations", () => {
		expect(supersedes(parseModel("qwen3-coder:30b"), parseModel("qwen2.5-coder:7b"))).toBe(true);
		expect(supersedes(parseModel("qwen3:30b"), parseModel("qwen2.5-coder:7b"))).toBe(false);
	});
});

describe("profiles", () => {
	test("every built-in profile is valid", () => {
		for (const p of BUILT_IN) expect([p.id, profileProblems(p)]).toEqual([p.id, []]);
	});
	test("commands can't run other programs or shell syntax", () => {
		const base = { format: 1, id: "x", name: "X", revision: 1, app: { executables: ["x"] }, locations: [{ id: "a", label: "A", paths: [{ path: "~/a" }], kind: "cache", restore: "redownload", reader: { type: "whole" } }] };
		expect(profileProblems({ ...base, commands: { c: { argv: ["rm", "-rf"], describe: "d" } } }).join()).toContain("app executables");
		expect(profileProblems({ ...base, commands: { c: { argv: ["x", "a;b"], describe: "d" } } }).join()).toContain("shell");
		expect(profileProblems({ ...base, commands: { c: { argv: ["x", "pre{tag}"], describe: "d" } } }).join()).toContain("whole word");
		expect(profileProblems({ ...base, locations: [{ ...base.locations[0], usage: [{ type: "sqlite", file: "~/a.db", query: "DELETE FROM x" }] }] }).join()).toContain("single SELECT");
	});
	test("placeholders refuse values that look like options", () => {
		expect(fillCommand({ argv: ["ollama", "rm", "{tag}"], describe: "" }, { tag: "qwen3:8b" })).toEqual(["ollama", "rm", "qwen3:8b"]);
		expect(fillCommand({ argv: ["ollama", "rm", "{tag}"], describe: "" }, { tag: "--all" })).toBeString();
	});
});

describe("parsers", () => {
	test("diskutil plists", () => {
		const d = parsePlist(`<?xml version="1.0"?><plist version="1.0"><dict><key>Internal</key><false/><key>TotalSize</key><integer>2048064274432</integer><key>FilesystemType</key><string>hfs</string><key>List</key><array><string>a</string></array></dict></plist>`) as Record<string, unknown>;
		expect(d).toEqual({ Internal: false, TotalSize: 2048064274432, FilesystemType: "hfs", List: ["a"] });
	});
	test("installer names", () => {
		expect(installerName("oMLX-0.7.1rc1-macos26-27.dmg")).toBe("omlx");
		expect(installerName("Codex (3).dmg")).toBe("codex");
		expect(installerName("Docker.dmg")).toBe("docker");
	});
	test("docker sizes", () => {
		expect(dockerBytes("38.4GB (62%)")).toBe(38.4e9);
		expect(dockerBytes("0B")).toBe(0);
	});
	test("runway needs a week and growth", () => {
		const days = Array.from({ length: 10 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, "0")}`, used: { "/": 1e12 + i * 4e9 }, owners: {} }));
		expect(runway(days.slice(0, 5), "/", 300e9)).toBeUndefined();
		expect(runway(days, "/", 300e9)?.days).toBe(75);
	});
});

const model = (over: Partial<Item>): Item => ({ id: over.title!, kind: "model", owner: "x", title: "", path: `/p/${over.title}`, volume: "/", bytes: 10e9, restore: "redownload", usage: [], notes: [], meta: {}, removal: { kind: "hold" }, ...over });

describe("suggestions", () => {
	const scan = (items: Item[]) => ({ at: 0, took: 0, volumes: [{ mount: "/", name: "Macintosh HD", fs: "APFS", internal: true, removable: false, total: 2e12, free: 3e11 }], items, ledger: [], issues: [], profiles: [], errors: [] });
	test("identical copies in two apps are cloned, keeping the used one", () => {
		const files = (dir: string) => [1, 2].map((i) => ({ rel: `m-${i}.safetensors`, path: `${dir}/m-${i}.safetensors`, bytes: 5e9 }));
		const lm = model({ title: "lm", owner: "lmstudio", model: parseModel("Qwen3.8-27B-8bit"), files: files("/lm"), meta: { repo: "mlx-community/Qwen3.8-27B-8bit" }, usage: [{ source: "oMLX", count: 5, last: Date.now() }] });
		const hf = model({ title: "hf", owner: "huggingface", model: parseModel("Qwen3.8-27B-8bit"), files: files("/hf"), meta: { repo: "mlx-community/Qwen3.8-27B-8bit" } });
		const [d] = exactDuplicates([hf, lm]);
		expect(d?.keep.title).toBe("lm");
		const s = suggest({ scan: scan([lm, hf]), settings: DEFAULT_SETTINGS, decisions: EMPTY_DECISIONS, now: Date.now() });
		const dup = s.find((x) => x.rule === "duplicate")!;
		expect(dup.steps[0]!.op).toMatchObject({ type: "clone" });
		expect(dup.bytes).toBe(10e9);
		const after = suggest({ scan: scan([lm, hf]), settings: DEFAULT_SETTINGS, decisions: { ...EMPTY_DECISIONS, shared: Object.fromEntries(d!.pairs.map((p) => [`${p.keep}|${p.dup}`, 5e9])) }, now: Date.now() });
		expect(after.some((x) => x.rule === "duplicate")).toBe(false);
	});
	test("kept items and snoozed suggestions are left out", () => {
		const old = model({ title: "old", owner: "lmstudio", kind: "installer", meta: { app: "/Applications/X.app" } });
		const s = suggest({ scan: scan([old]), settings: DEFAULT_SETTINGS, decisions: { ...EMPTY_DECISIONS, keep: { old: { at: 0, title: "old" } } }, now: Date.now() });
		expect(s).toEqual([]);
	});
	test("a worktree with stashes or open in an app is never offered", () => {
		const wt = (meta: Record<string, string>) => model({ title: `wt-${JSON.stringify(meta)}`, kind: "worktree", owner: "dev", modified: Date.now() - 60 * 86_400_000, removal: { kind: "worktree", repo: "/r" }, meta: { project: "r", clean: "1", pushed: "1", stashes: "0", ...meta } });
		const s = suggest({ scan: scan([wt({}), wt({ stashes: "1" }), wt({ inUse: "1" }), wt({ pushed: "" })]), settings: DEFAULT_SETTINGS, decisions: EMPTY_DECISIONS, now: Date.now() });
		expect(s.find((x) => x.rule === "worktrees")?.steps.length).toBe(1);
	});
	test("a worktree an app made is offered unchecked, pointing to the app", () => {
		const wt = model({ title: "t3", kind: "worktree", owner: "dev", modified: Date.now() - 60 * 86_400_000, removal: { kind: "worktree", repo: "/r" }, meta: { project: "r", clean: "1", pushed: "1", stashes: "0", madeBy: "T3 Code" } });
		const step = suggest({ scan: scan([wt]), settings: DEFAULT_SETTINGS, decisions: EMPTY_DECISIONS, now: Date.now() }).find((x) => x.rule === "worktrees")!.steps[0]!;
		expect(step.preselected).toBe(false);
		expect(step.how).toContain("archive it in T3 Code");
	});
});

describe("activity", () => {
	const result = (i: number, ok = true) => ({ title: `item ${i}`, ok, message: ok ? "Moved" : "in use", bytes: 1 });
	test("a big apply stays a few lines: failures listed, successes counted", () => {
		const results = Array.from({ length: 250 }, (_, i) => result(i, i % 10 !== 0));
		const text = activityText({ id: "a", at: 0, by: "You", title: "Applied", bytes: 0, results });
		expect(text.split("\n").length).toBeLessThanOrEqual(13);
		expect(text).toStartWith("225 done · 25 skipped");
		expect(text).toContain("✗ item 0 — in use");
		expect(text).toContain("and 14 more skipped");
	});
	test("a small one lists every result", () => {
		expect(activityText({ id: "a", at: 0, by: "You", title: "Applied", bytes: 0, results: [result(1), result(2, false)] })).toBe("- ✓ item 1\n- ✗ item 2 — in use");
	});
});

describe("holding screen", () => {
	const held = (i: number) => ({ id: `h${i}`, title: `item ${i}`, at: 0, expires: 1, by: "You", bytes: 1e9, files: [{ from: `/Users/me/p${i}/node_modules`, to: `/Users/me/.ondisk-hold/h${i}/0-node_modules` }] });
	const state = (job?: UIState["job"]): UIState =>
		({ data: { hold: Array.from({ length: 240 }, (_, i) => held(i)), activity: Array.from({ length: 300 }, (_, i) => ({ id: `a${i}`, at: i, by: "You", title: "Applied", bytes: 0, results: [] })), settings: DEFAULT_SETTINGS }, suggestions: [], job, sandbox: false, now: 0, home: "/Users/me", profiles: [], history: false }) as unknown as UIState;
	test("the table is the only tall thing on the page: activity lives in a dialog", () => {
		const nodes = holding(state());
		expect(nodes.map((n) => n.type)).toEqual(["text", "table"]);
	});
	test("while deleting, progress shows and Restore and Delete now are disabled", () => {
		const nodes = holding(state({ kind: "hold", text: "Deleting 3 of 240", fraction: 0.01, at: 0 }));
		expect(nodes[0]).toMatchObject({ type: "progress", label: "Deleting 3 of 240" });
		const table = nodes.find((n) => n.type === "table") as Extract<(typeof nodes)[number], { type: "table" }>;
		expect([...(table.actions ?? []), ...(table.bulkActions ?? [])].filter((a) => a.id !== "reveal").every((a) => a.disabled)).toBe(true);
	});
});
