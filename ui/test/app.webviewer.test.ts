// Core plugin "Web viewer": URL normalization, enable/disable lifecycle, navigation bar, history, reload, persistence and menu.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setBackend } from "../src/ipc";
import { makeVault, type FakeVault } from "./helpers/backend";
import { startSession, type Session } from "../src/app/session";
import { show } from "./helpers/settings";
import {
  displayLabelForUrl,
  normalizeWebUrl,
  openWebViewer,
  WEBVIEWER_SANDBOX,
  WEBVIEWER_VIEW,
  WebViewerView,
} from "../src/app/core/webviewer";

describe("normalizeWebUrl", () => {
  it("keeps valid http and https URLs and normalizes them", () => {
    expect(normalizeWebUrl("https://example.com")).toBe("https://example.com/");
    expect(normalizeWebUrl("  http://example.com/docs?q=1#top  ")).toBe("http://example.com/docs?q=1#top");
  });

  it("prepends https:// for bare domains and http:// for localhost/loopback", () => {
    expect(normalizeWebUrl("example.com/page")).toBe("https://example.com/page");
    expect(normalizeWebUrl("localhost:3000")).toBe("http://localhost:3000/");
    expect(normalizeWebUrl("127.0.0.1:8080/api")).toBe("http://127.0.0.1:8080/api");
    expect(normalizeWebUrl("[::1]:5173")).toBe("http://[::1]:5173/");
    expect(normalizeWebUrl("docs.example.com:8443/guide")).toBe("https://docs.example.com:8443/guide");
  });

  it("rejects empty strings and non-http(s) schemes", () => {
    expect(normalizeWebUrl("")).toBeNull();
    expect(normalizeWebUrl("   ")).toBeNull();
    expect(normalizeWebUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeWebUrl("data:text/html,<h1>x</h1>")).toBeNull();
    expect(normalizeWebUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeWebUrl("ftp://example.com")).toBeNull();
    expect(normalizeWebUrl("http:invalid")).toBeNull();
  });
});

describe("displayLabelForUrl", () => {
  it("returns Web viewer when empty and strips leading www.", () => {
    expect(displayLabelForUrl("")).toBe("Web viewer");
    expect(displayLabelForUrl("https://www.example.com/docs")).toBe("example.com");
    expect(displayLabelForUrl("http://localhost:3000/app")).toBe("localhost");
  });
});

let v: FakeVault;
let session: Session | null = null;
const openedExternal: string[] = [];

beforeEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  openedExternal.length = 0;
  v = makeVault({ "Note.md": "# Hello\n" });
  setBackend(async (cmd, a) => {
    switch (cmd) {
      case "meta_backlinks":
      case "meta_tags":
        return {};
      case "vault_search":
        return [];
      case "launch_args":
        return { vault: null, script: null };
      case "log_frontend":
        return null;
      case "open_url":
        openedExternal.push(String((a as any)?.url ?? ""));
        return null;
      default:
        return v.backend(cmd, a);
    }
  });
});

afterEach(async () => {
  await session?.stop();
  session = null;
  v.cleanup();
  document.body.innerHTML = "";
});

async function start(): Promise<Session> {
  const host = document.body.appendChild(document.createElement("div"));
  session = await startSession((await v.backend("vault_info")) as any, host);
  return session;
}

describe("Web viewer core plugin", () => {
  it("starts disabled by default, can be enabled from Core plugins, and cleans up when disabled", async () => {
    const s = await start();
    const app = s.app;
    expect(app.internalPlugins.getPluginById("webviewer")?.enabled).toBe(false);
    expect(app.commands.findCommand("webviewer:open")).toBeUndefined();
    expect(document.querySelector('.side-dock-ribbon-action[aria-label="Open web viewer"]')).toBeNull();

    // Toggle on via the Core plugins settings tab.
    const el = (await show(app, "core-plugins")).containerEl;
    const item = el.querySelector<HTMLElement>('.core-plugin-item[data-plugin-id="webviewer"]')!;
    expect(item.classList.contains("is-unavailable")).toBe(false);
    const toggle = item.querySelector<HTMLElement>(".checkbox-container")!;
    toggle.click();

    await vi.waitFor(() => expect(app.commands.findCommand("webviewer:open")?.name).toBe("Web viewer: Open web viewer"));
    expect(app.internalPlugins.getPluginById("webviewer")?.enabled).toBe(true);
    expect(document.querySelector('.side-dock-ribbon-action[aria-label="Open web viewer"]')).toBeTruthy();

    // Open a tab via command, then disable the plugin and confirm the leaf is detached.
    expect(app.commands.executeCommandById("webviewer:open")).toBe(true);
    await vi.waitFor(() => expect(app.workspace.getLeavesOfType(WEBVIEWER_VIEW).length).toBe(1));

    await app.internalPlugins.getPluginById("webviewer")!.disable();
    expect(app.commands.findCommand("webviewer:open")).toBeUndefined();
    expect(document.querySelector('.side-dock-ribbon-action[aria-label="Open web viewer"]')).toBeNull();
    expect(app.workspace.getLeavesOfType(WEBVIEWER_VIEW).length).toBe(0);
  });

  it("navigates via the address bar, tracks back/forward history, reloads, rejects invalid URLs, and opens externally", async () => {
    const s = await start();
    const app = s.app;
    await app.internalPlugins.getPluginById("webviewer")!.enable();

    const leaf = await openWebViewer(app);
    const view = leaf.view as WebViewerView;
    expect(view).toBeInstanceOf(WebViewerView);
    expect(view.getDisplayText()).toBe("Web viewer");
    expect(view.frameWrapEl.querySelector(".webviewer-empty")).toBeTruthy();
    expect(view.frameEl).toBeNull();
    expect(view.backBtn.disabled).toBe(true);
    expect(view.forwardBtn.disabled).toBe(true);
    expect(view.reloadBtn.disabled).toBe(true);
    expect(view.externalBtn.disabled).toBe(true);

    // Command to open externally is unavailable before a URL is loaded.
    expect(app.commands.executeCommandById("webviewer:open-external")).toBe(false);

    // Submit a bare domain via the address bar form.
    const form = view.toolbarEl.querySelector<HTMLFormElement>("form.webviewer-address-form")!;
    view.inputEl.value = "example.com/start";
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(view.url).toBe("https://example.com/start");
    expect(view.getDisplayText()).toBe("example.com");
    expect(view.inputEl.value).toBe("https://example.com/start");
    expect(view.frameWrapEl.querySelector(".webviewer-empty")).toBeNull();
    expect(view.frameEl?.getAttribute("src")).toBe("https://example.com/start");
    expect(view.frameEl?.getAttribute("sandbox")).toBe(WEBVIEWER_SANDBOX);
    expect(view.frameEl?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(view.reloadBtn.disabled).toBe(false);
    expect(view.externalBtn.disabled).toBe(false);
    expect(view.backBtn.disabled).toBe(true);
    expect(view.forwardBtn.disabled).toBe(true);

    // Navigate to a second page.
    view.inputEl.value = "https://www.iana.org/domains";
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(view.url).toBe("https://www.iana.org/domains");
    expect(view.getDisplayText()).toBe("iana.org");
    expect(view.backBtn.disabled).toBe(false);
    expect(view.forwardBtn.disabled).toBe(true);

    // Back and forward buttons navigate history.
    view.backBtn.click();
    expect(view.url).toBe("https://example.com/start");
    expect(view.frameEl?.getAttribute("src")).toBe("https://example.com/start");
    expect(view.backBtn.disabled).toBe(true);
    expect(view.forwardBtn.disabled).toBe(false);

    view.forwardBtn.click();
    expect(view.url).toBe("https://www.iana.org/domains");
    expect(view.frameEl?.getAttribute("src")).toBe("https://www.iana.org/domains");
    expect(view.backBtn.disabled).toBe(false);
    expect(view.forwardBtn.disabled).toBe(true);

    // Navigating after going back truncates forward history.
    view.backBtn.click();
    expect(view.navigate("localhost:4000/docs")).toBe(true);
    expect(view.url).toBe("http://localhost:4000/docs");
    expect(view.forwardBtn.disabled).toBe(true);

    // Invalid scheme is rejected, sets aria-invalid, and preserves the current page.
    expect(view.navigate("javascript:alert(1)")).toBe(false);
    expect(view.inputEl.getAttribute("aria-invalid")).toBe("true");
    expect(view.url).toBe("http://localhost:4000/docs");
    expect(view.frameEl?.getAttribute("src")).toBe("http://localhost:4000/docs");

    // Escape restores the current URL and clears aria-invalid.
    view.inputEl.value = "javascript:void(0)";
    view.inputEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(view.inputEl.value).toBe("http://localhost:4000/docs");
    expect(view.inputEl.hasAttribute("aria-invalid")).toBe(false);

    // Reload replaces the iframe element with a fresh one pointing to the same URL.
    const prevFrame = view.frameEl;
    view.reloadBtn.click();
    expect(view.frameEl).not.toBe(prevFrame);
    expect(view.frameEl?.getAttribute("src")).toBe("http://localhost:4000/docs");

    // Open in browser calls open_url IPC (both toolbar button and command).
    view.externalBtn.click();
    expect(app.commands.executeCommandById("webviewer:open-external")).toBe(true);
    await vi.waitFor(() => expect(openedExternal).toEqual(["http://localhost:4000/docs", "http://localhost:4000/docs"]));
  });

  it("persists and restores URL state and exposes Open in browser / Copy URL in the pane menu", async () => {
    const s = await start();
    const app = s.app;
    await app.internalPlugins.getPluginById("webviewer")!.enable();

    const leaf = await openWebViewer(app, "https://example.org/hello");
    const view = leaf.view as WebViewerView;
    expect(view.url).toBe("https://example.org/hello");
    expect(view.getState()).toEqual({ url: "https://example.org/hello" });

    // Restore into a second tab via setViewState.
    const leaf2 = app.workspace.getLeaf("tab");
    await leaf2.setViewState({ type: WEBVIEWER_VIEW, state: view.getState(), active: true });
    const view2 = leaf2.view as WebViewerView;
    expect(view2.url).toBe("https://example.org/hello");
    expect(view2.frameEl?.getAttribute("src")).toBe("https://example.org/hello");

    // Tab header menu exposes Open in browser and Copy URL.
    (s.shell as any).tabMenu(leaf2, new MouseEvent("contextmenu"));
    const menu = document.querySelector(".menu")!;
    const titles = [...menu.querySelectorAll(".menu-item-title")].map((el) => el.textContent);
    expect(titles).toContain("Open in browser");
    expect(titles).toContain("Copy URL");
    menu.remove();
  });
});
