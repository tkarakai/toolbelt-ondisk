// Runs the built archive the way ToolBelt does: extracted into a temporary folder with no source
// checkout or node_modules, a fresh data folder and TOOLBELT_SANDBOX=1. It probes, starts active,
// waits for the sandbox scan, opens every screen, checks each tree and the lines, then
// prepares and shuts down. Nothing outside the temporary folder is read or changed.
import { $ } from "bun";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePackageManifest } from "@toolbelt/sdk/package";
import type { Line } from "@toolbelt/sdk";
import { checkLines, validateTree } from "@toolbelt/sdk/validation";

const version = JSON.parse(await Bun.file("toolbelt.json").text()).version;
const archive = `artifacts/toolbelt-ondisk-${version}-portable.tar.gz`;
const root = mkdtempSync(join(tmpdir(), "ondisk-package-"));
try {
	const pkg = join(root, "package");
	const data = join(root, "data");
	mkdirSync(pkg);
	mkdirSync(data);
	await $`tar -xzf ${archive} -C ${pkg}`;
	const m = parsePackageManifest(await Bun.file(join(pkg, "toolbelt.json")).json());
	if (m.agent.access !== "act" || m.screens.length !== 7 || !m.capabilities.required.includes("ui.lines")) throw Error("Expected seven screens, lines and agent access act");
	const run = async (mode: "probe" | "active") => {
		const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TOOLBELT_PLUGIN: m.id, TOOLBELT_PLUGIN_VERSION: m.version, TOOLBELT_DATA_DIR: data, TOOLBELT_PACKAGE_ROOT: pkg, TOOLBELT_LIFECYCLE_MODE: mode, TOOLBELT_SANDBOX: "1" };
		const proc = Bun.spawn([process.execPath, join(pkg, "index.js")], { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "inherit", timeout: 120_000 });
		const send = (msg: unknown) => proc.stdin.write(JSON.stringify(msg) + "\n");
		send({ type: "hello", protocol: 3, capabilities: [...m.capabilities.required, ...m.capabilities.optional], plugin: { id: m.id }, host: { name: "verify", version: "0.20.0" } });
		const surfaces = m.screens.map((s) => `screen:${s.id}`);
		let lines: Line[] | undefined;
		const seen = new Set<string>();
		let buffer = "";
		let step = "ready";
		for await (const bytes of proc.stdout) {
			buffer += new TextDecoder().decode(bytes);
			for (let at; (at = buffer.indexOf("\n")) >= 0; ) {
				const line = buffer.slice(0, at);
				buffer = buffer.slice(at + 1);
				if (!line) continue;
				const msg = JSON.parse(line);
				if (msg.type === "ready" && step === "ready") {
					if (mode === "probe") {
						step = "prepare";
						send({ type: "prepare", requestId: "verify", reason: "upgrade" });
					} else {
						step = "scan";
						send({ type: "open", surface: "screen:overview", instance: "person" });
					}
				}
				if (msg.type === "lines") {
					const checked = checkLines(msg.lines);
					if (checked.problems.length) throw Error(`Lines the host would drop: ${checked.problems.join("; ")}`);
					lines = checked.lines;
				}
				if (msg.type === "render") {
					validateTree(msg.tree);
					const text = JSON.stringify(msg.tree);
					if (step === "scan" && msg.surface === "screen:overview" && msg.tree.summary?.startsWith("Scanned")) {
						if (!text.includes("Identical copy") || !text.includes("Sandbox: fake drives and apps")) throw Error("The sandbox scan should find the identical copy");
						step = "screens";
						for (const s of surfaces) send({ type: "open", surface: s, instance: "person" });
					}
					if (step === "screens") {
						seen.add(msg.surface);
						if (surfaces.every((s) => seen.has(s))) {
							if (!lines?.some((l) => l.urgency === "later" && l.actions?.some((a) => a.id === "review" && a.leaves))) throw Error("The sandbox scan should send suggestion lines with a Review button");
							step = "prepare";
							send({ type: "prepare", requestId: "verify", reason: "upgrade" });
						}
					}
				}
				if (msg.type === "prepared") {
					if (!msg.ready) throw Error("Expected readiness");
					step = "done";
					send({ type: "shutdown" });
					proc.stdin.end();
				}
			}
		}
		if ((await proc.exited) !== 0 || step !== "done") throw Error(`Package contract failed in ${mode} mode at ${step}`);
	};
	await run("probe");
	await run("active");
	console.log("Clean package: probe, the sandbox scan, every screen and the lines, prepare and shutdown pass.");
} finally {
	rmSync(root, { recursive: true, force: true });
}
