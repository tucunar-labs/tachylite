// Tag pane: rename across the vault, and refining the search from the tag menu.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setBackend } from "../src/ipc";
import { makeVault, type FakeVault } from "./helpers/backend";
import { startSession, type Session } from "../src/app/session";
import { renameTag, validateTagName } from "../src/app/core/tagRename";

let v: FakeVault;
let session: Session | null = null;

beforeEach(() => {
  document.body.innerHTML = ""; localStorage.clear();
  v = makeVault({
    "A.md": "---\ntags: [idea, other]\n---\nText #idea and #idea/sub, not #ideal.\n",
    "B.md": "---\ntag: Idea\n---\n#Idea/deep end\n",
    "C.md": "---\ntags: \"idea, keep\"\n---\nplain\n",
    "D.md": "#unrelated\n",
  });
  setBackend(async (cmd, a) => {
    switch (cmd) {
      case "meta_backlinks": case "meta_tags": return {};
      case "vault_search": return [];
      case "launch_args": return { vault: null, script: null };
      case "log_frontend": return null;
      default: return v.backend(cmd, a);
    }
  });
});
afterEach(async () => { await session?.stop(); session = null; v.cleanup(); document.body.innerHTML = ""; });

const read = (rel: string) => fs.readFileSync(path.join(v.root, rel), "utf8");

async function boot() {
  session = await startSession((await v.backend("vault_info")) as any, document.body.appendChild(document.createElement("div")));
  const app = session.app;
  await vi.waitFor(() => expect(app.metadataCache.getFileCache(app.vault.getFileByPath("B.md")!)?.tags?.length).toBe(1));
  return app;
}

describe("renameTag", () => {
  it("validates names like Obsidian's tag rules", () => {
    expect(validateTagName("ok/nested_1-x")).toBeNull();
    expect(validateTagName("#prefixed/tag")).toBeNull();
    expect(validateTagName("café")).toBeNull();
    expect(validateTagName("cafe\u0301")).toBeNull(); // NFD combining acute accent
    expect(validateTagName("हिन्दी")).toBeNull(); // NFC script with combining marks
    expect(validateTagName("日本語/メモ")).toBeNull();
    expect(validateTagName("")).not.toBeNull();
    expect(validateTagName("#")).not.toBeNull();
    expect(validateTagName("has space")).not.toBeNull();
    expect(validateTagName("123")).not.toBeNull();
    expect(validateTagName("123/456")).not.toBeNull();
    expect(validateTagName("a//b")).not.toBeNull();
    expect(validateTagName("/leading")).not.toBeNull();
    expect(validateTagName("trailing/")).not.toBeNull();
  });

  it("renames inline tags, nested children and tag properties, leaving look-alikes alone", async () => {
    const app = await boot();
    const n = await renameTag(app, "idea", "plan");
    expect(n).toBe(3);
    expect(read("A.md")).toContain("tags:\n  - plan\n  - other");
    expect(read("A.md")).toContain("Text #plan and #plan/sub, not #ideal.");
    expect(read("B.md")).toContain("tag: plan");
    expect(read("B.md")).toContain("#plan/deep end");
    expect(read("C.md")).toMatch(/tags: "?plan, keep"?/);
    expect(read("D.md")).toBe("#unrelated\n");
  });

  it("handles nested prefix collisions, code blocks, inline code, URL fragments and escaped hashes", async () => {
    v.write("Scope.md", [
      "---",
      "Tags:",
      '  - " work "',
      '  - "#work/sub"',
      "  - workshop",
      "  - 42",
      "  - null",
      "TAG: Work",
      "---",
      "Real #work and #work/a/b, not #workshop or #homework.",
      "Inline `#work` and https://example.com/#work and [doc](#work) and \\#work.",
      "```md",
      "#work",
      "```",
      "",
    ].join("\n"));
    const app = await boot();
    const n = await renameTag(app, "work", "job");
    expect(n).toBe(1);
    const after = read("Scope.md");
    expect(after).toMatch(/  - ['"]? job ['"]?/);
    expect(after).toMatch(/  - ['"]?#job\/sub['"]?/);
    expect(after).toContain("  - workshop");
    expect(after).toContain("  - 42");
    expect(after).toMatch(/  -\s*\nTAG: job/);
    expect(after).toContain("TAG: job");
    expect(after).toContain("Real #job and #job/a/b, not #workshop or #homework.");
    expect(after).toContain("Inline `#work` and https://example.com/#work and [doc](#work) and \\#work.");
    expect(after).toContain("```md\n#work\n```");
  });

  it("preserves nested tails across Unicode NFC/NFD and case-fold length differences", async () => {
    v.write("Nfd.md", "---\ntags: [\"cafe\\u0301\", \"café/latte\"]\n---\n#cafe\u0301/sub and #café/espresso\n");
    v.write("DotI.md", "#\u0130/sub\n");
    const app = await boot();
    expect(await renameTag(app, "café", "tea")).toBe(1);
    expect(read("Nfd.md")).toContain("#tea/sub and #tea/espresso");
    expect(read("Nfd.md")).toContain("  - tea\n  - tea/latte");

    expect(await renameTag(app, "i\u0307", "x")).toBe(1);
    expect(read("DotI.md")).toBe("#x/sub\n");
  });

  it("handles NFC/NFD reversed direction without dropping the nested slash", async () => {
    v.write("Nfc.md", "#café/sub\n");
    const app = await boot();
    expect(await renameTag(app, "cafe\u0301", "tea")).toBe(1);
    expect(read("Nfc.md")).toBe("#tea/sub\n");
  });

  it("does not rewrite or count no-op, case-matched, or stale-cache frontmatter notes", async () => {
    v.write("AlreadyCase.md", "---\ntags: [Idea]\n---\n#Idea\n");
    const app = await boot();
    const beforeA = read("A.md");
    expect(await renameTag(app, "idea", "idea")).toBe(0);
    expect(await renameTag(app, "#idea", "idea")).toBe(0);
    expect(read("A.md")).toBe(beforeA);

    // Case-only rename: A.md and B.md change; AlreadyCase.md already uses `Idea`.
    const beforeAlready = read("AlreadyCase.md");
    expect(await renameTag(app, "idea", "Idea")).toBe(2);
    expect(read("AlreadyCase.md")).toBe(beforeAlready);
    expect(read("A.md")).toContain("Text #Idea and #Idea/sub, not #ideal.");
    expect(read("A.md")).toContain("tags:\n  - Idea\n  - other");
    expect(read("B.md")).toContain("tag: Idea");
    expect(read("B.md")).toContain("#Idea/deep end");

    // Stale cache: modify file directly without refreshing metadataCache.
    v.write("C.md", "---\ntags: \"other, keep\"\n---\nplain\n");
    expect(await renameTag(app, "Idea", "final")).toBe(3); // A.md, B.md, AlreadyCase.md — not stale C.md
  });

  it("skips duplicate or overlapping inline cache entries when renaming to a child prefix", async () => {
    v.write("Dup.md", "See #work end\n");
    const app = await boot();
    const file = app.vault.getFileByPath("Dup.md")!;
    const cache = app.metadataCache.getFileCache(file)!;
    // Simulate duplicate tag entries at the exact same offset.
    cache.tags = [...cache.tags!, { ...cache.tags![0] }];
    expect(await renameTag(app, "work", "work/2026")).toBe(1);
    expect(read("Dup.md")).toBe("See #work/2026 end\n");
  });

  it("keeps both inline and frontmatter renames when the note is open in a MarkdownView", async () => {
    const app = await boot();
    const file = app.vault.getFileByPath("A.md")!;
    const leaf = app.workspace.getLeaf("tab");
    await leaf.openFile(file, { active: true });
    const view = leaf.view as any;
    await vi.waitFor(() => expect(view.editor.getValue()).toContain("#idea"));

    const n = await renameTag(app, "idea", "plan");
    expect(n).toBe(3);
    const editorText = view.editor.getValue() as string;
    const diskText = read("A.md");
    expect(editorText).toContain("  - plan\n  - other");
    expect(editorText).toContain("Text #plan and #plan/sub, not #ideal.");
    expect(diskText).toContain("  - plan\n  - other");
    expect(diskText).toContain("Text #plan and #plan/sub, not #ideal.");
  });
});

describe("tag menu", () => {
  it("offers search refinements and rename", async () => {
    const app = await boot();
    const leaf = await app.workspace.ensureSideLeaf("tag", "right", { active: true, reveal: true });
    const view = leaf.view as any;
    await vi.waitFor(() => expect(view.containerEl.querySelector(".tag-pane-tag-text")).toBeTruthy());
    const self = ([...(view.containerEl as HTMLElement).querySelectorAll<HTMLElement>(".tree-item-self")]).find((e) => e.textContent?.includes("#idea"))!;
    self.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const titles = [...document.querySelectorAll(".menu-item-title")].map((e) => e.textContent);
    expect(titles).toEqual(expect.arrayContaining(["Require tag in search", "Exclude tag from search", "Rename tag...", "Copy tag"]));
    (view as any).refineSearch("-tag:#idea");
    const search = (await vi.waitFor(() => { const l = app.workspace.getLeavesOfType("search")[0]; if (!l) throw new Error("no search"); return l; })).view as any;
    await vi.waitFor(() => expect(search.query).toBe("-tag:#idea"));
    await view.refineSearch("tag:#other");
    expect(search.query).toBe("-tag:#idea tag:#other");
  });
});
