/**
 * Sticky User Message
 *
 * Pins the user message that owns the top of the fullscreen transcript, so the
 * instruction you are currently reading under stays visible after its block
 * scrolls out of the viewport.
 *
 * The pinned message is the last rendered user message whose block has scrolled
 * completely above the transcript's top edge. While a user message is visible
 * at the top edge (including when jumping to a prompt or scrolling across a
 * multi-line message), or when no user message is above the top edge, the row
 * disappears.
 *
 * Fullscreen only. Regular mode leaves scrolling to the terminal, so Pi cannot
 * observe the viewport there.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import {
  Container,
  ScrollView,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type VStack,
} from "@earendil-works/pi-tui";

const WIDGET_KEY = "sticky-user-message";
const COMMAND_NAME = "sticky";
const STICKY_PREFIX = "↑ ";
const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

export interface MessageSpan {
  /** First rendered line of the message block (including top padding). */
  start: number;
  /** Last non-empty rendered line of the message block (inclusive). */
  lastContent: number;
}

export interface RecordedUserMessage extends MessageSpan {
  component: Component;
  fallbackText: string;
}

interface StackEntryLike {
  component: Component;
  [key: string]: unknown;
}

interface LayoutRootLike extends VStack {
  children: Component[];
  entries: StackEntryLike[];
}

interface ContainerChildLinesLike {
  width: number;
  children: readonly Component[];
  parts: readonly (readonly string[])[];
  lines: readonly string[];
}

interface ContainerMouseLayoutLike {
  width: number;
  children: readonly { component: Component; height: number }[];
}

interface CachedLineMetrics {
  lastContentOffset: number;
  fallbackText: string;
}

interface CachedMouseMetrics extends CachedLineMetrics {
  width: number;
  height: number;
  text: string | undefined;
}

interface ChildLinesSnapshotEntry {
  container: Container;
  childLines: ContainerChildLinesLike;
}

/** Collapse a user message to a single safe, readable line. */
export function flattenMessageText(text: string): string {
  return stripTerminalSequences(text)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Index of the user message that owns the top of the viewport, or -1 when no
 * message has scrolled above `scrollTop` or when a user message itself is
 * currently visible at the top edge.
 */
export function pickStickyMessage(
  messages: readonly MessageSpan[],
  scrollTop: number,
): number {
  let low = 0;
  let high = messages.length - 1;
  let candidate = -1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (messages[mid].start <= scrollTop) {
      candidate = mid;
      low = mid + 1;
    } else high = mid - 1;
  }

  if (candidate < 0) return -1;
  return messages[candidate].lastContent < scrollTop ? candidate : -1;
}

/**
 * Fixed-point sticky selection accounting for the 1-row viewport reduction when
 * the sticky row is shown. Deterministic and oscillation-free across boundary
 * transitions, resize, and live streaming.
 */
export function resolveStickyMessage(
  messages: readonly MessageSpan[],
  contentHeight: number,
  wrapperHeight: number,
  scrollTop: number,
  followingEnd: boolean,
): number {
  if (wrapperHeight < 2 || messages.length === 0) return -1;

  const maxHidden = Math.max(0, contentHeight - wrapperHeight);
  const scrollHidden = followingEnd
    ? maxHidden
    : Math.max(0, Math.min(scrollTop, maxHidden));
  if (pickStickyMessage(messages, scrollHidden) < 0) return -1;

  const maxShown = Math.max(0, contentHeight - (wrapperHeight - 1));
  const scrollShown = followingEnd
    ? maxShown
    : Math.max(0, Math.min(scrollTop, maxShown));
  return pickStickyMessage(messages, scrollShown);
}

/** Format a single full-width sticky header row that always fits within `width`. */
export function formatStickyLine(body: string, width: number, theme: Theme): string {
  const safeWidth = Math.max(1, Math.floor(width));
  const prefixWidth = visibleWidth(STICKY_PREFIX);

  if (safeWidth <= prefixWidth) {
    const clipped = stripTerminalSequences(truncateToWidth(STICKY_PREFIX, safeWidth, ""));
    const padding = " ".repeat(Math.max(0, safeWidth - visibleWidth(clipped)));
    return theme.bg("userMessageBg", theme.fg("muted", clipped) + padding);
  }

  const available = safeWidth - prefixWidth;
  // truncateToWidth inserts SGR 0 around its ellipsis, which would clear
  // userMessageBg and userMessageText on the ellipsis and trailing padding.
  const truncated = stripTerminalSequences(truncateToWidth(body, available, "…"));
  const content = theme.fg("muted", STICKY_PREFIX) + theme.fg("userMessageText", truncated);
  const padding = " ".repeat(Math.max(0, safeWidth - visibleWidth(content)));
  return theme.bg("userMessageBg", content + padding);
}

function isUserMessageComponent(component: Component): boolean {
  return (
    component instanceof UserMessageComponent ||
    component.constructor?.name === "UserMessageComponent"
  );
}

function isPlainContainer(component: Component): component is Container {
  return (
    Array.isArray((component as { children?: unknown }).children) &&
    (component.render === Container.prototype.render ||
      component.constructor?.name === "Container")
  );
}

function isScrollViewLike(value: unknown): value is ScrollView {
  if (value instanceof ScrollView) return true;
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ScrollView> & { child?: unknown };
  return (
    value.constructor?.name === "ScrollView" &&
    typeof candidate.scrollBy === "function" &&
    typeof candidate.updateLayout === "function" &&
    typeof candidate.getContentWidth === "function" &&
    typeof candidate.scrollTop === "number" &&
    candidate.child !== undefined
  );
}

function isContainerLike(value: unknown): value is Container {
  if (value instanceof Container) return true;
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<Container>;
  return (
    Array.isArray(candidate.children) &&
    typeof candidate.render === "function" &&
    typeof candidate.invalidate === "function"
  );
}

function userMessageText(component: Component): string | undefined {
  // UserMessageComponent keeps its raw prompt in a private field; fall back to
  // the rendered lines if Pi ever renames or hides it.
  const text = (component as { text?: unknown }).text;
  return typeof text === "string" ? text : undefined;
}

function messageBody(message: RecordedUserMessage): string {
  const raw = userMessageText(message.component);
  const flattened = raw !== undefined ? flattenMessageText(raw) : message.fallbackText;
  return flattened || message.fallbackText || "(no text)";
}

function computeLineMetrics(lines: readonly string[]): CachedLineMetrics {
  let lastContentOffset = lines.length - 1;
  const plainParts: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const plain = stripTerminalSequences(lines[index]).trim();
    if (plain.length > 0) {
      lastContentOffset = index;
      plainParts.push(plain);
    }
  }
  return {
    lastContentOffset,
    fallbackText: flattenMessageText(plainParts.join(" ")),
  };
}

function getChildLines(
  container: Container,
  width: number,
): ContainerChildLinesLike | undefined {
  const value = (container as unknown as { childLines?: unknown }).childLines;
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<ContainerChildLinesLike>;
  if (
    candidate.width !== width ||
    !Array.isArray(candidate.children) ||
    !Array.isArray(candidate.parts) ||
    candidate.children.length !== candidate.parts.length
  )
    return undefined;
  return candidate as ContainerChildLinesLike;
}

function getMouseLayout(
  container: Container,
  width: number,
): ContainerMouseLayoutLike | undefined {
  const value = (container as unknown as { mouseLayout?: unknown }).mouseLayout;
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<ContainerMouseLayoutLike>;
  if (candidate.width !== width || !Array.isArray(candidate.children)) return undefined;
  return candidate as ContainerMouseLayoutLike;
}

/**
 * Observes user message spans after the transcript document renders without
 * replacing Container's own render logic, keeping Pi's incremental child-line
 * cache and mouse hit-testing layout intact.
 */
export class TranscriptOffsets {
  width = -1;
  contentHeight = 0;
  messages: RecordedUserMessage[] = [];
  private readonly document: Container;
  private installed = false;
  private readonly hadOwnRender: boolean;
  private readonly previousRender: Component["render"];
  private patchedRender: Component["render"] | undefined;
  private lastSnapshot: ChildLinesSnapshotEntry[] | undefined;
  private readonly lineMetricsCache = new WeakMap<readonly string[], CachedLineMetrics>();
  private readonly mouseMetricsCache = new WeakMap<Component, CachedMouseMetrics>();

  constructor(document: Container) {
    this.document = document;
    this.hadOwnRender = Object.prototype.hasOwnProperty.call(document, "render");
    this.previousRender = document.render;
  }

  install(): void {
    if (this.installed) return;
    this.installed = true;
    this.patchedRender = (width: number) => this.renderDocument(width);
    this.document.render = this.patchedRender;
  }

  dispose(): void {
    if (!this.installed) return;
    this.installed = false;
    this.lastSnapshot = undefined;
    if (this.patchedRender && this.document.render !== this.patchedRender) return;
    if (this.hadOwnRender) this.document.render = this.previousRender;
    else delete (this.document as { render?: Component["render"] }).render;
  }

  private renderDocument(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const lines = this.previousRender.call(this.document, safeWidth);
    this.syncFromDocument(safeWidth, lines.length);
    return lines;
  }

  private syncFromDocument(width: number, lineCount: number): void {
    if (
      this.width === width &&
      this.contentHeight === lineCount &&
      this.lastSnapshot !== undefined &&
      this.lastSnapshot.every(
        ({ container, childLines }) => getChildLines(container, width) === childLines,
      )
    )
      return;

    const messages: RecordedUserMessage[] = [];
    const snapshot: ChildLinesSnapshotEntry[] = [];
    const allHadChildLines = this.collectFromContainer(
      this.document,
      width,
      0,
      messages,
      snapshot,
    ).allHadChildLines;

    this.width = width;
    this.contentHeight = lineCount;
    this.messages = messages;
    this.lastSnapshot = allHadChildLines ? snapshot : undefined;
  }

  private metricsForLines(lines: readonly string[]): CachedLineMetrics {
    let cached = this.lineMetricsCache.get(lines);
    if (!cached) {
      cached = computeLineMetrics(lines);
      this.lineMetricsCache.set(lines, cached);
    }
    return cached;
  }

  private metricsForMouseChild(
    component: Component,
    width: number,
    height: number,
  ): CachedLineMetrics {
    const text = userMessageText(component);
    const cached = this.mouseMetricsCache.get(component);
    if (
      cached &&
      cached.width === width &&
      cached.height === height &&
      cached.text === text
    )
      return cached;
    const metrics = computeLineMetrics(component.render(width));
    this.mouseMetricsCache.set(component, { width, height, text, ...metrics });
    return metrics;
  }

  private collectFromContainer(
    container: Container,
    width: number,
    baseY: number,
    messages: RecordedUserMessage[],
    snapshot: ChildLinesSnapshotEntry[],
  ): { y: number; allHadChildLines: boolean } {
    const childLines = getChildLines(container, width);
    if (childLines) {
      snapshot.push({ container, childLines });
      let y = baseY;
      let allHadChildLines = true;

      for (let index = 0; index < childLines.children.length; index++) {
        const child = childLines.children[index];
        const part = childLines.parts[index];

        if (isUserMessageComponent(child)) {
          if (part.length > 0) {
            const metrics = this.metricsForLines(part);
            messages.push({
              component: child,
              start: y,
              lastContent: y + metrics.lastContentOffset,
              fallbackText: metrics.fallbackText,
            });
          }
        } else if (isPlainContainer(child)) {
          const nested = this.collectFromContainer(child, width, y, messages, snapshot);
          if (!nested.allHadChildLines) allHadChildLines = false;
        }

        y += part.length;
      }

      return { y, allHadChildLines };
    }

    const mouseLayout = getMouseLayout(container, width);
    if (mouseLayout) {
      let y = baseY;
      for (const entry of mouseLayout.children) {
        const child = entry.component;
        if (isUserMessageComponent(child)) {
          if (entry.height > 0) {
            const metrics = this.metricsForMouseChild(child, width, entry.height);
            messages.push({
              component: child,
              start: y,
              lastContent: y + metrics.lastContentOffset,
              fallbackText: metrics.fallbackText,
            });
          }
        } else if (isPlainContainer(child)) {
          this.collectFromContainer(child, width, y, messages, snapshot);
        }
        y += entry.height;
      }
      return { y, allHadChildLines: false };
    }

    let y = baseY;
    for (const child of container.children) {
      if (isUserMessageComponent(child)) {
        const part = child.render(width);
        if (part.length > 0) {
          const metrics = this.metricsForLines(part);
          messages.push({
            component: child,
            start: y,
            lastContent: y + metrics.lastContentOffset,
            fallbackText: metrics.fallbackText,
          });
        }
        y += part.length;
      } else if (isPlainContainer(child)) {
        y = this.collectFromContainer(child, width, y, messages, snapshot).y;
      } else {
        y += child.render(width).length;
      }
    }
    return { y, allHadChildLines: false };
  }
}

class StickyRowLeaf implements Component {
  private readonly body: string;
  private readonly theme: Theme;
  private readonly transcript: ScrollView;
  private cachedWidth = -1;
  private cachedLine: string | undefined;

  constructor(body: string, theme: Theme, transcript: ScrollView) {
    this.body = body;
    this.theme = theme;
    this.transcript = transcript;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    if (safeWidth === this.cachedWidth && this.cachedLine !== undefined)
      return [this.cachedLine];
    this.cachedWidth = safeWidth;
    this.cachedLine = formatStickyLine(this.body, safeWidth, this.theme);
    return [this.cachedLine];
  }

  invalidate(): void {
    this.cachedWidth = -1;
    this.cachedLine = undefined;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel" || !event.wheelDelta) return undefined;
    this.transcript.scrollBy(event.wheelDelta);
    return { handled: true, render: false };
  }
}

/**
 * Wraps the fullscreen transcript ScrollView in a dynamic VStack layout node.
 *
 * Implementing `[LAYOUT_NODE]()` directly lets Pi's `renderLayoutFrame`
 * re-evaluate the sticky bar on every view-only scroll render (`reusableOutput`)
 * while leaving the transcript document cached in `reusableOutput` (O(viewport)).
 * Swapping the lightweight leaf component only when the pinned message or theme
 * changes keeps unchanged scroll frames cached too.
 */
export class StickyTranscriptWrapper extends Container {
  enabled = true;
  private readonly transcript: ScrollView;
  private readonly offsets: TranscriptOffsets;
  private readonly getTheme: () => Theme;
  private installed = false;
  private readonly hadOwnUpdateLayout: boolean;
  private readonly previousUpdateLayout: ScrollView["updateLayout"];
  private patchedUpdateLayout: ScrollView["updateLayout"] | undefined;

  private wrapperHeight: number;
  private contentHeight = 0;
  private activeComponent: Component | undefined;
  private activeBody: string | undefined;
  private activeTheme: Theme | undefined;
  private activeRow: StickyRowLeaf | undefined;

  private renderedComponent: Component | undefined;
  private renderedBody: string | undefined;
  private renderedRowHeight = 0;
  private lastReconcileSignature: string | undefined;
  private lastRequestRender: (() => void) | undefined;

  constructor(
    transcript: ScrollView,
    offsets: TranscriptOffsets,
    getTheme: () => Theme,
  ) {
    super();
    this.transcript = transcript;
    this.offsets = offsets;
    this.getTheme = getTheme;
    this.wrapperHeight = transcript.viewportHeight;
    this.hadOwnUpdateLayout = Object.prototype.hasOwnProperty.call(
      transcript,
      "updateLayout",
    );
    this.previousUpdateLayout = transcript.updateLayout;
    this.addChild(transcript);
  }

  install(): void {
    if (this.installed) return;
    this.installed = true;
    this.offsets.install();
    this.patchedUpdateLayout = (
      contentHeight: number,
      viewportHeight: number,
      requestRender?: () => void,
    ) => this.handleTranscriptLayout(contentHeight, viewportHeight, requestRender);
    this.transcript.updateLayout = this.patchedUpdateLayout;
  }

  dispose(): void {
    if (!this.installed) return;
    this.installed = false;
    this.offsets.dispose();
    if (
      this.patchedUpdateLayout &&
      this.transcript.updateLayout === this.patchedUpdateLayout
    ) {
      if (this.hadOwnUpdateLayout) this.transcript.updateLayout = this.previousUpdateLayout;
      else
        delete (this.transcript as { updateLayout?: ScrollView["updateLayout"] })
          .updateLayout;
    }
  }

  invalidate(): void {
    this.activeComponent = undefined;
    this.activeBody = undefined;
    this.activeTheme = undefined;
    this.activeRow = undefined;
    this.lastReconcileSignature = undefined;
    super.invalidate();
  }

  /** Request a redraw from the most recent fullscreen layout pass, if any. */
  requestLayoutRender(): void {
    this.lastRequestRender?.();
  }

  /** Non-layout renders (e.g. fullscreen exit transcript output) omit the sticky row. */
  render(width: number): string[] {
    return this.transcript.render(width);
  }

  [LAYOUT_NODE]() {
    const desired = this.resolveCurrentSticky();
    const transcriptEntry = {
      component: this.transcript,
      basis: 0,
      grow: 1,
      shrink: 1,
      minSize: 1,
    };

    if (!desired) {
      this.renderedComponent = undefined;
      this.renderedBody = undefined;
      this.renderedRowHeight = 0;
      return {
        type: "vstack" as const,
        entries: [transcriptEntry],
        gap: 0,
        align: "stretch" as const,
      };
    }

    const theme = this.getTheme();
    if (
      !this.activeRow ||
      this.activeComponent !== desired.component ||
      this.activeBody !== desired.body ||
      this.activeTheme !== theme
    ) {
      this.activeComponent = desired.component;
      this.activeBody = desired.body;
      this.activeTheme = theme;
      this.activeRow = new StickyRowLeaf(desired.body, theme, this.transcript);
    }

    this.renderedComponent = desired.component;
    this.renderedBody = desired.body;
    this.renderedRowHeight = 1;

    return {
      type: "vstack" as const,
      entries: [
        { component: this.activeRow, basis: 1, grow: 0, shrink: 1, minSize: 0 },
        transcriptEntry,
      ],
      gap: 0,
      align: "stretch" as const,
    };
  }

  private resolveCurrentSticky(): { component: Component; body: string } | undefined {
    if (!this.enabled) return undefined;
    const contentHeight =
      this.offsets.width >= 0 ? this.offsets.contentHeight : this.contentHeight;
    const index = resolveStickyMessage(
      this.offsets.messages,
      contentHeight,
      this.wrapperHeight,
      this.transcript.scrollTop,
      this.transcript.isFollowingEnd,
    );
    if (index < 0) return undefined;
    const message = this.offsets.messages[index];
    return {
      component: message.component,
      body: messageBody(message),
    };
  }

  private handleTranscriptLayout(
    contentHeight: number,
    viewportHeight: number,
    requestRender?: () => void,
  ): void {
    this.previousUpdateLayout.call(
      this.transcript,
      contentHeight,
      viewportHeight,
      requestRender,
    );

    this.contentHeight = Math.max(0, Math.floor(contentHeight));
    this.wrapperHeight = Math.max(0, Math.floor(viewportHeight)) + this.renderedRowHeight;
    if (typeof requestRender === "function") this.lastRequestRender = requestRender;

    const desired = this.resolveCurrentSticky();
    const matches =
      desired?.component === this.renderedComponent &&
      desired?.body === this.renderedBody;

    if (matches) {
      this.lastReconcileSignature = undefined;
      return;
    }

    const signature = `${this.contentHeight}:${this.wrapperHeight}:${this.transcript.scrollTop}:${this.transcript.isFollowingEnd ? 1 : 0}:${desired?.body ?? ""}`;
    if (signature === this.lastReconcileSignature) return;
    this.lastReconcileSignature = signature;
    requestRender?.();
  }
}

interface StickyInstance {
  readonly enabled: boolean;
  isMountedOn(tui: TUI): boolean;
  toggle(tui: TUI): void;
  dispose(tui?: TUI): void;
}

const EMPTY_WIDGET: Component = {
  render: () => [],
  invalidate: () => {},
};

function probeTui(ctx: ExtensionContext): TUI | undefined {
  let tui: TUI | undefined;
  try {
    ctx.ui.setWidget(WIDGET_KEY, (value) => {
      tui = value;
      return EMPTY_WIDGET;
    });
  } catch {
    return undefined;
  } finally {
    try {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
    } catch {
      // Ignore teardown races.
    }
  }
  return tui;
}

function asLayoutRoot(value: unknown): LayoutRootLike | undefined {
  if (!value || typeof value !== "object") return undefined;
  const root = value as Partial<LayoutRootLike>;
  if (!Array.isArray(root.children) || !Array.isArray(root.entries)) return undefined;
  if (typeof root.render !== "function" || typeof root.invalidate !== "function")
    return undefined;
  return value as LayoutRootLike;
}

function install(tui: TUI | undefined, ctx: ExtensionContext): StickyInstance | undefined {
  if (!tui || tui.mode !== "fullscreen") return undefined;

  // In fullscreen, Pi mounts a VStack of [transcript ScrollView, input dock]
  // as the layout root. We wrap the transcript so the sticky row sits above
  // the scroll viewport instead of covering transcript content.
  const root = asLayoutRoot((tui as unknown as { layoutRoot?: unknown }).layoutRoot);
  if (!root) return undefined;

  const transcriptEntry = root.entries.find((entry) => isScrollViewLike(entry.component));
  const transcript = transcriptEntry?.component;
  if (!transcriptEntry || !isScrollViewLike(transcript)) return undefined;

  const transcriptIndex = root.children.indexOf(transcript);
  if (transcriptIndex < 0) return undefined;

  const document = (transcript as unknown as { child?: unknown }).child;
  if (!isContainerLike(document)) return undefined;

  const offsets = new TranscriptOffsets(document);
  const wrapper = new StickyTranscriptWrapper(transcript, offsets, () => ctx.ui.theme);

  const restoreLayout = () => {
    if (transcriptEntry.component !== wrapper) return;
    transcriptEntry.component = transcript;
    const wrapperIndex = root.children.indexOf(wrapper);
    if (wrapperIndex >= 0) root.children[wrapperIndex] = transcript;
  };

  try {
    wrapper.install();
    root.children[transcriptIndex] = wrapper;
    transcriptEntry.component = wrapper;
    root.invalidate();
    tui.requestRender();
  } catch (error) {
    restoreLayout();
    wrapper.dispose();
    throw error;
  }

  return {
    get enabled() {
      return wrapper.enabled;
    },
    isMountedOn(currentTui: TUI) {
      const currentRoot = (currentTui as unknown as { layoutRoot?: unknown }).layoutRoot;
      return (
        currentTui.mode === "fullscreen" &&
        currentRoot === root &&
        transcriptEntry.component === wrapper
      );
    },
    toggle(currentTui: TUI) {
      wrapper.enabled = !wrapper.enabled;
      wrapper.invalidate();
      currentTui.requestRender();
    },
    dispose(currentTui?: TUI) {
      wrapper.dispose();
      if (transcriptEntry.component === wrapper) {
        restoreLayout();
        root.invalidate();
        if (currentTui) currentTui.requestRender();
        else {
          wrapper.requestLayoutRender();
          tui.requestRender();
        }
      }
    },
  };
}

export default function stickyUserMessageExtension(pi: ExtensionAPI) {
  let instance: StickyInstance | undefined;
  let unsupportedInFullscreen = false;

  const tryInstall = (ctx: ExtensionContext): TUI | undefined => {
    const tui = probeTui(ctx);
    if (!tui || tui.mode !== "fullscreen") return tui;
    if (instance?.isMountedOn(tui)) return tui;
    instance?.dispose();
    instance = install(tui, ctx);
    unsupportedInFullscreen = !instance;
    return tui;
  };

  pi.on("session_start", (_event, ctx) => {
    instance?.dispose();
    instance = undefined;
    unsupportedInFullscreen = false;
    if (ctx.mode !== "tui") return;
    tryInstall(ctx);
  });

  pi.on("input", (_event, ctx) => {
    if (instance || unsupportedInFullscreen || ctx.mode !== "tui") return;
    tryInstall(ctx);
  });

  pi.on("session_shutdown", () => {
    instance?.dispose();
    instance = undefined;
    unsupportedInFullscreen = false;
  });

  pi.registerCommand(COMMAND_NAME, {
    description: "Toggle the sticky user message row",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") return;
      const tui = probeTui(ctx);
      if (!tui || tui.mode !== "fullscreen") {
        ctx.ui.notify(
          "Sticky user message is only available in fullscreen TUI mode",
          "warning",
        );
        return;
      }

      if (!instance || !instance.isMountedOn(tui)) {
        instance?.dispose();
        instance = install(tui, ctx);
        unsupportedInFullscreen = !instance;
        if (!instance) {
          ctx.ui.notify(
            "Sticky user message is only available in fullscreen TUI mode",
            "warning",
          );
          return;
        }
        ctx.ui.notify("Sticky user message enabled", "info");
        return;
      }

      instance.toggle(tui);
      ctx.ui.notify(
        instance.enabled ? "Sticky user message enabled" : "Sticky user message disabled",
        "info",
      );
    },
  });
}
