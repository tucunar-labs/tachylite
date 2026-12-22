// Core plugin "Format converter" (`markdown-importer`): preview and convert common Markdown migrations across the vault
// or the active note. All conversion functions are pure and leave frontmatter, fenced code blocks and inline code intact.
import { MarkdownView, Modal, Notice, Setting, type App, type TFile } from "../../obsidian";
import { coreRibbon } from "./options";
import { addCommand, whileCoreEnabled, type CoreModule } from "./util";

const ID = "markdown-importer";

export type LinkConversionMode = "none" | "wikilink-to-markdown" | "markdown-to-wikilink";

export interface FormatConversionOptions {
  roamTasks?: boolean;
  bearHighlights?: boolean;
  htmlToMarkdown?: boolean;
  links?: LinkConversionMode;
}

export interface ConversionCounts {
  roamTasks: number;
  bearHighlights: number;
  htmlToMarkdown: number;
  wikilinkToMarkdown: number;
  markdownToWikilink: number;
  total: number;
}

export interface ConversionResult {
  output: string;
  changed: boolean;
  counts: ConversionCounts;
}

export interface VaultConversionItem {
  file: TFile;
  path: string;
  before: string;
  after: string;
  counts: ConversionCounts;
}

export interface VaultConversionPreview {
  scanned: number;
  changedFiles: VaultConversionItem[];
  counts: ConversionCounts;
}

export function emptyCounts(): ConversionCounts {
  return { roamTasks: 0, bearHighlights: 0, htmlToMarkdown: 0, wikilinkToMarkdown: 0, markdownToWikilink: 0, total: 0 };
}

function addCounts(dst: ConversionCounts, src: ConversionCounts): void {
  dst.roamTasks += src.roamTasks;
  dst.bearHighlights += src.bearHighlights;
  dst.htmlToMarkdown += src.htmlToMarkdown;
  dst.wikilinkToMarkdown += src.wikilinkToMarkdown;
  dst.markdownToWikilink += src.markdownToWikilink;
  dst.total += src.total;
}

export function hasActiveConversion(options: FormatConversionOptions): boolean {
  return !!(options.roamTasks || options.bearHighlights || options.htmlToMarkdown || (options.links && options.links !== "none"));
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const ASSET_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|pdf|mp3|wav|m4a|ogg|flac|mp4|webm|mov|csv|canvas|base|txt|html?)$/i;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Split a Markdown body (after frontmatter) into protected fenced code blocks and prose blocks. */
function splitFencedBlocks(body: string): { text: string; fenced: boolean }[] {
  const lines = body.match(/[^\r\n]*(?:\r?\n|$)/g) ?? [];
  const blocks: { text: string; fenced: boolean }[] = [];
  let buf = "";
  let fenceChar = "";
  let fenceLen = 0;

  const flush = (fenced: boolean) => { if (buf) { blocks.push({ text: buf, fenced }); buf = ""; } };

  for (const line of lines) {
    if (!line) continue;
    if (!fenceChar) {
      const m = FENCE_OPEN_RE.exec(line);
      if (m) {
        const marker = m[1];
        // Backtick info strings cannot contain backticks (CommonMark fenced code rule).
        if (marker[0] === "`" && line.slice(m[0].length).includes("`")) { buf += line; continue; }
        flush(false);
        fenceChar = marker[0];
        fenceLen = marker.length;
        buf = line;
      } else {
        buf += line;
      }
    } else {
      buf += line;
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*(?:\\r?\\n|$)`);
      if (closeRe.test(line)) { flush(true); fenceChar = ""; fenceLen = 0; }
    }
  }
  flush(!!fenceChar);
  return blocks;
}

/** Replace inline code spans with non-colliding placeholders so regexes preserve them and keep true line anchors. */
function maskInlineCode(text: string): { masked: string; restore: (s: string) => string } {
  let prefix = "\u0000TC_CODE_";
  while (text.includes(prefix)) prefix += "_";
  const saved: string[] = [];
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run++;
      const close = findClosingBackticks(text, i + run, run);
      if (close >= 0) {
        const token = `${prefix}${saved.length}\u0000`;
        saved.push(text.slice(i, close + run));
        out += token;
        i = close + run;
        continue;
      }
      out += text.slice(i, i + run);
      i += run;
      continue;
    }
    out += text[i++];
  }
  const restore = (s: string) => s.replace(new RegExp(`${prefix}(\\d+)\u0000`, "g"), (_m, idx) => saved[Number(idx)] ?? _m);
  return { masked: out, restore };
}

function findClosingBackticks(text: string, from: number, len: number): number {
  let i = from;
  while (i < text.length) {
    // Do not cross a blank line (paragraph boundary).
    if (text[i] === "\n" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) return -1;
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") run++;
      if (run === len) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function convertProse(input: string, options: FormatConversionOptions, counts: ConversionCounts): string {
  const { masked, restore } = maskInlineCode(input);
  let out = masked;

  if (options.roamTasks) {
    // Bullet-prefixed Roam tasks first: `- {{[[TODO]]}} task` -> `- [ ] task`.
    out = out.replace(/^([ \t]*)[-*+][ \t]+\{\{\[\[(TODO|DONE)\]\]\}\}/gm, (_m, indent: string, kind: string) => {
      counts.roamTasks++;
      return `${indent}- [${kind === "DONE" ? "x" : " "}]`;
    });
    // Standalone Roam task tokens anywhere else in prose.
    out = out.replace(/\{\{\[\[(TODO|DONE)\]\]\}\}/g, (_m, kind: string) => {
      counts.roamTasks++;
      return `- [${kind === "DONE" ? "x" : " "}]`;
    });
  }

  if (options.bearHighlights) {
    out = out.replace(/(?<![\p{L}\p{N}_:])::([^\s:\r\n]|[^\s:\r\n](?:(?!::)[^\r\n])*?[^\s:\r\n])::(?![\p{L}\p{N}_:])/gu, (_m, inner: string) => {
      counts.bearHighlights++;
      return `==${inner}==`;
    });
  }

  if (options.htmlToMarkdown) {
    out = out.replace(/<(b|strong)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi, (m, _tag: string, inner: string) => {
      if (!inner.trim() || /\r?\n\r?\n/.test(inner)) return m;
      counts.htmlToMarkdown++;
      return `**${inner}**`;
    });
    out = out.replace(/<(i|em)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi, (m, _tag: string, inner: string) => {
      if (!inner.trim() || /\r?\n\r?\n/.test(inner)) return m;
      counts.htmlToMarkdown++;
      return `*${inner}*`;
    });
    out = out.replace(/<a\s+[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi,
      (m, dq: string | undefined, sq: string | undefined, bare: string | undefined, inner: string) => {
        const href = (dq ?? sq ?? bare ?? "").trim();
        if (!href || !inner.trim() || /\r?\n\r?\n/.test(inner)) return m;
        counts.htmlToMarkdown++;
        return `[${inner}](${href})`;
      });
  }

  if (options.links === "wikilink-to-markdown") {
    out = out.replace(/(?<!!)\[\[([^\]\r\n]+)\]\]/g, (m, inner: string) => {
      let pipe = inner.indexOf("|");
      let escapedPipe = false;
      if (pipe > 0 && inner[pipe - 1] === "\\") escapedPipe = true;
      const rawTarget = (pipe >= 0 ? inner.slice(0, escapedPipe ? pipe - 1 : pipe) : inner).trim();
      const alias = pipe >= 0 ? inner.slice(pipe + 1) : undefined;
      if (!rawTarget) return m;
      const hash = rawTarget.indexOf("#");
      const filePart = hash >= 0 ? rawTarget.slice(0, hash) : rawTarget;
      const hashPart = hash >= 0 ? rawTarget.slice(hash + 1) : "";
      let dest: string;
      if (!filePart) {
        dest = `#${hashPart.replace(/ /g, "%20")}`;
      } else {
        const withExt = /\.md$/i.test(filePart) || ASSET_EXT_RE.test(filePart) ? filePart : `${filePart}.md`;
        dest = withExt.replace(/ /g, "%20") + (hash >= 0 ? `#${hashPart.replace(/ /g, "%20")}` : "");
      }
      const label = alias !== undefined ? alias : (!filePart && hash >= 0 ? hashPart : rawTarget);
      counts.wikilinkToMarkdown++;
      return `[${label}](${dest})`;
    });
  } else if (options.links === "markdown-to-wikilink") {
    out = out.replace(/(?<!!)\[([^\]\r\n]+)\]\(([^)\r\n]+)\)/g, (m, label: string, rawDest: string) => {
      let dest = rawDest.trim();
      if (dest.startsWith("<") && dest.endsWith(">")) dest = dest.slice(1, -1).trim();
      if (!dest || URL_SCHEME_RE.test(dest)) return m;
      const hash = dest.indexOf("#");
      const filePart = hash >= 0 ? dest.slice(0, hash) : dest;
      const hashPart = hash >= 0 ? dest.slice(hash + 1) : "";
      if (!/\.md$/i.test(filePart)) return m;
      const base = safeDecode(filePart).replace(/\.md$/i, "");
      if (!base) return m;
      const target = hash >= 0 ? `${base}#${safeDecode(hashPart)}` : base;
      counts.markdownToWikilink++;
      return label === target ? `[[${target}]]` : `[[${target}|${label}]]`;
    });
  }

  return restore(out);
}

/** Pure Markdown migration converter. Leaves frontmatter, fenced code blocks and inline code untouched. */
export function convertMarkdown(text: string, options: FormatConversionOptions = {}): ConversionResult {
  const counts = emptyCounts();
  if (!hasActiveConversion(options) || !text) return { output: text, changed: false, counts };

  const fmMatch = FRONTMATTER_RE.exec(text);
  const fm = fmMatch ? fmMatch[0] : "";
  const body = fm ? text.slice(fm.length) : text;

  const output = fm + splitFencedBlocks(body).map((b) => (b.fenced ? b.text : convertProse(b.text, options, counts))).join("");
  counts.total = counts.roamTasks + counts.bearHighlights + counts.htmlToMarkdown + counts.wikilinkToMarkdown + counts.markdownToWikilink;
  return { output, changed: output !== text, counts };
}

/** Preview changes across the given Markdown files (defaults to every Markdown file in the vault). */
export async function previewVaultConversion(
  app: App,
  options: FormatConversionOptions,
  files: TFile[] = app.vault.getMarkdownFiles(),
): Promise<VaultConversionPreview> {
  const counts = emptyCounts();
  const changedFiles: VaultConversionItem[] = [];
  if (!hasActiveConversion(options)) return { scanned: files.length, changedFiles, counts };
  for (const file of files) {
    const before = await app.vault.read(file);
    const res = convertMarkdown(before, options);
    if (!res.changed) continue;
    addCounts(counts, res.counts);
    changedFiles.push({ file, path: file.path, before, after: res.output, counts: res.counts });
  }
  return { scanned: files.length, changedFiles, counts };
}

/** Write previewed conversions to disk, skipping files whose content changed since the preview. Returns modified count. */
export async function applyVaultConversion(app: App, preview: VaultConversionPreview): Promise<number> {
  let modified = 0;
  for (const item of preview.changedFiles) {
    const current = await app.vault.read(item.file);
    if (current !== item.before) continue;
    await app.vault.modify(item.file, item.after);
    modified++;
  }
  return modified;
}

/** Preview and apply conversions across the given files (defaults to the entire vault). */
export async function convertVault(
  app: App,
  options: FormatConversionOptions,
  files?: TFile[],
): Promise<{ scanned: number; modified: number; counts: ConversionCounts }> {
  const preview = await previewVaultConversion(app, options, files);
  const modified = await applyVaultConversion(app, preview);
  return { scanned: preview.scanned, modified, counts: preview.counts };
}

/** First changed line pair for a compact modal preview. */
function firstChangedLine(before: string, after: string): { before: string; after: string } | null {
  const a = before.split(/\r?\n/), b = after.split(/\r?\n/);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return { before: a[i] ?? "", after: b[i] ?? "" };
  }
  return null;
}

export class FormatConverterModal extends Modal {
  options: FormatConversionOptions = {
    roamTasks: true,
    bearHighlights: true,
    htmlToMarkdown: false,
    links: "none",
  };
  targetScope: "vault" | "active" = "vault";
  previewEl!: HTMLElement;
  convertBtn!: HTMLButtonElement;
  private lastPreview: VaultConversionPreview | null = null;
  private busy = false;

  constructor(app: App) { super(app); }

  private targetFiles(): TFile[] {
    if (this.targetScope === "active") {
      const f = this.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? this.app.workspace.getActiveFile();
      return f && f.extension === "md" ? [f] : [];
    }
    return this.app.vault.getMarkdownFiles();
  }

  private invalidatePreview(): void {
    this.lastPreview = null;
    if (this.previewEl) this.previewEl.empty();
    if (this.convertBtn) this.convertBtn.disabled = !hasActiveConversion(this.options);
  }

  onOpen(): void {
    this.modalEl.addClass("mod-format-converter");
    this.setTitle("Format converter");
    const c = this.contentEl;
    c.createEl("p", { cls: "u-muted", text: "Convert Markdown syntax from other apps. Frontmatter, code blocks and inline code are left untouched." });

    const activeFile = this.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? this.app.workspace.getActiveFile();
    if (activeFile && activeFile.extension === "md") {
      new Setting(c).setName("Scope").addDropdown((d) =>
        d.addOptions({ vault: "Entire vault", active: `Active note (${activeFile.basename})` })
          .setValue(this.targetScope)
          .onChange((v) => { this.targetScope = v === "active" ? "active" : "vault"; this.invalidatePreview(); }));
    }

    new Setting(c)
      .setName("Roam task markers")
      .setDesc("Convert {{[[TODO]]}} and {{[[DONE]]}} to - [ ] and - [x].")
      .addToggle((t) => t.setValue(!!this.options.roamTasks).onChange((v) => { this.options.roamTasks = v; this.invalidatePreview(); }));

    new Setting(c)
      .setName("Bear highlights")
      .setDesc("Convert ::highlight:: to ==highlight==.")
      .addToggle((t) => t.setValue(!!this.options.bearHighlights).onChange((v) => { this.options.bearHighlights = v; this.invalidatePreview(); }));

    new Setting(c)
      .setName("HTML inline tags")
      .setDesc("Convert <b>, <strong>, <i>, <em> and <a> tags to Markdown.")
      .addToggle((t) => t.setValue(!!this.options.htmlToMarkdown).onChange((v) => { this.options.htmlToMarkdown = v; this.invalidatePreview(); }));

    new Setting(c)
      .setName("Link format")
      .setDesc("Convert between wikilinks and standard Markdown links.")
      .addDropdown((d) =>
        d.addOptions({
          none: "Keep unchanged",
          "wikilink-to-markdown": "Wikilinks → Markdown links",
          "markdown-to-wikilink": "Markdown links → Wikilinks",
        })
          .setValue(this.options.links ?? "none")
          .onChange((v) => { this.options.links = v as LinkConversionMode; this.invalidatePreview(); }));

    this.previewEl = c.createDiv({ cls: "format-converter-preview" });

    const bar = c.createDiv({ cls: "modal-button-container" });
    bar.createEl("button", { text: "Preview" }).addEventListener("click", () => { void this.runPreview(); });
    this.convertBtn = bar.createEl("button", { cls: "mod-cta", text: "Convert" });
    this.convertBtn.addEventListener("click", () => { void this.runConvert(); });
    bar.createEl("button", { cls: "mod-cancel", text: "Cancel" }).addEventListener("click", () => this.close());
  }

  async runPreview(): Promise<VaultConversionPreview | null> {
    if (this.busy) return null;
    if (!hasActiveConversion(this.options)) {
      this.previewEl.empty();
      this.previewEl.createDiv({ cls: "format-converter-empty", text: "Enable at least one conversion option." });
      return null;
    }
    this.busy = true;
    try {
      const preview = await previewVaultConversion(this.app, this.options, this.targetFiles());
      this.lastPreview = preview;
      this.renderPreview(preview);
      return preview;
    } finally {
      this.busy = false;
    }
  }

  private renderPreview(preview: VaultConversionPreview): void {
    const el = this.previewEl;
    el.empty();
    const noteWord = (n: number) => `${n} note${n === 1 ? "" : "s"}`;
    const repWord = (n: number) => `${n} replacement${n === 1 ? "" : "s"}`;
    if (!preview.changedFiles.length) {
      el.createDiv({ cls: "format-converter-empty", text: `No changes in ${noteWord(preview.scanned)}.` });
      this.convertBtn.disabled = true;
      return;
    }
    this.convertBtn.disabled = false;
    el.createDiv({
      cls: "format-converter-summary",
      text: `${preview.changedFiles.length} of ${noteWord(preview.scanned)} would change (${repWord(preview.counts.total)}).`,
    });
    const list = el.createDiv({ cls: "format-converter-list" });
    for (const item of preview.changedFiles) {
      const row = list.createDiv({ cls: "format-converter-item", attr: { "data-path": item.path } });
      const head = row.createDiv({ cls: "format-converter-item-head" });
      head.createSpan({ cls: "format-converter-item-path", text: item.path });
      head.createSpan({ cls: "format-converter-item-count", text: repWord(item.counts.total) });
      const diff = firstChangedLine(item.before, item.after);
      if (diff) {
        const pre = row.createDiv({ cls: "format-converter-diff" });
        pre.createDiv({ cls: "diff-line mod-removed", text: diff.before });
        pre.createDiv({ cls: "diff-line mod-added", text: diff.after });
      }
    }
  }

  async runConvert(): Promise<number> {
    if (this.busy) return 0;
    if (!hasActiveConversion(this.options)) {
      new Notice("Enable at least one conversion option.");
      return 0;
    }
    this.busy = true;
    try {
      const preview = this.lastPreview ?? await previewVaultConversion(this.app, this.options, this.targetFiles());
      const modified = await applyVaultConversion(this.app, preview);
      this.lastPreview = null;
      this.previewEl.empty();
      const text = modified
        ? `Converted ${modified} note${modified === 1 ? "" : "s"} (${preview.counts.total} replacement${preview.counts.total === 1 ? "" : "s"}).`
        : "No notes needed conversion.";
      this.previewEl.createDiv({ cls: "format-converter-summary", text });
      this.convertBtn.disabled = true;
      new Notice(text);
      return modified;
    } finally {
      this.busy = false;
    }
  }
}

export const formatConverter: CoreModule = {
  id: ID,
  install(app) {
    return whileCoreEnabled(app, ID, () => {
      const open = () => new FormatConverterModal(app).open();
      const offs = [
        coreRibbon(app, ID, "lucide-replace", "Open format converter", open),
        addCommand(app, { id: "markdown-importer:open", name: "Format converter: Open format converter", icon: "lucide-replace", callback: open }),
      ];
      return () => offs.forEach((f) => f());
    });
  },
};
