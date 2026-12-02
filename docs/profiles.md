# App profiles

A profile is what OnDisk knows about one app, as JSON. Built-in profiles live in
[profiles/](../profiles/) and are bundled into the plugin. People import profiles from the Apps
screen (they're copied to the plugin's data folder) and export any profile to Downloads.

An imported profile replaces a built-in one with the same `id` when its `revision` is at least as
high. Its commands run only after the person trusts that revision (Apps → Trust its commands);
until then its items have no removal. Untrusted, invalid or outdated profiles never run anything.

## Shape

```json
{
  "format": 1,
  "id": "ollama",
  "name": "Ollama",
  "revision": 1,
  "description": "Local models pulled with Ollama.",
  "app": {
    "bundles": ["/Applications/Ollama.app"],
    "executables": ["ollama"],
    "processes": ["ollama", "Ollama"],
    "version": ["ollama", "--version"]
  },
  "tested": "0.12 – 0.14",
  "locations": [
    {
      "id": "models",
      "label": "Models",
      "paths": [{ "env": "OLLAMA_MODELS" }, { "path": "~/.ollama/models" }],
      "kind": "models",
      "restore": "redownload",
      "reader": { "type": "ollama", "format": "gguf" },
      "expect": ["manifests", "blobs"],
      "usage": [{ "type": "log", "files": "~/.ollama/logs/server*.log", "pattern": "time=(?<time>\\S+).*?\\bmodel=(?<model>\\S+)" }],
      "remove": { "action": "rm" },
      "backup": "exclude"
    }
  ],
  "commands": {
    "rm": { "argv": ["ollama", "rm", "{tag}"], "requires": "running", "describe": "Removes the model through Ollama. Pull it again to get it back." }
  }
}
```

## Fields

- `format`: 1. `id`: lowercase letters, digits and dashes. `name`: up to 80 characters.
  `revision`: a whole number from 1; raise it with every change.
- `app.bundles`: app bundles meaning it's installed. `app.executables`: program names looked up in
  the usual folders (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.bun/bin`, `~/.local/bin`,
  `~/.lmstudio/bin`…) or paths, including `*` patterns (newest match wins), such as
  `~/.nvm/versions/node/*/bin/npm`. `app.processes`: names as `ps -axo comm` shows their last path
  part, for `requires`. `app.version`: a command printing the version.
- `tested`: the app versions the profile was checked with; shown, not enforced.
- `usage` (profile level): evidence this app leaves about models other apps store. It applies only
  to locations whose `sharedWith` names this profile (LM Studio's models list `omlx`).

### Locations

- `paths`: sources tried in order; the first existing folder wins. `{ "path": "~/x" }` (absolute or
  `~`), `{ "env": "NAME", "suffix": "/hub" }` (what apps launched from the Dock see, then the
  shell's), `{ "json": "~/.app/settings.json", "key": "downloadsFolder", "suffix": "" }` (dotted
  key, `[0]` picks an array element).
- `kind`: `models`, `cache` or `data`. `restore`: `instant`, `rebuild`, `redownload` or
  `irreplaceable`.
- `reader.type`:

  | Reader | Reads |
  | --- | --- |
  | `ollama` | `manifests/<registry>/<namespace>/<model>/<tag>` and `blobs/`; one item per tag, shared blobs counted once in `unique`; unfinished and unused blobs |
  | `hf-hub` | `models--org--name` repos with snapshots linking into `blobs/` (digests from blob names); `.incomplete` parts |
  | `model-dirs` | a folder per model, `depth` levels deep (LM Studio: 2) |
  | `model-files` | files by `extensions`, split files (`-00001-of-00003`) as one item, missing parts as unfinished |
  | `entries` | each folder in the location as one item (per-model caches); a trailing hash is dropped from names |
  | `whole` | the location as one item |
  | `docker` | Docker's reclaimable images, build cache, volumes and containers through `docker system df` |

  `reader.format` (`gguf`, `mlx`, `safetensors`) names the format when the files don't.
- `expect`: relative paths that must exist; if any is missing the profile is shown as out of date
  and its location is sized only. Use it so an app's new layout never meets an old reader.
- `usage`: `{ "type": "log", "files", "pattern", "timeFromPath"? }` (a regular expression with a
  `model` group and optionally `time`; files up to 32 MB; `timeFromPath` dates lines from the
  file's path) or `{ "type": "sqlite", "file", "query" }` (one read-only `SELECT` returning `model`,
  `last` in epoch ms and `count`). Names match items by letters and digits only, so
  `lfm3-1.7b-mlx@8bit` matches the folder `LFM3-1.7B-MLX-8bit`.
- `remove`: `{ "action": "<command>" }` (the item's `{tag}` and similar fill the arguments) or
  `{ "hold": true }` (moved to the holding area).
- `clean`: `{ "action": "<command>", "minBytes"? }`, a cleanup for the whole location.
- `sharedWith`: other profiles that read this location.
- `backup`: `"exclude"` for re-downloadable data OnDisk may suggest keeping out of Time Machine.

### Commands

`argv` is a list of words, never a shell string. Its program must be one of `app.executables`; no
shell characters (`; & | $ < >` and backquote); placeholders are whole words like `{tag}` and their
values can't start with a dash. `requires`: `running` (a CLI that talks to the app's server) or
`stopped`. `describe`: what it does, shown in reviews.

## Updating a profile when an app changes

1. Export the profile, or edit `profiles/<id>.json` in this repository.
2. Change the paths, `expect`, usage patterns or commands; raise `revision`; update `tested`.
3. Import it on the Apps screen and check the Apps and Models screens on a sandboxed or read-only
   scan. Trust it if it has commands.
4. For built-in profiles, open a PR here; `test/units.test.ts` validates every built-in profile.

A new kind of storage needs a new reader: add it to `src/readers.ts`, `ReaderType` in
`src/profiles/schema.ts` and the table above.
