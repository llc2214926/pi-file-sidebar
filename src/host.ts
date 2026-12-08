import type { CustomEditor, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, HStack, isViewportTUI, renderFakeCursor, truncateToWidth, type Component, type OverlayBounds, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";

type LayoutRect = { x: number; y: number; width: number; height: number };
type LayoutBox = { component: Component; clip?: LayoutRect; children?: readonly LayoutBox[] };
type NativeTUI = TUI & {
  layoutRoot?: Component;
  currentLayout?: { root?: LayoutBox; width: number; height: number };
  renderedOverlayLayouts?: readonly OverlayBounds[];
  getFocusedComponent(): Component | null;
};
export type HostReason = "disposed" | "incompatible" | "closed" | "regular" | "waiting" | "small" | "external" | "mounted" | "floating" | "takenOver";
const PROBE = "pi-file-sidebar:host";
const [FAKE_CURSOR_START, FAKE_CURSOR_END] = renderFakeCursor("\0").split("\0");
export const ACTIVATE = "ctrl+shift+e";

// 布局 getter 尚非公共契约；必要的宿主内部读取集中在本模块。
function getFocus(tui: NativeTUI | undefined): Component | null {
  return typeof tui?.getFocusedComponent === "function" ? tui.getFocusedComponent() : null;
}

function contains(root: Component | undefined, target: Component | null): boolean {
  if (!root || !target) return false;
  const pending = [root], seen = new Set<Component>();
  while (pending.length) {
    const item = pending.pop()!;
    if (item === target) return true;
    if (seen.has(item)) continue;
    seen.add(item);
    const children = (item as Component & { children?: Component[] }).children;
    if (Array.isArray(children)) pending.push(...children);
  }
  return false;
}

function inside(x: number, y: number, width: number, height: number) {
  return x >= 0 && y >= 0 && x < width && y < height;
}

function overlayCovers(tui: NativeTUI, x: number, y: number): boolean {
  const overlays = tui.renderedOverlayLayouts;
  return !Array.isArray(overlays) || overlays.some(({ col, row, width, height }) => inside(x - col, y - row, width, height));
}

export class SidebarHost {
  private raw?: NativeTUI;
  private main?: Component;
  private wrapper?: HStack;
  private overlay?: OverlayHandle;
  private openButton?: OverlayHandle;
  private buttonRoot?: Component;
  private editor: Component | null = null;
  private restoreEditorCursor?: () => void;
  private enabled = true;
  private disposed = false;
  private retired?: "incompatible" | "takenOver";
  private candidate = 32;
  private original?: number;
  private blocked = 0;
  private wasVisible = false;
  private paused = false;
  private pending?: NodeJS.Immediate;
  private unsubscribe?: () => void;
  private binding = 0;
  private signature = "";

  constructor(private ctx: ExtensionContext, private panel: Component, private target: Component, private onChange: () => void,
    private floatingPanel: Component, private openButtonText: () => string = () => "≡ Files") {
    ctx.ui.setWidget(PROBE, (tui) => {
      const binding = ++this.binding;
      this.raw = tui as NativeTUI;
      this.queue();
      return { render: () => { this.queue(); return []; }, invalidate() {},
        dispose: () => { if (binding === this.binding) this.detach(); } };
    }, { placement: "belowEditor" });
    this.unsubscribe = ctx.ui.onTerminalInput(() => { this.queue(); return undefined; });
  }

  get width() { return this.candidate; }
  get confirmedWidth() { return this.original ?? this.candidate; }
  get resizing() { return this.original !== undefined; }
  private get docked() { return (this.raw?.terminal.columns ?? 0) >= this.width + 65; }
  private get fitsOverlay() { return (this.raw?.terminal.columns ?? 0) >= 26 && (this.raw?.terminal.rows ?? 0) >= 8; }
  get floating() { return !!this.overlay; }
  get maxWidth() { return Math.min(48, (this.raw?.terminal.columns ?? 0) - (this.floating ? 2 : 65)); }
  get focused() { return this.alive && getFocus(this.raw) === this.target; }
  get alive() { return !this.disposed && !this.retired; }
  get visible() {
    return this.alive && this.enabled && !!this.wrapper && this.raw?.layoutRoot === this.wrapper
      && this.raw.mode === "fullscreen" && this.raw.terminal.rows >= 8 && (this.docked || (this.floating && this.fitsOverlay));
  }
  get canInteract() {
    const focus = getFocus(this.raw);
    return this.visible && !this.blocked && !this.paused && (focus === this.target || (focus === this.editor && !!this.editor));
  }
  isMainAreaAt(screenX: number, screenY: number) {
    return !this.resizing && this.hitMainArea(screenX, screenY);
  }
  // 使用上次真正显示的主界面几何；侧栏、分隔线及遮挡浮层均不算主区域。
  private hitMainArea(screenX: number, screenY: number) {
    const tui = this.raw, frame = tui?.currentLayout;
    if (!this.canInteract || !tui || !frame?.root || frame.root.component !== this.wrapper
      || frame.width !== tui.terminal.columns || frame.height !== tui.terminal.rows) return false;
    const children = frame.root.children;
    if (!Array.isArray(children) || overlayCovers(tui, screenX, screenY)) return false;
    // 主界面是自有 HStack 的直接子项，clip 已排除并排树和分隔线。
    const clip = children.find(({ component }) => component === this.main)?.clip;
    if (!clip || !inside(screenX - clip.x, screenY - clip.y, clip.width, clip.height)) return false;
    return contains(this.main, this.editor);
  }
  get reason(): HostReason {
    if (this.disposed) return "disposed";
    if (this.retired) return this.retired;
    if (!this.enabled) return "closed";
    if (this.raw?.mode !== "fullscreen") return "regular";
    if (!this.main || !this.wrapper) return "waiting";
    if (!this.visible) return "small";
    if (this.paused) return "external";
    return this.floating ? "floating" : "mounted";
  }
  get tui(): TUI | undefined { return this.alive ? this.raw : undefined; }

  private queue() {
    if (this.pending || !this.alive || this.paused) return;
    this.pending = setImmediate(() => { this.pending = undefined; this.inspect(); });
  }

  private rememberEditor() {
    const focus = getFocus(this.raw);
    if (!focus || focus === this.target || focus === this.editor) return;
    const input = focus as Partial<CustomEditor>;
    if (contains(this.main, focus) && typeof input.getText === "function" && typeof input.setText === "function"
      && typeof input.onAction === "function" && (input.getExpandedText?.() ?? input.getText()) === this.ctx.ui.getEditorText()) this.editor = focus;
  }

  inspect() {
    const tui = this.raw;
    if (!tui || this.disposed || this.paused) return;
    if (typeof tui.getFocusedComponent !== "function"
      || typeof tui.setFocus !== "function" || typeof tui.hasOverlay !== "function" || typeof tui.showOverlay !== "function"
      || (tui.mode === "fullscreen" && (!isViewportTUI(tui) || typeof tui.setLayoutRoot !== "function"))) {
      this.retired = "incompatible";
    }
    if (this.retired) {
      // 先阻止重建，再取消调宽并释放自有 UI；不能只改状态而留下树焦点。
      this.finishResize(false); this.detach();
      if (this.pending) clearImmediate(this.pending);
      this.pending = undefined;
      this.emit();
      // onChange 关闭阻塞模态后，宿主可能先把焦点还给已退让的树。
      this.release(); return;
    }
    if (tui.mode !== "fullscreen" || !isViewportTUI(tui)) {
      this.finishResize(false); this.detach();
      this.emit(); return;
    }
    if (this.wrapper && tui.layoutRoot !== this.wrapper) {
      this.finishResize(false); this.closeOverlay(); this.release();
      this.wasVisible = false;
      if (tui.layoutRoot) this.retired = "takenOver";
      this.wrapper = undefined; this.main = undefined;
      if (this.retired) { tui.requestRender(); this.emit(); return; }
    }
    if (!this.wrapper && this.enabled) {
      this.main = tui.layoutRoot;
      if (this.main && typeof this.main.render === "function") {
        this.buttonRoot = this.main; this.rememberEditor(); this.rebuild();
      }
    }
    this.rememberEditor();
    if (this.restoreEditorCursor && getFocus(tui) === this.editor) this.restoreEditorCursor();
    if (this.resizing && (!this.visible || !this.focused || this.blocked || this.width > this.maxWidth)) this.finishResize(false);
    // 模态结束后恢复先被隐藏的浮层；下方条件仍会按并排/焦点判断是否收起。
    if (this.overlay?.isHidden() && !this.blocked) this.overlay.setHidden(false);
    if (this.overlay && (this.docked || !this.fitsOverlay || (!this.blocked && !this.focused && contains(this.main, tui.getFocusedComponent())))) {
      this.closeOverlay();
    }
    // 树聚焦时缩窗不隐藏：并排放不下就转为临时浮层，焦点和交互保持不变。
    // 帮助/预览/菜单等模态打开时缩窗：只要树此前可见，也转为浮层并先隐藏，
    // 保持 visible 为真以避免 cancelActions 关闭模态；模态结束后的 inspect 再恢复显示。
    if (!this.overlay && this.wrapper && tui.layoutRoot === this.wrapper && !this.docked && this.fitsOverlay
      && !this.paused && (tui.getFocusedComponent() === this.target || (this.blocked > 0 && this.wasVisible))) {
      this.openOverlay(tui.getFocusedComponent() !== this.target);
    }
    if (!this.visible) this.release();
    this.wasVisible = this.visible;
    this.emit();
  }

  private rebuild() {
    const tui = this.raw;
    if (!tui || !this.main || !this.alive || !isViewportTUI(tui) || tui.mode !== "fullscreen"
      || typeof tui.setLayoutRoot !== "function") return;
    if (this.wrapper && tui.layoutRoot !== this.wrapper) return;
    const visible = (v: { width: number; height?: number }) => this.alive && this.enabled && tui.mode === "fullscreen"
      && v.height !== undefined && v.height < Number.MAX_SAFE_INTEGER && v.height >= 8 && v.width >= this.width + 65;
    const divider: Component = { render: () => Array.from({ length: tui.terminal.rows }, () => this.ctx.ui.theme.fg("border", "│")), invalidate() {} };
    this.wrapper = new HStack([
      { component: this.panel, basis: this.width, shrink: 0, visible },
      { component: divider, basis: 1, shrink: 0, visible },
      { component: this.main, basis: 0, grow: 1, minSize: 1 },
    ]);
    // 子组件先处理原生事件，只接收未处理的单击；不截获滚轮、选字拖动或文件拖放。
    const root: Component = this.wrapper;
    root.handleMouse = (event) => {
      if (event.type !== "click" || event.button !== "left" || !this.focused || !this.hitMainArea(event.screenX, event.screenY)) return undefined;
      this.leave();
      return { handled: true };
    };
    tui.setLayoutRoot(this.wrapper);
  }

  private shouldShowOpenButton() {
    const tui = this.raw;
    return !!tui && this.alive && !this.paused && this.blocked === 0
      && tui.mode === "fullscreen" && !!this.buttonRoot && tui.layoutRoot === (this.wrapper ?? this.buttonRoot)
      && this.fitsOverlay && !this.visible && getFocus(tui) === this.editor;
  }

  private syncOpenButton() {
    if (!this.shouldShowOpenButton()) {
      const button = this.openButton; this.openButton = undefined; button?.hide();
      return;
    }
    if (this.openButton) return;
    const component: Component = {
      render: (width) => [truncateToWidth(this.ctx.ui.theme.fg("accent", `[ ${this.openButtonText()} ]`), width)],
      handleMouse: (event) => {
        if (event.type === "click" && event.button === "left" && this.shouldShowOpenButton()) this.toggleVisibility();
        return event.type === "click" || event.type === "press" || event.type === "release" ? { handled: true } : undefined;
      },
      invalidate() {},
    };
    this.openButton = this.raw!.showOverlay(component, {
      nonCapturing: true, anchor: "top-left", margin: 0, width: 12, maxHeight: 1,
      visible: () => this.shouldShowOpenButton(),
    });
  }

  private emit(force = false) {
    this.syncOpenButton();
    const state = [this.reason, this.width, this.resizing, this.visible, this.focused, this.blocked].join("|");
    if (!force && state === this.signature) return;
    this.signature = state;
    this.panel.invalidate();
    this.raw?.requestRender();
    this.onChange();
  }

  toggleVisibility() {
    this.inspect();
    const focus = getFocus(this.raw);
    if (!this.alive || this.blocked || this.paused || !this.fitsOverlay
      || (focus !== this.target && (focus !== this.editor || !this.editor))) return;
    if (this.visible) this.setEnabled(false);
    else this.enter();
  }

  enter(toggle = false): boolean {
    if (!this.alive) return false;
    this.enabled = true; this.inspect();
    const tui = this.raw, focus = getFocus(tui);
    if (!this.alive || !tui || !this.wrapper || tui.layoutRoot !== this.wrapper || this.blocked || this.paused
      || (focus !== this.target && (focus !== this.editor || !this.editor))) return false;
    if (!this.visible && this.fitsOverlay && tui.mode === "fullscreen") this.openOverlay();
    if (!this.canInteract) return false;
    if (toggle && this.focused) this.leave();
    else { this.raw!.setFocus(this.target); this.emit(); }
    return true;
  }

  private openOverlay(startHidden = false) {
    const tui = this.raw!;
    // 非捕获浮层只负责合成画面；键盘仍由原 rows 对象持有，保留宿主主对话翻页。
    const component: Component = {
      render: (width) => this.floatingPanel.render(Math.max(1, width - 1)).map((line) =>
        truncateToWidth(line, width - 1, "", true) + this.ctx.ui.theme.fg("border", "│")),
      invalidate: () => this.floatingPanel.invalidate(),
      handleMouse: (event) => {
        const result = this.floatingPanel.handleMouse?.({ ...event, width: event.width - 1 });
        if (result?.focus && this.canInteract) { tui.setFocus(this.target); this.emit(); }
        // 原生浮层会把 focus:true 指向浮层根；保持 rows 为焦点，并让拖动继续经过同一坐标转换。
        return { ...result, handled: true, focus: false,
          target: { component, originX: event.screenX - event.x, originY: event.screenY - event.y, width: event.width, height: event.height } };
      },
    };
    const host = this;
    this.overlay = tui.showOverlay(component, {
      nonCapturing: true, anchor: "top-left", maxHeight: "100%",
      get width() { return Math.min(host.width + 1, Math.max(1, tui.terminal.columns - 1)); },
      visible: () => this.alive && this.enabled && tui.layoutRoot === this.wrapper && tui.mode === "fullscreen" && this.fitsOverlay && !this.docked,
    });
    // 模态（捕获焦点的覆盖层）先于本浮层创建：按 focusOrder 合成时模态必须在上层，
    // 因此树浮层先隐藏，模态结束后 unhide 会同时把它提到最前。
    if (startHidden) this.overlay.setHidden(true);
  }

  private closeOverlay() {
    const overlay = this.overlay; this.overlay = undefined;
    overlay?.hide();
  }

  hideEditorCursor() {
    const editor = this.editor, tui = this.raw;
    if (!editor || !tui || !this.visible || this.restoreEditorCursor) return;
    // Pi 失焦后仍绘制反显光标；只去掉原编辑器的光标标记，保留标记内的字和其他样式。
    const render = editor.render, ownRender = Object.getOwnPropertyDescriptor(editor, "render");
    const masked = (width: number) => {
      const lines = render.call(editor, width);
      if (this.restoreEditorCursor !== restore || getFocus(tui) === editor) return lines;
      return lines.map((line) => line.replaceAll(CURSOR_MARKER, "").replaceAll(FAKE_CURSOR_START, "").replaceAll(FAKE_CURSOR_END, ""));
    };
    const restore = () => {
      this.restoreEditorCursor = undefined;
      if (editor.render !== masked) return; // 不覆盖其他扩展后装上的 render。
      if (ownRender) Reflect.defineProperty(editor, "render", ownRender);
      else Reflect.deleteProperty(editor, "render");
    };
    if (Reflect.defineProperty(editor, "render", { configurable: true, writable: true, value: masked })) this.restoreEditorCursor = restore;
  }

  private release() {
    this.restoreEditorCursor?.();
    if (this.raw && typeof this.raw.setFocus === "function" && getFocus(this.raw) === this.target) {
      this.raw.setFocus(contains(this.raw.layoutRoot ?? this.raw, this.editor) ? this.editor : null);
    }
  }
  leave() { this.finishResize(false); this.closeOverlay(); this.release(); this.emit(); }

  beginResize(): boolean {
    this.inspect();
    if (!this.canInteract || !this.focused || this.maxWidth < 24 || this.resizing) return false;
    this.original = this.width; this.emit(); return true;
  }
  resizeBy(delta: number) {
    if (!this.resizing || !this.canInteract || !this.focused) return;
    const next = Math.max(24, Math.min(this.maxWidth, this.width + delta));
    if (next === this.width) return;
    this.candidate = next; this.rebuild(); this.emit();
  }
  finishResize(commit: boolean) {
    if (this.original === undefined) return;
    const before = this.width;
    if (!commit) this.candidate = this.original;
    this.original = undefined;
    if (before !== this.width) this.rebuild();
    this.emit();
  }
  setWidth(width: number): boolean {
    if (!Number.isInteger(width) || width < 24 || width > 48 || !this.alive) return false;
    this.original = undefined;
    if (this.width !== width) { this.candidate = width; this.rebuild(); }
    this.inspect(); this.emit(); return true;
  }
  setEnabled(enabled: boolean) {
    if (this.disposed || (enabled && !this.alive)) return;
    this.finishResize(false); this.enabled = enabled;
    if (enabled) this.inspect();
    else { this.release(); this.detach(); }
    this.emit();
  }
  prompt(start: boolean) {
    this.blocked = Math.max(0, this.blocked + (start ? 1 : -1));
    if (start) this.finishResize(false);
    this.queue(); this.emit();
  }
  setPaused(paused: boolean) {
    this.paused = paused;
    if (paused) this.finishResize(false); else this.queue();
    this.emit();
  }
  redraw(invalidate = true) { if (invalidate) this.panel.invalidate(); this.raw?.requestRender(); }

  private detach() {
    this.closeOverlay();
    const button = this.openButton; this.openButton = undefined; button?.hide();
    this.release();
    this.wasVisible = false;
    if (this.wrapper && this.raw && this.raw.layoutRoot === this.wrapper) {
      if (isViewportTUI(this.raw) && typeof this.raw.setLayoutRoot === "function") this.raw.setLayoutRoot(this.main);
      else {
        // 宿主已失去 root setter：只清空自己拥有的容器，保留原主界面全宽透传。
        // 不写宿主私有字段；保留引用，允许显式 off/dispose 在能力恢复后重试。
        this.wrapper.clear();
        if (this.main) this.wrapper.addChild(this.main, { basis: 0, grow: 1, minSize: 1 });
        return;
      }
    }
    this.wrapper = undefined; this.main = undefined;
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.enabled = false;
    this.finishResize(false); this.detach();
    if (this.pending) clearImmediate(this.pending);
    this.pending = undefined; this.unsubscribe?.(); this.unsubscribe = undefined;
    this.ctx.ui.setWidget(PROBE, undefined);
    this.emit();
  }
}
