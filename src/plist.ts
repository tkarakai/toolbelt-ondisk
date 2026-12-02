// A small reader for the XML property lists `diskutil info -plist` and app bundles print.
export type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue } | null;

export function parsePlist(xml: string): PlistValue {
	const tokens = [...xml.matchAll(/<(\/?)(dict|array|key|string|integer|real|true|false|date|data)(\s*\/)?>([^<]*)/g)];
	let i = 0;
	const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
	const value = (): PlistValue => {
		const t = tokens[i++];
		if (!t) return null;
		const [, close, tag, selfClosing, text = ""] = t;
		if (close) return null;
		switch (tag) {
			case "dict": {
				const out: Record<string, PlistValue> = {};
				if (selfClosing) return out;
				while (i < tokens.length) {
					const k = tokens[i]!;
					if (k[1] && k[2] === "dict") {
						i++;
						break;
					}
					i++;
					if (k[2] !== "key") continue;
					const name = unescape(k[4] ?? "");
					if (tokens[i]?.[2] === "key" && !tokens[i]?.[1]) i++; // closing </key> carries no text
					while (tokens[i] && tokens[i]![1] && tokens[i]![2] === "key") i++;
					out[name] = value();
				}
				return out;
			}
			case "array": {
				const out: PlistValue[] = [];
				if (selfClosing) return out;
				while (i < tokens.length) {
					const n = tokens[i]!;
					if (n[1] && n[2] === "array") {
						i++;
						break;
					}
					out.push(value());
				}
				return out;
			}
			case "string":
			case "date":
			case "data": {
				if (selfClosing) return "";
				const s = unescape(text);
				if (tokens[i]?.[1]) i++;
				return s;
			}
			case "integer":
			case "real": {
				const n = Number(text);
				if (tokens[i]?.[1]) i++;
				return n;
			}
			case "true":
				if (!selfClosing && tokens[i]?.[1]) i++;
				return true;
			case "false":
				if (!selfClosing && tokens[i]?.[1]) i++;
				return false;
		}
		return null;
	};
	while (i < tokens.length && tokens[i]![2] !== "dict" && tokens[i]![2] !== "array") i++;
	return value();
}
