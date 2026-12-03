# Workbench components

[简体中文](README.zh-CN.md)

Run `pnpm --filter @aoa/console dev` from the repository root and open `/components.html` on the local URL printed in the terminal. The gallery renders the production React components with local fixtures. Sending a sample message echoes it on the page.

| Component | Used in | Contract |
| --- | --- | --- |
| WorkspaceSidebar | Conversation, work and settings | The workspace menu shows each role. Workspace settings belong above the account. The account menu shows the full address. The same component serves the desktop sidebar, icon rail and mobile drawer. Work titles share one leading edge. Completed rows show their timestamp, and other rows also show their status icon at the trailing edge. |
| WorkspaceToolbar | All signed-in pages | Place the navigation toggle first. Use one page title, with optional work status and page action. In the chat show workspace context when the sidebar is hidden. |
| SectionTabs | Members, work detail and evidence | Place inside Radix Tabs.Root. Match values to panels. Supply an unavailable reason to disable an evidence tab and skip it during arrow-key navigation. |
| WorkbenchIcon | Navigation, actions, status, timeline and trace | Choose a semantic name from the gallery. All interface glyphs come from Tabler Outline. Navigation uses 18px, actions 16px, inline indicators 14px and empty states 24px. Icons inherit text color. Their button or adjacent text provides the accessible name. |
| IconButton | Settings, sidebar, steps, pagination and quote dismissal | Supply a label for its accessible name and tooltip. The default button type is button. Icon controls have a 44px touch target. |
| WorkStatus / WorkStatusIcon | Sidebar, work list and detail | Pass the work state and needsMe. Use inline in lists and badge in headers. Icon-only rows supply the work name and status. |
| OverflowTitle | Sidebar work rows | Place within a width-constrained button or link. The parent supplies one tooltip with the state followed by the full title. Truncated text pans once on hover or keyboard focus and stays still with reduced motion. |
| Composer | Chat and work notes | Return the write promise from send. Retries retain the message ID. IME composition is respected and Shift+Enter inserts a newline. |
| EmptyState | New members’ work lists and empty traces | Supply a heading and explanation. Add an action when the user has a next step. |
| TraceView | Work detail | Supply the recorded start and duration of each span in milliseconds. Enter or Space opens a row. A tick represents a zero-duration sample. |

The components use [Moon tokens](../../../../brand/spec/moon.css). [components.css](components.css) owns shared control styles, while [style.css](../style.css) provides the composer layout. The gallery uses both stylesheets.

### Adding an interface icon

Choose an official Outline glyph that communicates the action or state and register it by use in `workbenchIcons`. If the library lacks that shape, draw on the appropriate keyline of a 24×24 canvas. Center a 2-unit stroke on each path, round its caps and joins, leave at least 1 unit at the canvas edge, use 2-unit radii on rectangles and allow 2 units between separate elements. [Tabler icon design guide](https://docs.tabler.io/icons/design-guide)

Export plain SVG paths with `fill="none"` and `stroke="currentColor"` on the root. Remove editor-generated groups, transforms and IDs. Render through `WorkbenchIcon` with the same stroke scaling as its neighbors. Compare in the gallery at the intended size, especially for 14px indicators in monochrome.

**Checks**

- Open a work from the list, switch to its trace, reload and expand a record. Browser Back should return directly to the original list.
- Select file changes on a step that has them, then select a step without changes. The step body should appear. Arrow keys should visit available panels.
- In the gallery, switch work states, inspect a failed span and send a two-line sample. Repeat at a narrow width, in dark mode and with reduced motion.
- Open the workspace menu with the keyboard and dismiss it with Escape. Focus returns to its trigger. Switch from an owner to a member and verify the settings row disappears.
- In chat, each work has one link among the loaded messages. An open question takes priority, then a delivered terminal report, then the latest related message. Only the confirmed report uses the result label.
- At 320px the detail title has up to two lines and the status sits beside the tabs. After closing the drawer, Tab continues from the navigation button.
- Compare the workspace switcher and a navigation row at rest, on hover and after Escape. Their edges align. Keyboard focus shows a left marker, with a system outline in forced colors. After Escape, select the current workspace with a mouse. The marker clears. With focus still on the closed trigger, press Shift, then an ordinary letter. The marker stays hidden. Tab away and Shift+Tab back to restore it. The mobile drawer reserves space for its close button.
- Inspect the gallery at actual size. The work folder and receipt use Tabler Folder and Check. A question, failure and disconnected work each have a distinct shape in monochrome.
- Open both the workspace and account menus with ArrowDown. Inspect the focused item while the menu is open. Arrow keys move the left marker, hovering an item clears it and Escape returns focus to the trigger.
