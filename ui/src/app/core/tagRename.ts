// Rename a tag across the vault: inline tags in note bodies and `tags`/`tag` properties, including nested children.
import { type App, TFile } from "../../obsidian";

export const foldTag = (s: string) => s.normalize("NFC").toLowerCase();

export function validateTagName(name: string): string | null {
  const n = name.replace(/^#/, "");
  if (!n) return "A tag cannot be empty.";
  if (!/^[\p{L}\p{M}\p{N}_\-/]+$/u.test(n)) return "Tags may only contain letters, numbers, underscores, hyphens and slashes.";
  if (/^\d+$/.test(n.replace(/\//g, ""))) return "A tag must contain at least one non-numerical character.";
  if (n.split("/").some((s) => !s)) return "A tag cannot have empty parts.";
  return null;
}

/** `#old` -> `#new`, keeping the tail of nested tags (`#old/sub` -> `#new/sub`); null when it is not `old` or below it. */
function renamed(tag: string, from: string, to: string): string | null {
  const body = tag.replace(/^#/, "");
  const fb = foldTag(body), ff = foldTag(from);
  if (fb === ff) return to;
  if (fb.startsWith(ff + "/")) {
    const segs = from.split("/").length;
    return to + "/" + body.split("/").slice(segs).join("/");
  }
  return null;
}

/** Rename a frontmatter tag token while preserving surrounding whitespace and an optional leading `#`. */
function mapFrontMatterTag(raw: string, from: string, to: string): string {
  const m = /^(\s*)(#?)([\s\S]*?)(\s*)$/.exec(raw);
  if (!m) return raw;
  const [, lead, hash, core, trail] = m;
  const next = renamed(core, from, to);
  return next === null ? raw : lead + hash + next + trail;
}

const isTagKey = (k: string) => /^tags?$/i.test(k);

/** Returns how many notes changed. */
export async function renameTag(app: App, fromTag: string, toTag: string): Promise<number> {
  const from = fromTag.replace(/^#/, ""), to = toTag.replace(/^#/, "");
  if (!from || !to || from === to) return 0;
  let changed = 0;
  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    if (!cache) continue;
    const hits = (cache.tags ?? []).filter((t) => renamed(t.tag, from, to) !== null);
    const fm = cache.frontmatter;
    const has = (v: unknown) =>
      (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : []).some(
        (x) => typeof x === "string" && mapFrontMatterTag(x, from, to) !== x,
      );
    const hasFm = !!fm && Object.keys(fm).some((k) => isTagKey(k) && has(fm[k]));
    if (!hits.length && !hasFm) continue;

    const view = app.workspace
      .getLeavesOfType("markdown")
      .map((l) => l.view as any)
      .find((v) => v?.file?.path === file.path && v.editor && typeof v.save === "function");

    let touched = false;
    let inlineChanged = false;
    if (hits.length) {
      const text = view ? (view.editor.getValue() as string) : await app.vault.read(file);
      const sorted = [...hits].sort((a, b) => a.position.start.offset - b.position.start.offset);
      const replacements: { from: number; to: number; insert: string }[] = [];
      let prevEnd = -1;
      for (const t of sorted) {
        const at = t.position.start.offset;
        const end = at + t.tag.length;
        if (at < prevEnd) continue; // skip duplicate/overlapping cache entries
        if (text.slice(at, end) !== t.tag) continue; // the note changed since it was indexed
        const next = "#" + renamed(t.tag, from, to);
        if (next === t.tag) continue;
        replacements.push({ from: at, to: end, insert: next });
        prevEnd = end;
      }
      if (replacements.length) {
        inlineChanged = true;
        if (view) {
          const cm = view.editor.cm;
          if (cm) cm.dispatch({ changes: replacements });
          else {
            let out = text;
            for (let i = replacements.length - 1; i >= 0; i--) {
              const r = replacements[i];
              out = out.slice(0, r.from) + r.insert + out.slice(r.to);
            }
            view.editor.setValue(out);
          }
          if (!hasFm) await view.save();
        } else {
          let out = text;
          for (let i = replacements.length - 1; i >= 0; i--) {
            const r = replacements[i];
            out = out.slice(0, r.from) + r.insert + out.slice(r.to);
          }
          await app.vault.modify(file, out);
        }
        touched = true;
      }
    }
    if (hasFm) {
      let fmChanged = false;
      await app.fileManager.processFrontMatter(file as TFile, (f) => {
        for (const key of Object.keys(f)) {
          if (!isTagKey(key)) continue;
          const v = f[key];
          if (Array.isArray(v)) {
            let arrChanged = false;
            const next = v.map((x) => {
              if (typeof x !== "string") return x;
              const r = mapFrontMatterTag(x, from, to);
              if (r !== x) arrChanged = true;
              return r;
            });
            if (arrChanged) { f[key] = next; fmChanged = true; }
          } else if (typeof v === "string") {
            const next = v.split(/([,\s]+)/).map((p, i) => (i % 2 ? p : mapFrontMatterTag(p, from, to))).join("");
            if (next !== v) { f[key] = next; fmChanged = true; }
          }
        }
      });
      if (fmChanged) touched = true;
      else if (inlineChanged && view) await view.save();
    }
    if (touched) changed++;
  }
  return changed;
}
