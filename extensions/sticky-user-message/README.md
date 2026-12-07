# Sticky user message

Pins the user message that owns the top of the transcript, so the instruction you are reading under stays visible after its block scrolls out of the viewport.

The pinned row is **not** always the newest user message. It is the last rendered user message whose content has scrolled completely above the top of the viewport. With this transcript:

```text
user message 1
assistant
assistant
user message 2   <- still below the viewport
assistant
```

`user message 1` is pinned. While `user message 2` is visible at the top edge (including when jumping to a prompt or scrolling across a multi-line message), the row hides; once `user message 2` scrolls completely above the top edge, the row switches to it. Scrolling back above a message removes it from the row.

The row shows a one-line, ellipsized preview with a `↑` marker. Wheel scrolling over the row scrolls the transcript.

## Commands

| Command | Description |
| --- | --- |
| `/sticky` | Toggle the pinned row on or off |

## Limitations

- Fullscreen TUI only. In regular mode the terminal owns scrollback, so Pi cannot observe the viewport position.
- Uses fullscreen layout internals (the root `VStack`, `ScrollView`, and layout-node protocol) because the extension API does not expose the transcript viewport. If those internals change, the extension silently disables itself.
- The preview reads `UserMessageComponent`'s private `text` field and falls back to its rendered lines if that field is unavailable.
