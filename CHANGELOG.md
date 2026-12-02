# Changelog

## Unreleased

## 0.1.0-rc.1 — 2026-12-02
- First version: OnDisk shows what's on your disks and USB drives and suggests how to reclaim space, asking before anything changes.
- **Overview:** free space on every drive, what's safe to reclaim, a runway forecast once a week of scans exists, ranked suggestions, and where the internal disk's space goes by owner (models, Docker, build output, projects, caches, app data, your files).
- **Models:** every local model across Ollama, LM Studio, Hugging Face, llama.cpp and oMLX, grouped by model whatever the app or format, with use from the apps' own records (Ollama's logs, oMLX's usage database, LM Studio's logs). It finds identical copies and makes them share their disk blocks (APFS clones, both apps keep working), copies of the same model nobody uses, older generations, unfinished downloads and caches of unused models.
- **Drives:** each drive's format, connection, Spotlight and Time Machine state, apps that keep their files on a USB drive (and what happens when it's unplugged), a catalogue of drives that aren't connected, keeping downloadable models out of Time Machine, and moving cold models to a USB drive with a link back.
- **Developer:** worktrees offered only when git says they're clean, pushed and without stashes, and nothing is working in them (ones T3 Code or Orca made are left unchecked, since removing them there keeps those apps in sync); build output of idle projects; Docker's unused images and build cache; package caches cleaned with each tool's own command.
- **Review and holding area:** every change goes through a review listing each step, exactly how it's done and the checks that run first. Files move to a holding area on the same drive and can be restored for 14 days; apps' own removals (ollama rm, docker prune) say they're undone by downloading again. Keep an item to never see it suggested, or hide a suggestion for 30 days; both can be reverted from your history.
- **App profiles:** what OnDisk knows about each app is a JSON profile (where its files are, what restores them, what says they're used, how the app removes things). Import and export profiles; an imported profile's commands run only after you trust them, and a profile whose app changed its layout turns read-only instead of guessing.
- Agents can read every screen and propose changes; applying always asks you, with the exact steps in the approval.
- Sandbox mode uses a scratch home with fake drives and apps.
- Requires Toolbelt 0.15.0 (SDK 0.12.0).
