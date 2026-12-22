// Core plugin "Web viewer": open web pages in a tab with a navigation/address bar.
// Pages render inside a sandboxed iframe; sites that send X-Frame-Options or restrictive
// Content-Security-Policy frame-ancestors cannot be embedded and can be opened in the default browser.
import { ItemView, Menu, Notice, setIcon, type App, type ViewStateResult, type WorkspaceLeaf } from "../../obsidian";
import { openExternal } from "../bridge";
import { copyText } from "../files";
import { coreRibbon } from "./options";
import { addCommand, whileCoreEnabled, type CoreModule } from "./util";

export const WEBVIEWER_PLUGIN_ID = "webviewer";
export const WEBVIEWER_VIEW = "webviewer";
export const WEBVIEWER_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups";

/** Normalize user input into an http:// or https:// URL, or return null if invalid/unsupported. */
export function normalizeWebUrl(raw: string): string | null {
  const input = raw.trim();
  if (!input) return null;

  let candidate = input;
  if (/^https?:\/\//i.test(input)) {
    candidate = input;
  } else if (/^\[::1\](:\d+)?(\/|\?|#|$)/i.test(input)) {
    candidate = `http://${input}`;
  } else if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?(\/|\?|#|$)/i.test(input)) {
    candidate = `http://${input}`;
  } else if (/^[a-z0-9.-]+:\d+(\/|\?|#|$)/i.test(input)) {
    candidate = `https://${input}`;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(input)) {
    // Reject non-http(s) schemes (javascript:, data:, file:, ftp:, etc.) and malformed http: without //.
    return null;
  } else {
    candidate = `https://${input}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Short tab/header label for a loaded URL. */
export function displayLabelForUrl(url: string): string {
  if (!url) return "Web viewer";
  try {
    return new URL(url).hostname.replace(/^www\./i, "") || url;
  } catch {
    return url;
  }
}

function makeNavButton(parent: HTMLElement, icon: string, label: string, cb: () => void): HTMLButtonElement {
  const btn = parent.createEl("button", {
    cls: "clickable-icon webviewer-nav-button",
    attr: { type: "button", "aria-label": label, title: label },
  });
  setIcon(btn, icon);
  btn.addEventListener("click", cb);
  return btn;
}

export class WebViewerView extends ItemView {
  url = "";
  history: string[] = [];
  historyIndex = -1;
  toolbarEl!: HTMLElement;
  inputEl!: HTMLInputElement;
  backBtn!: HTMLButtonElement;
  forwardBtn!: HTMLButtonElement;
  reloadBtn!: HTMLButtonElement;
  externalBtn!: HTMLButtonElement;
  frameWrapEl!: HTMLElement;
  frameEl: HTMLIFrameElement | null = null;
  private emptyEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
    this.navigation = true;
  }

  getViewType(): string { return WEBVIEWER_VIEW; }
  getIcon(): string { return "lucide-globe"; }
  getDisplayText(): string { return displayLabelForUrl(this.url); }

  getState(): Record<string, unknown> {
    return this.url ? { url: this.url } : {};
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(state, result);
    const rawUrl = state && typeof state === "object" ? (state as Record<string, unknown>).url : undefined;
    if (typeof rawUrl === "string" && rawUrl.trim()) {
      this.navigate(rawUrl, { push: false, requestSave: false });
    } else {
      this.clear({ requestSave: false });
    }
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("webviewer-content");

    this.toolbarEl = this.contentEl.createDiv({ cls: "webviewer-toolbar" });
    const navGroup = this.toolbarEl.createDiv({ cls: "webviewer-nav-group" });
    this.backBtn = makeNavButton(navGroup, "lucide-arrow-left", "Back", () => this.goBack());
    this.forwardBtn = makeNavButton(navGroup, "lucide-arrow-right", "Forward", () => this.goForward());
    this.reloadBtn = makeNavButton(navGroup, "lucide-rotate-cw", "Reload", () => this.reload());

    const form = this.toolbarEl.createEl("form", { cls: "webviewer-address-form" });
    this.inputEl = form.createEl("input", {
      cls: "webviewer-address-input",
      attr: {
        type: "text",
        placeholder: "Enter URL (e.g. https://example.com)",
        spellcheck: "false",
        autocomplete: "off",
        "aria-label": "Address bar",
      },
    });
    this.registerDomEvent(form, "submit", (e: SubmitEvent) => {
      e.preventDefault();
      this.navigate(this.inputEl.value);
    });
    this.registerDomEvent(this.inputEl, "input", () => {
      this.inputEl.removeAttribute("aria-invalid");
    });
    this.registerDomEvent(this.inputEl, "keydown", (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.inputEl.value = this.url;
        this.inputEl.removeAttribute("aria-invalid");
        this.inputEl.blur();
      }
    });

    const actions = this.toolbarEl.createDiv({ cls: "webviewer-actions-group" });
    this.externalBtn = makeNavButton(actions, "lucide-external-link", "Open in browser", () => this.openInBrowser());

    this.frameWrapEl = this.contentEl.createDiv({ cls: "webviewer-frame-wrap" });
    this.renderFrame();
    this.updateControls();
    this.updateHeader();
    this.leaf.updateHeader();

    if (!this.url) queueMicrotask(() => this.inputEl?.focus());
  }

  async onClose(): Promise<void> {
    this.frameEl?.remove();
    this.frameEl = null;
    this.emptyEl = null;
  }

  onPaneMenu(menu: Menu, _source: string): void {
    if (!this.url) return;
    menu.addItem((i) => i.setSection("action").setTitle("Open in browser").setIcon("lucide-external-link").onClick(() => this.openInBrowser()));
    menu.addItem((i) => i.setSection("action").setTitle("Copy URL").setIcon("lucide-copy").onClick(() => {
      copyText(this.url);
      new Notice("URL copied to clipboard");
    }));
  }

  canGoBack(): boolean { return this.historyIndex > 0; }
  canGoForward(): boolean { return this.historyIndex >= 0 && this.historyIndex < this.history.length - 1; }

  /** Navigate to `raw` inside this tab. Returns false if the URL is invalid or unsupported. */
  navigate(raw: string, opts: { push?: boolean; requestSave?: boolean } = {}): boolean {
    const normalized = normalizeWebUrl(raw);
    if (!normalized) {
      this.inputEl?.setAttribute("aria-invalid", "true");
      new Notice("Enter a valid http:// or https:// URL.");
      return false;
    }
    this.inputEl?.removeAttribute("aria-invalid");
    if (opts.push !== false) {
      if (this.history[this.historyIndex] !== normalized) {
        this.history = this.history.slice(0, this.historyIndex + 1);
        this.history.push(normalized);
        this.historyIndex = this.history.length - 1;
      }
    } else if (this.history.length === 0) {
      this.history = [normalized];
      this.historyIndex = 0;
    }
    this.url = normalized;
    this.renderFrame();
    this.updateControls();
    this.updateHeader();
    this.leaf.updateHeader();
    if (opts.requestSave !== false) this.app.workspace.requestSaveLayout();
    return true;
  }

  clear(opts: { requestSave?: boolean } = {}): void {
    this.url = "";
    this.history = [];
    this.historyIndex = -1;
    this.renderFrame();
    this.updateControls();
    this.updateHeader();
    this.leaf.updateHeader();
    if (opts.requestSave !== false) this.app.workspace.requestSaveLayout();
  }

  goBack(): boolean {
    if (!this.canGoBack()) return false;
    this.historyIndex -= 1;
    return this.navigate(this.history[this.historyIndex], { push: false });
  }

  goForward(): boolean {
    if (!this.canGoForward()) return false;
    this.historyIndex += 1;
    return this.navigate(this.history[this.historyIndex], { push: false });
  }

  reload(): boolean {
    if (!this.url || !this.frameEl) return false;
    const next = this.createFrame(this.url);
    this.frameEl.replaceWith(next);
    this.frameEl = next;
    return true;
  }

  openInBrowser(): void {
    if (!this.url) return;
    openExternal(this.url, this.app);
  }

  private createFrame(url: string): HTMLIFrameElement {
    return createEl("iframe", {
      cls: "webviewer-frame",
      attr: {
        src: url,
        sandbox: WEBVIEWER_SANDBOX,
        referrerpolicy: "no-referrer",
        title: displayLabelForUrl(url),
      },
    });
  }

  private renderFrame(): void {
    if (!this.frameWrapEl) return;
    if (!this.url) {
      this.frameEl?.remove();
      this.frameEl = null;
      if (!this.emptyEl) {
        this.emptyEl = this.frameWrapEl.createDiv({ cls: "webviewer-empty" });
        this.emptyEl.createDiv({ cls: "webviewer-empty-title", text: "Open a web page" });
        this.emptyEl.createDiv({
          cls: "webviewer-empty-note",
          text: "Enter an http:// or https:// address above. Some sites block embedding in an iframe; use Open in browser to view them externally.",
        });
      }
      return;
    }
    this.emptyEl?.remove();
    this.emptyEl = null;
    if (!this.frameEl) {
      this.frameEl = this.createFrame(this.url);
      this.frameWrapEl.appendChild(this.frameEl);
    } else {
      this.frameEl.setAttribute("src", this.url);
      this.frameEl.setAttribute("title", displayLabelForUrl(this.url));
    }
  }

  private updateControls(): void {
    if (!this.inputEl) return;
    this.inputEl.value = this.url;
    const setDisabled = (btn: HTMLButtonElement, disabled: boolean) => {
      btn.disabled = disabled;
      btn.classList.toggle("is-disabled", disabled);
    };
    setDisabled(this.backBtn, !this.canGoBack());
    setDisabled(this.forwardBtn, !this.canGoForward());
    setDisabled(this.reloadBtn, !this.url);
    setDisabled(this.externalBtn, !this.url);
  }
}

/** Open a Web viewer tab (reusing an active empty tab in the main workspace unless `newTab` is set). */
export async function openWebViewer(app: App, url?: string, opts: { newTab?: boolean } = {}): Promise<WorkspaceLeaf> {
  const active = app.workspace.activeLeaf;
  const reuseEmpty = !opts.newTab && active?.view.getViewType() === "empty" && active.getRoot() === app.workspace.rootSplit;
  const leaf = reuseEmpty ? active : app.workspace.getLeaf("tab");
  await leaf.setViewState({ type: WEBVIEWER_VIEW, active: true, state: url ? { url } : {} });
  app.workspace.setActiveLeaf(leaf, { focus: true });
  return leaf;
}

export const webviewer: CoreModule = {
  id: WEBVIEWER_PLUGIN_ID,
  install(app: App) {
    app.viewRegistry.registerView(WEBVIEWER_VIEW, (leaf) => new WebViewerView(leaf));
    const stop = whileCoreEnabled(app, WEBVIEWER_PLUGIN_ID, () => {
      const offs = [
        coreRibbon(app, WEBVIEWER_PLUGIN_ID, "lucide-globe", "Open web viewer", () => { void openWebViewer(app); }),
        addCommand(app, {
          id: "webviewer:open",
          name: "Web viewer: Open web viewer",
          icon: "lucide-globe",
          callback: () => { void openWebViewer(app); },
        }),
        addCommand(app, {
          id: "webviewer:open-external",
          name: "Web viewer: Open current page in browser",
          icon: "lucide-external-link",
          checkCallback: (checking) => {
            const view = app.workspace.getActiveViewOfType(WebViewerView);
            if (!view?.url) return false;
            if (!checking) view.openInBrowser();
            return true;
          },
        }),
      ];
      return () => {
        offs.forEach((f) => f());
        app.workspace.detachLeavesOfType(WEBVIEWER_VIEW);
      };
    });
    return () => {
      stop();
      app.viewRegistry.unregisterView(WEBVIEWER_VIEW);
    };
  },
};
