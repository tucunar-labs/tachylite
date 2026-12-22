// Format converter core plugin ("markdown-importer"): pure conversion rules, vault preview/apply, modal UI and core plugin wiring.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setBackend } from "../src/ipc";
import { makeVault, type FakeVault } from "./helpers/backend";
import { startSession, type Session } from "../src/app/session";
import { show } from "./helpers/settings";
import {
  FormatConverterModal,
  applyVaultConversion,
  convertMarkdown,
  convertVault,
  previewVaultConversion,
} from "../src/app/core/formatConverter";

let v: FakeVault;
let session: Session | null = null;

function setupBackend(files: Record<string, string>) {
  v = makeVault(files);
  setBackend(async (cmd, a) => {
    switch (cmd) {
      case "meta_backlinks": case "meta_tags": return {};
      case "vault_search": return [];
      case "launch_args": return { vault: null, script: null };
      case "log_frontend": return null;
      default: return v.backend(cmd, a);
    }
  });
}

beforeEach(() => { document.body.innerHTML = ""; localStorage.clear(); });
afterEach(async () => { await session?.stop(); session = null; v?.cleanup(); document.body.innerHTML = ""; });

describe("convertMarkdown (pure)", () => {
  it("converts Roam TODO and DONE markers with and without leading bullets", () => {
    const input = [
      "- {{[[TODO]]}} Buy milk",
      "  * {{[[DONE]]}} Ship build",
      "+ {{[[TODO]]}} Review PR",
      "{{[[TODO]]}} Standalone task",
      "{{[[DONE]]}} Standalone done",
      "Regular bullet - item",
    ].join("\n");
    const res = convertMarkdown(input, { roamTasks: true });
    expect(res.changed).toBe(true);
    expect(res.counts.roamTasks).toBe(5);
    expect(res.output).toBe([
      "- [ ] Buy milk",
      "  - [x] Ship build",
      "- [ ] Review PR",
      "- [ ] Standalone task",
      "- [x] Standalone done",
      "Regular bullet - item",
    ].join("\n"));
  });

  it("converts Bear ::highlight:: to ==highlight== without touching code-like colons or empty markers", () => {
    const input = "This is ::highlighted text:: and ::x:: plus (::parens::). Ignore std::vector::push_back, ::::, :: :: and :: padded ::.";
    const res = convertMarkdown(input, { bearHighlights: true });
    expect(res.changed).toBe(true);
    expect(res.counts.bearHighlights).toBe(3);
    expect(res.output).toBe("This is ==highlighted text== and ==x== plus (==parens==). Ignore std::vector::push_back, ::::, :: :: and :: padded ::.");
  });

  it("converts HTML inline <b>, <strong>, <i>, <em> and <a> tags to Markdown", () => {
    const input = [
      "<b>bold</b> and <strong>strong</strong>",
      "<i>italic</i> and <em>em</em>",
      "<b><i>nested</i></b>",
      '<a href="https://example.com">Example</a> and <a class="x" href=\'https://a.test\'><b>Bold link</b></a>',
      "Ignore empty <b></b> and <a href=\"https://empty.test\"></a>",
    ].join("\n");
    const res = convertMarkdown(input, { htmlToMarkdown: true });
    expect(res.changed).toBe(true);
    expect(res.counts.htmlToMarkdown).toBe(9);
    expect(res.output).toBe([
      "**bold** and **strong**",
      "*italic* and *em*",
      "***nested***",
      "[Example](https://example.com) and [**Bold link**](https://a.test)",
      "Ignore empty <b></b> and <a href=\"https://empty.test\"></a>",
    ].join("\n"));
  });

  it("does not convert HTML tags across paragraph boundaries", () => {
    const input = "<b>start\n\nend</b>";
    const res = convertMarkdown(input, { htmlToMarkdown: true });
    expect(res.changed).toBe(false);
    expect(res.output).toBe(input);
  });

  it("converts wikilinks to Markdown links and preserves embeds and non-md asset extensions", () => {
    const input = [
      "See [[Note]] and [[Note|My Alias]].",
      "Nested [[folder/My Note|Display]] and [[folder/My Note#Section One|Jump]].",
      "Same-note [[#Heading]] and [[#Heading|Go there]].",
      "Explicit [[file.md|Doc]], [[spec.pdf|PDF]], table [[Note\\|Escaped]].",
      "Embed ![[image.png]] and ![[Other Note]] stay untouched.",
    ].join("\n");
    const res = convertMarkdown(input, { links: "wikilink-to-markdown" });
    expect(res.changed).toBe(true);
    expect(res.counts.wikilinkToMarkdown).toBe(9);
    expect(res.output).toBe([
      "See [Note](Note.md) and [My Alias](Note.md).",
      "Nested [Display](folder/My%20Note.md) and [Jump](folder/My%20Note.md#Section%20One).",
      "Same-note [Heading](#Heading) and [Go there](#Heading).",
      "Explicit [Doc](file.md), [PDF](spec.pdf), table [Escaped](Note.md).",
      "Embed ![[image.png]] and ![[Other Note]] stay untouched.",
    ].join("\n"));
  });

  it("converts Markdown links to wikilinks and skips external URLs, images and non-md links", () => {
    const input = [
      "See [Note](Note.md) and [My Alias](Note.md).",
      "Nested [Display](folder/My%20Note.md) and [folder/My Note](folder/My%20Note.md).",
      "Anchor [Jump](folder/My%20Note.md#Section%20One) and [angle](<space note.md>).",
      "Keep [Web](https://example.com), [Mail](mailto:a@b.com), [PDF](doc.pdf), [Hash](#local), ![alt](img.png).",
    ].join("\n");
    const res = convertMarkdown(input, { links: "markdown-to-wikilink" });
    expect(res.changed).toBe(true);
    expect(res.counts.markdownToWikilink).toBe(6);
    expect(res.output).toBe([
      "See [[Note]] and [[Note|My Alias]].",
      "Nested [[folder/My Note|Display]] and [[folder/My Note]].",
      "Anchor [[folder/My Note#Section One|Jump]] and [[space note|angle]].",
      "Keep [Web](https://example.com), [Mail](mailto:a@b.com), [PDF](doc.pdf), [Hash](#local), ![alt](img.png).",
    ].join("\n"));
  });

  it("leaves YAML frontmatter, fenced code blocks and inline code untouched", () => {
    const input = [
      "---",
      'title: "{{[[TODO]]}} ::meta:: <b>x</b> [[a|b]]"',
      "---",
      "Prose {{[[TODO]]}} with `::code:: <b>tag</b> [[link|alias]]` and ``tick ` ::no::``.",
      "```markdown",
      "- {{[[TODO]]}} inside fence",
      "::bear:: <b>bold</b> [[note|alias]]",
      "```",
      "~~~",
      "{{[[DONE]]}} tilde fence",
      "~~~",
      "After `inline` - {{[[DONE]]}} stays standalone, not bullet.",
      "- {{[[DONE]]}} real bullet with `<b>raw</b>` inside",
    ].join("\n");
    const res = convertMarkdown(input, { roamTasks: true, bearHighlights: true, htmlToMarkdown: true, links: "wikilink-to-markdown" });
    expect(res.output).toBe([
      "---",
      'title: "{{[[TODO]]}} ::meta:: <b>x</b> [[a|b]]"',
      "---",
      "Prose - [ ] with `::code:: <b>tag</b> [[link|alias]]` and ``tick ` ::no::``.",
      "```markdown",
      "- {{[[TODO]]}} inside fence",
      "::bear:: <b>bold</b> [[note|alias]]",
      "```",
      "~~~",
      "{{[[DONE]]}} tilde fence",
      "~~~",
      "After `inline` - - [x] stays standalone, not bullet.",
      "- [x] real bullet with `<b>raw</b>` inside",
    ].join("\n"));
  });

  it("returns unchanged when no rule is enabled or input is empty", () => {
    expect(convertMarkdown("{{[[TODO]]}} ::hi::", {})).toEqual({
      output: "{{[[TODO]]}} ::hi::",
      changed: false,
      counts: { roamTasks: 0, bearHighlights: 0, htmlToMarkdown: 0, wikilinkToMarkdown: 0, markdownToWikilink: 0, total: 0 },
    });
    expect(convertMarkdown("", { roamTasks: true }).changed).toBe(false);
  });

  it("round-trips wikilink -> Markdown -> wikilink for notes with aliases, folders and headings", () => {
    const src = "See [[Guide]], [[Guide|the guide]], [[dir/My Note|note]] and [[dir/My Note#Part 1|p1]].";
    const md = convertMarkdown(src, { links: "wikilink-to-markdown" });
    const back = convertMarkdown(md.output, { links: "markdown-to-wikilink" });
    expect(back.output).toBe(src);
  });
});

describe("Format converter core plugin and modal", () => {
  it("is listed as available in Core plugins settings and registers its command when enabled", async () => {
    setupBackend({ "A.md": "- {{[[TODO]]}} task\n" });
    session = await startSession((await v.backend("vault_info")) as any, document.body.appendChild(document.createElement("div")));
    const app = session.app;

    const el = (await show(app, "core-plugins")).containerEl;
    const item = el.querySelector<HTMLElement>('.core-plugin-item[data-plugin-id="markdown-importer"]');
    expect(item).toBeTruthy();
    expect(item!.classList.contains("is-unavailable")).toBe(false);

    // Default off: command not registered until enabled.
    expect(app.commands.listCommands().some((c) => c.id === "markdown-importer:open")).toBe(false);

    await app.internalPlugins.plugins["markdown-importer"].enable();
    expect(app.commands.listCommands().some((c) => c.id === "markdown-importer:open")).toBe(true);

    await app.internalPlugins.plugins["markdown-importer"].disable();
    expect(app.commands.listCommands().some((c) => c.id === "markdown-importer:open")).toBe(false);
  });

  it("previews without writing and skips files edited after preview when applying", async () => {
    setupBackend({
      "Roam.md": "- {{[[TODO]]}} one\n",
      "Bear.md": "Read ::this:: carefully.\n",
      "Clean.md": "Nothing to convert.\n",
      ".obsidian/core-plugins.json": JSON.stringify({ "markdown-importer": true }),
    });
    session = await startSession((await v.backend("vault_info")) as any, document.body.appendChild(document.createElement("div")));
    const app = session.app;

    const preview = await previewVaultConversion(app, { roamTasks: true, bearHighlights: true });
    expect(preview.scanned).toBe(3);
    expect(preview.changedFiles.map((f) => f.path).sort()).toEqual(["Bear.md", "Roam.md"]);
    expect(preview.counts.total).toBe(2);
    // Preview never modifies vault files.
    expect(await app.vault.read(app.vault.getFileByPath("Roam.md")!)).toBe("- {{[[TODO]]}} one\n");

    // Simulate concurrent edit to Bear.md before apply.
    await app.vault.modify(app.vault.getFileByPath("Bear.md")!, "User edited ::this:: now.\n");
    const modified = await applyVaultConversion(app, preview);
    expect(modified).toBe(1);
    expect(await app.vault.read(app.vault.getFileByPath("Roam.md")!)).toBe("- [ ] one\n");
    expect(await app.vault.read(app.vault.getFileByPath("Bear.md")!)).toBe("User edited ::this:: now.\n");

    // Second pass picks up the fresh Bear.md cleanly.
    const second = await convertVault(app, { bearHighlights: true });
    expect(second.modified).toBe(1);
    expect(await app.vault.read(app.vault.getFileByPath("Bear.md")!)).toBe("User edited ==this== now.\n");
  });

  it("opens the modal, previews changes and converts the vault on click", async () => {
    setupBackend({
      "Inbox.md": "- {{[[TODO]]}} migrate\nSee ::important:: and <b>note</b> with [[Target|tgt]].\n",
      "Target.md": "Plain target.\n",
      ".obsidian/core-plugins.json": JSON.stringify({ "markdown-importer": true }),
    });
    session = await startSession((await v.backend("vault_info")) as any, document.body.appendChild(document.createElement("div")));
    const app = session.app;

    const modal = new FormatConverterModal(app);
    modal.open();
    modal.options = { roamTasks: true, bearHighlights: true, htmlToMarkdown: true, links: "wikilink-to-markdown" };

    const preview = await modal.runPreview();
    expect(preview?.changedFiles.length).toBe(1);
    expect(modal.previewEl.textContent).toContain("1 of 2 notes would change (4 replacements).");
    expect(modal.previewEl.textContent).toContain("Inbox.md");
    expect(modal.convertBtn.disabled).toBe(false);

    const modified = await modal.runConvert();
    expect(modified).toBe(1);
    expect(modal.previewEl.textContent).toContain("Converted 1 note (4 replacements).");
    expect(await app.vault.read(app.vault.getFileByPath("Inbox.md")!)).toBe(
      "- [ ] migrate\nSee ==important== and **note** with [tgt](Target.md).\n",
    );
    modal.close();
  });
});
