import { basename } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";
import { displayText, type NodeKind } from "./tree.ts";

export interface DragTarget {
  path: string;
  root: string;
  kind: NodeKind;
  screenX: number;
  screenY: number;
  droppable: boolean;
}

interface DragLayout {
  label: string;
  droppable: boolean;
  row: number;
  col: number;
  width: number;
}

interface DragMount {
  layout: DragLayout;
  handle?: OverlayHandle;
}

function formatDragLabel(target: DragTarget): string {
  const rawName = target.path === target.root ? "." : (basename(target.path) || target.path);
  const name = displayText(rawName);
  let tag = name;
  if (target.kind === "file") tag = `@${name}`;
  else if (target.kind === "directory") tag = target.path === target.root ? "." : `${name}/`;
  else if (target.kind === "symlink") tag = `↗ ${name}`;
  return target.droppable ? `[+ ${tag}]` : `[ ${tag} ]`;
}

function computeDragLayout(target: DragTarget, columns: number, rows: number): DragLayout {
  const label = formatDragLabel(target);
  const maxWidth = Math.max(4, Math.min(40, columns - 2));
  const width = Math.max(4, Math.min(maxWidth, visibleWidth(label)));
  // 优先放在指针右下方，贴近右/下边缘时向左上翻转，确保不覆盖指针所在格。
  const preferredRow = target.screenY + 1 < rows ? target.screenY + 1 : Math.max(0, target.screenY - 1);
  const row = Math.max(0, Math.min(preferredRow, rows - 1));
  const preferredCol = target.screenX + 2 + width <= columns ? target.screenX + 2 : Math.max(0, target.screenX - width - 1);
  const col = Math.max(0, Math.min(preferredCol, columns - width));
  return { label, droppable: target.droppable, row, col, width };
}

// 跟随指针的单行非捕获胶囊；布局始终避开 (screenX, screenY)，不影响松手命中测试。
export class DragFeedback implements Component {
  private mount?: DragMount;
  private layout?: DragLayout;
  private signature = "";
  private disposed = false;

  constructor(readonly tui: TUI, private theme: () => Theme) {}

  private mountOverlay(layout: DragLayout): DragMount {
    const mount: DragMount = { layout };
    mount.handle = this.tui.showOverlay({
      render: (w) => this.mount === mount ? this.render(w) : [],
      invalidate: () => { if (this.mount === mount) this.invalidate(); },
    }, {
      nonCapturing: true, anchor: "top-left", margin: 0,
      get row() { return mount.layout.row; }, get col() { return mount.layout.col; },
      get width() { return mount.layout.width; }, get maxHeight() { return 1; },
      visible: (cols, rws) => this.mount === mount && !this.disposed && cols >= 6 && rws >= 2,
    });
    return mount;
  }

  update(target: DragTarget | undefined): void {
    const columns = this.tui.terminal.columns, rows = this.tui.terminal.rows;
    if (this.disposed) return;
    if (!target || columns < 6 || rows < 2) { this.hide(); return; }
    const layout = computeDragLayout(target, columns, rows);
    const signature = `${layout.label}|${layout.droppable ? 1 : 0}|${layout.row}|${layout.col}|${layout.width}`;
    this.layout = layout;
    if (this.mount) this.mount.layout = layout;
    else this.mount = this.mountOverlay(layout);
    if (signature !== this.signature) { this.signature = signature; this.tui.requestRender(); }
  }

  hide(): void {
    const mount = this.mount; this.mount = undefined;
    this.layout = undefined; this.signature = "";
    mount?.handle?.hide();
  }

  dispose(): void { this.disposed = true; this.hide(); }
  invalidate(): void {}

  render(width: number): string[] {
    const layout = this.layout;
    if (!layout || this.disposed || width < 1) return [];
    const text = truncateToWidth(layout.label, width, "…", true);
    return [this.theme().fg(layout.droppable ? "accent" : "muted", text)];
  }
}
