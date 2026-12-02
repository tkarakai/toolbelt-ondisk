// The plugin end to end in the SDK's fake host, on the sandbox fixture: scan, suggestions, review,
// apply, holding area, restore, keep, declarations and agent previews.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHost } from "@toolbelt/sdk/testing";
import type { Node } from "@toolbelt/sdk";
import { createPlugin } from "../src/plugin";

const dir = mkdtempSync(join(tmpdir(), "ondisk-test-"));
const host = fakeHost(createPlugin({ dir }), { sandbox: true });
const text = (n: unknown) => JSON.stringify(n);
const find = (n: Node | undefined, id: string): Extract<Node, { type: "table" }> | undefined => {
	let out: Extract<Node, { type: "table" }> | undefined;
	const walk = (x: unknown) => {
		if (!x || typeof x !== "object" || out) return;
		const o = x as Record<string, unknown>;
		if (o.type === "table" && o.id === id) out = o as never;
		for (const v of Object.values(o)) if (Array.isArray(v)) v.forEach(walk);
			else if (v && typeof v === "object") walk(v);
	};
	walk(n);
	return out;
};
const until = async (check: () => boolean, ms = 60_000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 50));
	}
};
/** No scan or apply running: the page summary says when it last scanned. */
const idle = (surface = "screen:overview") => String((host.tree(surface) as { summary?: string })?.summary ?? "").startsWith("Scanned");

beforeAll(async () => {
	await host.hello(["ui.core", "ui.action-key", "lifecycle", "ui.rich-fields", "navigate", "ui.list-open", "ui.timeline", "ui.history"]);
	await host.open("screen:overview");
	await until(() => text(host.tree("screen:overview")).includes("Scanned"), 120_000);
}, 180_000);
afterAll(() => {
	host.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("scan and suggestions", () => {
	test("renders every screen without rejections", async () => {
		for (const s of ["screen:overview", "screen:models", "screen:drives", "screen:developer", "screen:holding", "screen:apps", "screen:settings", "quick"]) await host.open(s);
		expect(host.rejected).toEqual([]);
		expect(host.invalid).toEqual([]);
		expect(text(host.tree("screen:overview"))).toContain("Sandbox: fake drives and apps");
	});

	test("finds the identical copy, the duplicate llama.cpp file and unfinished downloads", () => {
		const rows = find(host.tree("screen:overview"), "suggestions")!.rows.map((r) => text(r.cells.title));
		expect(rows.some((r) => r.includes("Identical copy: Qwen3.8 27B"))).toBe(true);
		expect(rows.some((r) => r.includes("Identical copy: GPT-OSS 20B"))).toBe(true);
		expect(rows.some((r) => r.includes("Unfinished downloads"))).toBe(true);
		expect(rows.some((r) => r.includes("1 worktree is clean, pushed and idle"))).toBe(true);
		expect(rows.some((r) => r.includes("in Time Machine"))).toBe(true);
	});

	test("never offers dirty or unpushed worktrees, and never zips", () => {
		const dev = text(host.tree("screen:developer"));
		expect(dev).toContain("uncommitted change");
		expect(dev).toContain("commits not pushed");
		const all = text(host.tree("screen:overview"));
		expect(all).not.toContain("Photos (3).zip");
		expect(all).not.toContain("taxes-2025");
	});

	test("models show use from Ollama's log and oMLX's database, grouped by model", async () => {
		await host.open("screen:models");
		const t = find(host.tree("screen:models"), "models")!;
		const qwen = t.rows.filter((r) => text(r.group).includes("Qwen3.8 27B"));
		expect(qwen.length).toBeGreaterThanOrEqual(3);
		expect(text(t.rows.find((r) => r.id === "ollama:models:qwen3.5:4b"))).toContain("Ollama");
		expect(text(t.rows.find((r) => r.id.includes("Qwen3.8-27B-4bit")))).toContain("oMLX");
	});

	test("drives show the USB drive and the Ollama link risk", async () => {
		const d = text(host.tree("screen:drives"));
		expect(d).toContain("AI · external");
		expect(d).toContain("Ollama keeps its models here through the link at ~/.ollama/models.");
		expect(d).toContain("HFS+ can't share identical files");
	});
});

describe("declarations", () => {
	test("changes need approval; apply is destructive with a preview", () => {
		const a = host.declarations.actions;
		expect(a.apply).toMatchObject({ effect: "destructive", preview: true });
		expect(a.rescan.effect).toBe("write");
		expect(a.review.effect).toBe("view");
		expect(a["trust-profile"]).toMatchObject({ effect: "write", agent: false });
		expect(host.declarations.history).toEqual({ exclude: ["cache", "sandbox"] });
	});
});

describe("review and apply", () => {
	test("an agent's apply is previewed with the exact steps", async () => {
		const agent = "agent:test:overview";
		await host.open("screen:overview", agent);
		const sug = find(host.tree("screen:overview", agent), "suggestions")!.rows.find((r) => text(r.cells.title).includes("Unfinished downloads"))!;
		await host.event("screen:overview", "review", { rowId: sug.id }, { instance: agent, origin: "agent", agent: "test" });
		const p = await host.preview("screen:overview", "apply", { dialog: "review" }, { instance: agent, agent: "test" });
		expect(p.text).toContain("Runs **");
		expect(p.text).toContain("holding area");
		await host.event("screen:overview", "dialog-close", { dialog: "review" }, { instance: agent, origin: "agent", agent: "test" });
	});

	test("cloning the identical copy keeps both apps' files and frees space", async () => {
		const sug = find(host.tree("screen:overview"), "suggestions")!.rows.find((r) => text(r.cells.title).includes("Identical copy: Qwen3.8 27B"))!;
		await host.event("screen:overview", "review", { rowId: sug.id });
		const dialog = (host.tree("screen:overview") as Extract<Node, { type: "page" }>).dialog!;
		expect(dialog.title).toContain("Identical copy");
		expect(text(dialog)).toContain("cp -c (APFS clone)");
		const r = await host.event("screen:overview", "apply", { dialog: "review" });
		expect(r.handled).toBe(true);
		await until(() => !find(host.tree("screen:overview"), "suggestions")!.rows.some((x) => text(x.cells.title).includes("Identical copy: Qwen3.8 27B")) && idle(), 30_000);
		const home = join(dir, "sandbox", "home");
		expect(existsSync(join(home, ".lmstudio/models/mlx-community/Qwen3.8-27B-8bit/model-00001-of-00006.safetensors"))).toBe(true);
		expect(lstatSync(join(home, ".cache/huggingface/hub/models--mlx-community--Qwen3.8-27B-8bit/snapshots/abc123/model-00001-of-00006.safetensors")).isSymbolicLink()).toBe(true);
		await host.open("screen:holding");
		expect(text(host.tree("screen:holding"))).toContain("Applied 1 of 1 step");
	}, 60_000);

	test("unfinished downloads go to the holding area and can be restored", async () => {
		await until(() => idle());
		await until(() => !!find(host.tree("screen:overview"), "suggestions")?.rows.some((r) => text(r.cells.title).includes("Unfinished downloads")));
		const sug = find(host.tree("screen:overview"), "suggestions")!.rows.find((r) => text(r.cells.title).includes("Unfinished downloads"))!;
		await host.event("screen:overview", "review", { rowId: sug.id });
		await host.event("screen:overview", "apply", { dialog: "review" });
		const partial = join(dir, "sandbox", "home", ".cache/huggingface/hub/models--mlx-community--Qwen3.8-27B-8bit/blobs/e9d93d15.incomplete");
		await until(() => !existsSync(partial));
		await host.open("screen:holding");
		await until(() => (find(host.tree("screen:holding"), "holding")?.rows.length ?? 0) > 0);
		const held = find(host.tree("screen:holding"), "holding")!.rows.find((r) => text(r).includes("e9d93d15"))!;
		expect(held).toBeDefined();
		await until(() => idle("screen:holding"));
		const back = await host.event("screen:holding", "restore", { rowId: held.id });
		expect(back.handled).toBe(true);
		expect(back.error).toBeUndefined();
		expect(existsSync(partial)).toBe(true);
	}, 60_000);

	test("a dirty worktree is refused at apply time even if it was reviewed", async () => {
		await until(() => idle());
		await host.open("screen:developer");
		const row = find(host.tree("screen:developer"), "developer")!.rows.find((r) => r.id.includes("fix-cart"))!;
		await host.event("screen:developer", "review-item", { rowId: row.id });
		await host.event("screen:developer", "apply", { dialog: "review" });
		await until(() => text(host.tree("screen:holding")).includes("uncommitted changes"), 30_000);
		expect(existsSync(join(dir, "sandbox", "home", "worktrees", "shop", "fix-cart", "cart.ts"))).toBe(true);
	}, 60_000);

	test("kept items are never suggested, and keeping can be reverted", async () => {
		await until(() => idle());
		await host.open("screen:models");
		const id = "ollama:models:deepseek-r1:32b";
		const r = await host.event("screen:models", "keep", { rowId: id });
		expect(r.records[0]).toMatchObject({ row: id, field: "Kept", from: "No", to: "Yes" });
		expect(text(find(host.tree("screen:overview"), "suggestions"))).not.toContain("deepseek-r1:32b");
		const back = await host.revert({ row: id, name: "keep", revert: r.records[0]!.revert });
		expect(back.handled).toBe(true);
		const decisions = JSON.parse(readFileSync(join(dir, "decisions.json"), "utf8"));
		expect(decisions.keep[id]).toBeUndefined();
	});
});

describe("profiles", () => {
	test("an imported profile is validated, and its commands wait for trust", async () => {
		const bad = join(dir, "bad.json");
		writeFileSync(bad, JSON.stringify({ format: 1, id: "x", name: "X", revision: 1, locations: [{ id: "a", label: "A", paths: [{ path: "~/x" }], kind: "cache", restore: "redownload", reader: { type: "whole" } }], commands: { wipe: { argv: ["rm", "-rf", "/"], describe: "no" } } }));
		await host.open("screen:apps");
		await host.event("screen:apps", "import-profile", {});
		await host.event("screen:apps", "field", { form: "import", field: "path", value: bad });
		await host.event("screen:apps", "import-save", { dialog: "import" });
		expect(text(host.tree("screen:apps"))).toContain("its program must be one of the profile's app executables");
		expect(existsSync(join(dir, "profiles", "x.json"))).toBe(false);
	});
});
