import assert from "node:assert/strict";
import test from "node:test";

import { Container, ScrollView, Spacer, Text, VStack, visibleWidth } from "@earendil-works/pi-tui";
import { getLayoutBoxesAt, getScrollViewBox, renderLayoutFrame } from "@earendil-works/pi-tui/dist/layout.js";

import stickyUserMessageExtension, {
  StickyTranscriptWrapper,
  TranscriptOffsets,
  flattenMessageText,
  formatStickyLine,
  pickStickyMessage,
  resolveStickyMessage,
} from "../extensions/sticky-user-message/index.ts";

const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

const theme = {
  bg: (_color, text) => text,
  fg: (_color, text) => text,
};

// Mirrors Pi's UserMessageComponent: class name, private `text` field,
// optional top/bottom padding lines, and a render override.
class UserMessageComponent extends Container {
  constructor(text, options = {}) {
    super();
    const { lines, padY = 0, omitTextField = false } =
      typeof options === "number" ? { lines: options } : options;
    if (!omitTextField) this.text = text;
    if (lines === 0) return;

    const bodyLines = Array.isArray(lines)
      ? lines
      : Array.from({ length: lines ?? 1 }, () => text);

    if (padY > 0) this.addChild(new Spacer(padY));
    for (const line of bodyLines) this.addChild(new Text(line, 0, 0));
    if (padY > 0) this.addChild(new Spacer(padY));
  }

  render(width) {
    return super.render(width);
  }
}

function createFixture(options = {}) {
  const { follow = "none", firstOptions = {}, secondOptions = {} } = options;
  const document = new Container();
  const chat = new Container();
  document.addChild(new Text("HEADER", 0, 0));
  document.addChild(chat);

  const first = new UserMessageComponent("first instruction", firstOptions);
  chat.addChild(first);
  for (let index = 0; index < 12; index++) chat.addChild(new Text(`assistant ${index}`, 0, 0));

  const second = new UserMessageComponent(
    "1. block lifecycle\n2. your recommendation\n3. yes",
    secondOptions,
  );
  chat.addChild(second);
  for (let index = 0; index < 30; index++) chat.addChild(new Text(`later ${index}`, 0, 0));

  const transcript = new ScrollView(document, { follow, primary: true });
  const dockContent = new Container();
  dockContent.addChild(new Text("EDITOR", 0, 0));
  const dock = new VStack([{ component: dockContent, basis: "auto" }]);
  const root = new VStack([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]);

  let currentTheme = theme;
  const offsets = new TranscriptOffsets(document);
  const wrapper = new StickyTranscriptWrapper(transcript, offsets, () => currentTheme);
  root.children[0] = wrapper;
  root.entries[0].component = wrapper;
  wrapper.install();

  return {
    chat,
    dock,
    dockContent,
    document,
    first,
    offsets,
    root,
    second,
    setTheme(next) {
      currentTheme = next;
    },
    transcript,
    wrapper,
  };
}

/**
 * Render `root` and run any view-render reconciliations requested by layout.
 * Fails if layout fails to settle within a few frames (detects oscillation).
 */
function renderSettled(root, width = 40, height = 10) {
  let frame;
  let renders = 0;
  let requested = true;
  while (requested) {
    requested = false;
    renders += 1;
    assert.ok(renders <= 4, `layout did not converge within 4 frames (renders=${renders})`);
    frame = renderLayoutFrame(root, width, height, () => {
      requested = true;
    });
  }
  return { frame, renders };
}

/**
 * Emulates Pi 1.8.0's `renderLayoutFrame(..., reusableOutput)` leaf cache:
 * `[LAYOUT_NODE]()` still runs on every frame, while leaf components whose
 * object identity is present in `reusableOutput` reuse their prior lines
 * without calling `.render()`.
 */
function inspectStickyNodeWithReuse(wrapper, width, reusableOutput) {
  const node = wrapper[LAYOUT_NODE]();
  assert.equal(node.type, "vstack");
  const stickyEntry = node.entries.length === 2 ? node.entries[0] : undefined;
  const nextCache = new Map();

  let stickyLines = [];
  if (stickyEntry) {
    const reused = reusableOutput?.get(stickyEntry.component)?.get(width);
    stickyLines = reused ?? stickyEntry.component.render(width);
    nextCache.set(stickyEntry.component, new Map([[width, stickyLines]]));
  }

  return { node, stickyEntry, stickyLines, renderCache: nextCache };
}

test("flattens message text to one line", () => {
  assert.equal(flattenMessageText("  first\n\nsecond\tthird  "), "first second third");
  assert.equal(flattenMessageText("\x1b[31mred\x1b[39m\u0007\u009b text"), "red text");
});

test("picks the sticky message using full message spans", () => {
  const messages = [
    { start: 2, lastContent: 3 },
    { start: 20, lastContent: 24 },
    { start: 40, lastContent: 40 },
  ];
  assert.equal(pickStickyMessage(messages, 0), -1);
  assert.equal(pickStickyMessage(messages, 2), -1);
  assert.equal(pickStickyMessage(messages, 3), -1);
  assert.equal(pickStickyMessage(messages, 4), 0);
  assert.equal(pickStickyMessage(messages, 19), 0);
  // Jumping directly to message 2's top or scrolling through its lines hides sticky.
  assert.equal(pickStickyMessage(messages, 20), -1);
  assert.equal(pickStickyMessage(messages, 22), -1);
  assert.equal(pickStickyMessage(messages, 24), -1);
  assert.equal(pickStickyMessage(messages, 25), 1);
  assert.equal(pickStickyMessage(messages, 39), 1);
  assert.equal(pickStickyMessage(messages, 40), -1);
  assert.equal(pickStickyMessage(messages, 41), 2);
  assert.equal(pickStickyMessage(messages, 100), 2);
});

test("resolves fixed-point sticky selection without oscillation", () => {
  const messages = [
    { start: 2, lastContent: 2 },
    { start: 20, lastContent: 20 },
  ];

  // Tiny viewport cannot spare a row for the sticky bar.
  assert.equal(resolveStickyMessage(messages, 50, 1, 10, false), -1);

  // When followingEnd and the message still fits at full wrapperHeight, stay hidden
  // instead of stealing a row to force it off-screen.
  assert.equal(resolveStickyMessage(messages, 12, 10, 2, true), -1);
  assert.equal(resolveStickyMessage(messages, 13, 10, 3, true), 0);

  // Boundary where row=hidden gives scrollTop=19 (msg 0) and row=shown gives
  // scrollTop=20 (inside msg 1): must deterministically resolve to hidden (-1).
  assert.equal(resolveStickyMessage(messages, 29, 10, 19, true), -1);
  assert.equal(resolveStickyMessage(messages, 29, 10, 20, true), -1);
});

test("formats sticky lines within narrow widths without SGR 0 background resets", () => {
  for (const width of [1, 2, 3, 5, 20]) {
    const line = formatStickyLine("hello world こんにちは", width, theme);
    assert.equal(visibleWidth(line), width);
    assert.ok(!line.includes("\x1b[0m"), `unexpected SGR 0 reset in width=${width}: ${JSON.stringify(line)}`);
  }
});

test("records user message spans while preserving Container layout metadata", () => {
  const { chat, document, offsets, root } = createFixture({
    firstOptions: { padY: 1 },
    secondOptions: {
      padY: 1,
      lines: ["1. block lifecycle", "2. your recommendation", "3. yes"],
    },
  });
  // Empty user messages (0 rendered lines) must be ignored.
  chat.addChild(new UserMessageComponent("", { lines: 0 }));

  renderSettled(root);

  assert.equal(offsets.width, 40);
  assert.equal(offsets.messages.length, 2);
  // Real Container.prototype.render ran intact (mouseLayout on 0.85, childLines on 1.8+).
  assert.ok(document.mouseLayout || document.childLines);
  assert.ok(chat.mouseLayout || chat.childLines);

  const [m0, m1] = offsets.messages;
  assert.equal(m0.start, 1);
  assert.equal(m0.lastContent, 2);
  assert.equal(m1.lastContent - m1.start, 3);
});

test("falls back to rendered text if UserMessageComponent.text is unavailable", () => {
  const { offsets, root, transcript } = createFixture({
    firstOptions: { omitTextField: true },
  });
  renderSettled(root);

  transcript.scrollTo(offsets.messages[0].lastContent + 1);
  const { frame } = renderSettled(root);
  assert.match(frame.lines[0], /first instruction/);
});

test("pins the message that owns the top of the viewport across multi-line blocks", () => {
  const { offsets, root, transcript } = createFixture({
    firstOptions: { padY: 1 },
    secondOptions: {
      padY: 1,
      lines: ["1. block lifecycle", "2. your recommendation", "3. yes"],
    },
  });

  const initial = renderSettled(root);
  assert.ok(!initial.frame.lines[0].includes("first instruction"));

  const [m0, m1] = offsets.messages;

  // Scrolling to m0's top padding or text line keeps sticky hidden.
  transcript.scrollTo(m0.start);
  assert.equal(getScrollViewBox(renderSettled(root).frame, transcript)?.rect.y, 0);
  transcript.scrollTo(m0.lastContent);
  assert.equal(getScrollViewBox(renderSettled(root).frame, transcript)?.rect.y, 0);

  // Scrolling past m0's last content line pins m0.
  transcript.scrollTo(m0.lastContent + 1);
  let settled = renderSettled(root);
  assert.match(settled.frame.lines[0], /first instruction/);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 1);

  // Scrolling to m1's start (e.g. nextPrompt) or mid-block hides sticky:
  // neither stale m0 nor duplicate m1 is shown.
  transcript.scrollTo(m1.start);
  settled = renderSettled(root);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 0);
  assert.ok(!settled.frame.lines[0].includes("↑"));

  transcript.scrollTo(m1.start + 2);
  settled = renderSettled(root);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 0);
  assert.ok(!settled.frame.lines[0].includes("↑"));

  // Scrolling past m1's last content line pins m1.
  transcript.scrollTo(m1.lastContent + 1);
  settled = renderSettled(root, 60, 10);
  assert.match(settled.frame.lines[0], /1\. block lifecycle 2\. your recommendation/);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 1);

  // Scrolling back up so m1 is visible on screen (above m1, inside m0's reply)
  // immediately switches the sticky bar back to m0, never keeping m1 frozen.
  transcript.scrollTo(m1.start - 4);
  settled = renderSettled(root);
  assert.match(settled.frame.lines[0], /first instruction/);
  assert.ok(!settled.frame.lines[0].includes("block lifecycle"));

  // Scrolling all the way back to top removes sticky.
  transcript.scrollTo(0);
  settled = renderSettled(root);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 0);
  assert.ok(!settled.frame.lines[0].includes("↑"));
});

test("updates sticky bar on view-only scroll frames that reuse cached leaf output", () => {
  const { document, offsets, root, transcript, wrapper } = createFixture({
    secondOptions: {
      padY: 1,
      lines: ["1. block lifecycle", "2. your recommendation", "3. yes"],
    },
  });

  renderSettled(root);
  const [m0, m1] = offsets.messages;

  // Scroll past second message: sticky pins m1.
  transcript.scrollTo(m1.lastContent + 2);
  renderSettled(root);
  let reused = inspectStickyNodeWithReuse(wrapper, 40, undefined);
  assert.equal(reused.stickyLines.length, 1);
  assert.match(reused.stickyLines[0], /block lifecycle/);

  // Guard: document.render must NOT be called during view-only scroll frames.
  let documentRenders = 0;
  const origDocRender = document.render;
  document.render = (w) => {
    documentRenders += 1;
    return origDocRender.call(document, w);
  };

  // Scroll UP so m1 is back on screen (reproducing the screenshot bug!).
  transcript.scrollTo(m1.start - 3);
  reused = inspectStickyNodeWithReuse(wrapper, 40, reused.renderCache);
  assert.equal(reused.stickyLines.length, 1);
  assert.match(reused.stickyLines[0], /first instruction/);
  assert.ok(!reused.stickyLines[0].includes("block lifecycle"));
  assert.equal(documentRenders, 0);

  // Scroll UP to top: sticky disappears even with reusableOutput.
  transcript.scrollTo(0);
  reused = inspectStickyNodeWithReuse(wrapper, 40, reused.renderCache);
  assert.equal(reused.stickyLines.length, 0);
  assert.equal(reused.stickyEntry, undefined);
  assert.equal(documentRenders, 0);

  // Scroll DOWN past m1 again: sticky switches to m1 even with reusableOutput.
  transcript.scrollTo(m1.lastContent + 3);
  reused = inspectStickyNodeWithReuse(wrapper, 40, reused.renderCache);
  assert.equal(reused.stickyLines.length, 1);
  assert.match(reused.stickyLines[0], /block lifecycle/);
  assert.equal(documentRenders, 0);

  // Scrolling further while m1 stays pinned reuses the exact same leaf component.
  const previousLeaf = reused.stickyEntry.component;
  transcript.scrollTo(m1.lastContent + 6);
  reused = inspectStickyNodeWithReuse(wrapper, 40, reused.renderCache);
  assert.equal(reused.stickyEntry.component, previousLeaf);
  assert.equal(documentRenders, 0);

  document.render = origDocRender;
});

test("reconciles sticky bar during live streaming, content collapse, and dock resize", () => {
  const { chat, dockContent, root, transcript } = createFixture({ follow: "end" });
  chat.clear();

  const prompt = new UserMessageComponent("live instruction", { padY: 1 });
  chat.addChild(prompt);
  for (let i = 0; i < 3; i++) chat.addChild(new Text(`reply ${i}`, 0, 0));

  // Short transcript fits on screen: no sticky.
  let settled = renderSettled(root, 40, 10);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 0);

  // Stream more lines until prompt scrolls past the top while followingEnd.
  for (let i = 3; i < 15; i++) chat.addChild(new Text(`reply ${i}`, 0, 0));
  settled = renderSettled(root, 40, 10);
  assert.match(settled.frame.lines[0], /live instruction/);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 1);

  // Collapse content back down (e.g. Ctrl+O): sticky must disappear cleanly.
  chat.clear();
  chat.addChild(prompt);
  chat.addChild(new Text("short reply", 0, 0));
  settled = renderSettled(root, 40, 10);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 0);
  assert.ok(!settled.frame.lines[0].includes("↑"));

  // Grow dock so transcript viewport shrinks, pushing prompt off-screen.
  for (let i = 0; i < 6; i++) chat.addChild(new Text(`line ${i}`, 0, 0));
  settled = renderSettled(root, 40, 12);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 0);

  for (let i = 0; i < 5; i++) dockContent.addChild(new Text(`editor ${i}`, 0, 0));
  settled = renderSettled(root, 40, 12);
  assert.match(settled.frame.lines[0], /live instruction/);

  // Shrink dock back: prompt returns to viewport, sticky disappears.
  dockContent.clear();
  dockContent.addChild(new Text("EDITOR", 0, 0));
  settled = renderSettled(root, 40, 12);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 0);
});

test("handles disable, tiny height, non-layout render, wheel scroll, and theme changes", () => {
  const { offsets, root, setTheme, transcript, wrapper } = createFixture();
  renderSettled(root);
  transcript.scrollTo(offsets.messages[0].lastContent + 2);

  let settled = renderSettled(root);
  assert.match(settled.frame.lines[0], /first instruction/);

  // Wheel over the sticky row scrolls the transcript without forcing a content render.
  const boxes = getLayoutBoxesAt(settled.frame, 0, 0);
  const stickyLeaf = boxes.find((b) => typeof b.component.handleMouse === "function")?.component;
  assert.ok(stickyLeaf);
  const beforeScroll = transcript.scrollTop;
  const mouseResult = stickyLeaf.handleMouse({
    type: "wheel",
    button: "none",
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 40,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: 2,
  });
  assert.deepEqual(mouseResult, { handled: true, render: false });
  assert.equal(transcript.scrollTop, beforeScroll + 2);

  // Theme change updates the sticky row immediately.
  setTheme({
    bg: (_color, text) => `[BG:${text}]`,
    fg: (color, text) => `<${color}:${text}>`,
  });
  root.invalidate();
  settled = renderSettled(root);
  assert.match(settled.frame.lines[0], /^\[BG:<muted:↑ ><userMessageText:/);

  // Non-layout render (fullscreen exit transcript dump) omits the sticky row.
  const dumped = wrapper.render(40);
  assert.ok(!dumped[0].includes("↑ "));

  // Tiny terminal (wrapper height = 1): sticky collapses so transcript stays visible.
  settled = renderSettled(root, 40, 2);
  const scrollBox = getScrollViewBox(settled.frame, transcript);
  assert.equal(scrollBox?.rect.y, 0);
  assert.equal(scrollBox?.rect.height, 1);

  // Disable hides the sticky row.
  wrapper.enabled = false;
  settled = renderSettled(root, 40, 10);
  assert.equal(getScrollViewBox(settled.frame, transcript)?.rect.y, 0);
});

test("restores document.render and transcript.updateLayout on dispose", () => {
  const { document, root, transcript, wrapper } = createFixture();
  assert.notEqual(document.render, Container.prototype.render);
  assert.notEqual(transcript.updateLayout, ScrollView.prototype.updateLayout);

  wrapper.dispose();
  assert.equal(document.render, Container.prototype.render);
  assert.equal(transcript.updateLayout, ScrollView.prototype.updateLayout);
  assert.ok(renderSettled(root).frame.lines.length > 0);
});

test("extension lifecycle handles regular<->fullscreen mode switches and /sticky", async () => {
  const handlers = new Map();
  const commands = new Map();
  const pi = {
    on(event, fn) {
      handlers.set(event, fn);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
  };
  stickyUserMessageExtension(pi);

  const document = new Container();
  document.addChild(new UserMessageComponent("prompt"));
  const transcript = new ScrollView(document, { follow: "end", primary: true });
  const dock = new VStack([{ component: new Text("EDITOR"), basis: "auto" }]);
  const layoutRoot = new VStack([
    { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]);

  let currentTui = { mode: "regular", requestRender() {} };
  const notifications = [];
  const ctx = {
    mode: "tui",
    ui: {
      theme,
      setWidget(_key, factory) {
        if (typeof factory === "function") factory(currentTui, theme);
      },
      notify(message, level) {
        notifications.push({ message, level });
      },
    },
  };

  // Start in regular mode: does not wrap fullscreen root; /sticky warns.
  handlers.get("session_start")({}, ctx);
  assert.equal(layoutRoot.entries[0].component, transcript);
  await commands.get("sticky").handler("", ctx);
  assert.equal(notifications.at(-1).level, "warning");

  // Switch to fullscreen mode: /sticky lazily installs and enables.
  let renderRequests = 0;
  currentTui = {
    mode: "fullscreen",
    layoutRoot,
    requestRender() {
      renderRequests += 1;
    },
  };
  await commands.get("sticky").handler("", ctx);
  assert.notEqual(layoutRoot.entries[0].component, transcript);
  assert.match(notifications.at(-1).message, /enabled/);
  assert.ok(renderRequests > 0);

  // Second /sticky toggles off.
  await commands.get("sticky").handler("", ctx);
  assert.match(notifications.at(-1).message, /disabled/);

  // Switch back to regular mode: /sticky warns instead of toggling detached state.
  currentTui = { mode: "regular", requestRender() {} };
  await commands.get("sticky").handler("", ctx);
  assert.equal(notifications.at(-1).level, "warning");

  // Shutdown cleanly restores layoutRoot, document.render, and transcript.updateLayout.
  handlers.get("session_shutdown")({}, ctx);
  assert.equal(layoutRoot.entries[0].component, transcript);
  assert.equal(layoutRoot.children[0], transcript);
  assert.equal(document.render, Container.prototype.render);
  assert.equal(transcript.updateLayout, ScrollView.prototype.updateLayout);
});
