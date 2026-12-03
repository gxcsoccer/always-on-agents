# Workbench components

[简体中文](README.zh-CN.md)

Run `pnpm --filter @aoa/console dev` from the repository root and open `/components.html` on the local URL printed in the terminal. The gallery renders the production React components with local fixtures. Sending a sample message echoes it on the page.

| Component | Used in | Contract |
| --- | --- | --- |
| SectionTabs | Members, work detail and evidence | Place inside Radix Tabs.Root. Match values to panels. Supply an unavailable reason to disable an evidence tab and skip it during arrow-key navigation. |
| IconButton | Settings, sidebar, steps, pagination and quote dismissal | Supply a label for its accessible name and tooltip. The default button type is button. |
| WorkStatus / WorkStatusIcon | Sidebar, work list and detail | Pass the work state and needsMe. Use inline in lists and badge in headers. Icon-only rows supply the work name and status. |
| OverflowTitle | Sidebar work rows | Place within a button or link in a width-constrained layout. Truncated text pans once on hover or keyboard focus and stays still with reduced motion. |
| Composer | Chat and work notes | Return the write promise from send. Retries retain the message ID. IME composition is respected and Shift+Enter inserts a newline. |
| EmptyState | New members’ work lists and empty traces | Supply a heading and explanation. Add an action when the user has a next step. |
| TraceView | Work detail | Supply the recorded start and duration of each span in milliseconds. Enter or Space opens a row. A tick represents a zero-duration sample. |

The components use [Moon tokens](../../../../brand/spec/moon.css). [components.css](components.css) owns shared control styles, while [style.css](../style.css) provides the composer layout. The gallery uses both stylesheets.

**Checks**

- Open a work from the list, switch to its trace, reload and expand a record. Browser Back should return directly to the original list.
- Select file changes on a step that has them, then select a step without changes. The step body should appear. Arrow keys should visit available panels.
- In the gallery, switch work states, inspect a failed span and send a two-line sample. Repeat at a narrow width, in dark mode and with reduced motion.
