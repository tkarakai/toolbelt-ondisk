// Model identity from names: the same model is called "Qwen3.8-27B-8bit" in LM Studio,
// "qwen3.8:27b-mlx" in Ollama and "models--mlx-community--Qwen3.8-27B-8bit" in the Hugging Face
// cache. Parsing is heuristic and only groups and labels models; nothing is removed on a guess.
import type { ModelIdentity } from "./model";

const QUANT = /^(q\d(_[a-z0-9]+)*|iq\d(_[a-z0-9]+)*|\d+bit|bf16|fp16|f16|f32|fp8|int[48]|mxfp[48]|nvfp4|awq|gptq|dwq)$/i;
const FORMAT_WORDS = new Set(["gguf", "mlx", "safetensors", "ggml", "coreml", "onnx"]);
const NOISE = new Set(["latest", "it", "hf", "model", "models", "community", "lmstudio", "unsloth", "ggml-org", "bartowski", "mlx-community", "library", "registry.ollama.ai", "hf.co", "of", "ud", "instruct", "chat", "moe"]);
const VARIANTS = new Set(["coder", "coding", "code", "vl", "vision", "embedding", "embed", "thinking", "thinker", "reasoning", "ocr", "audio", "omni", "asr", "tts", "safeguard", "mini", "small", "medium", "large", "turbo", "distil", "flash", "cascade"]);
/** A parameter count: 27b, 0.6b, 270m, e4b (effective), a3b (active, MoE). */
const PARAMS = /^(?:e)?(\d+(?:\.\d+)?)([bm])$/i;
const ACTIVE = /^a\d+(?:\.\d+)?b$/i;

/** Lowercase letters and digits only: names compare across apps this way. */
export const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export function parseModel(raw: string, hint?: ModelIdentity["format"]): ModelIdentity {
	// Keep the last meaningful path parts: "registry.ollama.ai/library/qwen3.6/27b-coding-mxfp8" → "qwen3.6 27b-coding-mxfp8".
	let name = raw
		.replace(/^models--/, "")
		.replace(/--/g, "/")
		.replace(/\.(gguf|safetensors|bin)$/i, "")
		.replace(/-\d{5}-of-\d{5}$/i, "");
	// Readers pass names without the publisher ("Qwen3.8-27B-8bit", "qwen3.8:27b-mlx").
	const parts = name.split(/[/:]/).filter((p) => p && !NOISE.has(p.toLowerCase()));
	// llama.cpp caches name files "<org>_<repo>_<file>": keep the file part.
	name = parts.join("-").replace(/^[A-Za-z0-9.-]+_[A-Za-z0-9.-]+-GGUF_/i, "");
	// Quantizations keep their underscores (Q4_K_M), so take them out before splitting words.
	let quant: string | undefined;
	name = name.replace(/(^|[-_.\s])(i?q\d(?:_[a-z0-9]+)*)(?=$|[-_.\s])/i, (_, lead: string, q: string) => {
		quant = q.toLowerCase();
		return lead;
	});
	const words = name
		.replace(/_(?=[A-Za-z])/g, "-")
		.split(/[-\s]+/)
		.filter(Boolean);
	let params: string | undefined;
	let format: ModelIdentity["format"] = hint ?? "other";
	const variant: string[] = [];
	const rest: string[] = [];
	for (const w of words) {
		const lower = w.toLowerCase();
		if (FORMAT_WORDS.has(lower)) {
			if (lower === "gguf" || lower === "mlx" || lower === "safetensors") format = lower;
			continue;
		}
		if (QUANT.test(w)) {
			quant ??= lower;
			continue;
		}
		const p = w.match(PARAMS);
		if (p) {
			params ??= `${p[1]}${p[2]!.toLowerCase()}`;
			continue;
		}
		if (ACTIVE.test(w)) continue;
		if (NOISE.has(lower)) continue;
		if (VARIANTS.has(lower)) {
			variant.push(lower === "coding" || lower === "code" ? "coder" : lower === "embed" ? "embedding" : lower);
			continue;
		}
		rest.push(lower);
	}
	// "qwen3.8" or "qwen2.5" and "gemma" + "4": base letters and a generation number.
	const head = rest.join("-");
	const m = head.match(/^([a-z][a-z-]*?)-?(\d+(?:\.\d+)?)(?:-|$)/);
	const base = m ? m[1]!.replace(/-$/, "") : head;
	const generation = m ? Number(m[2]) : undefined;
	// Words after the version stay part of the family: "qwen3.6-dflash2" is a draft model, not Qwen3.6.
	const tail = m ? head.slice(m[0].length).replace(/^-|-$/g, "") : "";
	const familyCore = m ? `${base}${generation}${tail ? `-${tail}` : ""}` : head;
	const family = [familyCore, ...[...new Set(variant)].sort()].filter(Boolean).join("-") || squash(raw);
	const display = [
		titleCase(familyCore || base),
		...[...new Set(variant)].map(titleCase),
		params ? params.toUpperCase() : undefined,
	]
		.filter(Boolean)
		.join(" ");
	return { family, base, generation, variant: [...new Set(variant)].sort(), params, quant, format, display };
}

const titleCase = (s: string) =>
	s
		.split("-")
		.map((w) => (/^gpt|^glm|^lfm|^oss$/i.test(w) ? w.replace(/^(gpt|glm|lfm|oss)/i, (x) => x.toUpperCase()) : w.charAt(0).toUpperCase() + w.slice(1)))
		.join("-")
		.replace(/^Qwq/, "QwQ");

/** Models that are the same model (any format or quantization): family and size. */
export const sameModel = (a: ModelIdentity, b: ModelIdentity) => a.family === b.family && (a.params ?? "") === (b.params ?? "");

/** A group key for the Models screen: one group per model and size. */
export const modelKey = (m: ModelIdentity) => `${m.family}:${m.params ?? "?"}`;

/**
 * `older` is an earlier generation of a family that `newer` continues (qwen2.5-coder → qwen3-coder):
 * same base and variant words, a higher generation. Shown as a hint, never removed on its own.
 */
export const supersedes = (newer: ModelIdentity, older: ModelIdentity) =>
	newer.base === older.base &&
	newer.base !== "" &&
	newer.variant.join() === older.variant.join() &&
	newer.generation !== undefined &&
	older.generation !== undefined &&
	newer.generation > older.generation;
