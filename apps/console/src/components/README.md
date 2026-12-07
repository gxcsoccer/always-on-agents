# Workbench components

[简体中文](README.zh-CN.md)

Run `pnpm --filter @aoa/console dev` from the repository root and open `/components.html` on the local URL printed in the terminal. Each of the fifteen [Moon UI component families](../ui/index.ts) has a light and a dark interactive sample. Wrap new UI in `Surface` and load the generated Moon tokens. On desktop, the workspace sits in a floating panel framed by the warm canvas sidebar; the sidebar header places the compact workspace switcher on the left and a quiet collapse icon button on the right, a borderless `⌘K` search trigger sits beneath it on workspace views (omitted visually in Settings while keeping `⌘K` active), and the footer holds a personal account row whose menu opens Settings, My Authorizations, and Sign out. A contextual settings link opens the same destination and offers a return to the originating record. Panels, bubbles and dialogs use the 14px panel token.

Run `pnpm check:styles` to check color, typography, corner radius and z-index in CSS and inline styles. Review spacing and motion in the gallery. The declaration-specific legacy exceptions in `design/console-style-exceptions.json` expire when their declarations change.

The table below describes the existing workbench components, available at `/components.html?legacy`. Both galleries use local fixtures.

| Component | Used in | Contract |
| --- | --- | --- |
| WorkspaceSidebar | Signed-in workspace | Core navigation places Chat, All work, and Workflows above a quiet Channels section (Feishu, GitHub, Webhook). Chat opens the viewer’s web conversation and nests recent web conversations with a 1px vertical subtree guide when several exist. All work stays a single clean row with an accent waiting badge (and hover tooltip) rather than permanent work shortcuts. Expanded channel rooms render under the same 1px subtree guide, folding the omitted large-group notice into an info tooltip on the "All conversations" link while keeping full notice copy on directory pages. The header pairs the workspace switcher with the desktop collapse icon, and the footer renders a subtly separated personal account row with an outlined initial avatar, primary-weight handle with secondary domain, and popover menu for Settings, My Authorizations, and Sign out. |
| WorkspaceToolbar | All signed-in pages | Use one page title, with optional work status and page action. Desktop private chat uses a borderless fade header with the channel context; group conversations show the toolbar at drawer widths. Group work and workflow links sit beside the read-only notice. |
| SidebarToggle | Desktop sidebar header and component gallery | A single Tabler split-pane icon button sits at the right end of the desktop sidebar header (with a hover tooltip showing `⇧⌘S` / `Ctrl+Shift+S`) and stacks neatly below the workspace badge when collapsed, keeping the same DOM button so keyboard focus stays intact. |
| TabList / SectionTabs | Members, work detail and evidence | Members and work detail use the shared Moon tab list. Evidence retains SectionTabs. Both expose unavailable reasons and support arrow-key navigation. |
| WorkbenchIcon | Navigation, actions, status, timeline and trace | Choose a semantic name from the gallery. All interface glyphs come from Tabler Outline. For Moon UI use 16px for navigation and buttons, 14px inline, and a fixed 1.3px stroke. Icons inherit text color. Their button or adjacent text provides the accessible name. |
| IconButton | Settings, sidebar, steps, pagination and quote dismissal | Supply a label for its accessible name and tooltip. The default button type is button. Icon controls have a 44px touch target. |
| ListRow / WorkStatus | Work list and detail | The list shows each visible work’s source, status and update time. A native link opens a private task or a recorded run. Status words use ink and the mark shows attention. A count with + is a lower bound while more records or permissions are pending. |
| OverflowTitle | Sidebar work rows | Place within a width-constrained button or link. The parent supplies one tooltip with the state followed by the full title. Truncated text pans once on hover or keyboard focus and stays still with reduced motion. |
| Composer | Chat and work notes | Return the write promise from send. Retries retain the message ID. IME composition is respected and Shift+Enter inserts a newline. |
| EmptyState | New members’ work lists and empty traces | Supply a heading and explanation. Add an action when the user has a next step. |
| TraceView | Work detail | Supply the recorded start and duration of each span in milliseconds. Enter or Space opens a row. A tick represents a zero-duration sample. |

The components use [Moon tokens](../../../../brand/spec/moon.css). [components.css](components.css) owns shared control styles, while [style.css](../style.css) provides the composer layout. The gallery uses both stylesheets.

### Adding an interface icon

Choose an official Outline glyph that communicates the action or state and register it by use in `workbenchIcons`. If the library lacks that shape, draw on the appropriate keyline of a 24×24 canvas. Center a 2-unit stroke on each path, round its caps and joins, leave at least 1 unit at the canvas edge, use 2-unit radii on rectangles and allow 2 units between separate elements. [Tabler icon design guide](https://docs.tabler.io/icons/design-guide)

Export plain SVG paths with `fill="none"` and `stroke="currentColor"` on the root. Remove editor-generated groups, transforms and IDs. Render new UI with `Glyph`, whose SVG shapes use non-scaling strokes. Compare in the gallery at the intended size, especially for 14px indicators in monochrome.

**Checks**

- Open a work from the list, switch to its trace, reload and expand a record. Browser Back should return directly to the original list.
- Select file changes on a step that has them, then select a step without changes. The step body should appear. Arrow keys should visit available panels.
- In the gallery, switch work states, inspect a failed span and send a two-line sample. Repeat at a narrow width, in dark mode and with reduced motion.
- Open the workspace menu with the keyboard and dismiss it with Escape. Focus returns to its trigger. Switch from an owner to a member and verify that account settings remain available and membership management is hidden.
- In chat, each work has one link among the loaded messages. An open question takes priority, then a delivered terminal report, then the latest related message. Only the confirmed report uses the result label.
- At 320px the detail title has up to two lines and the status sits beside the tabs. After closing the drawer, Tab continues from the navigation button.
- Select the current workspace with a pointer, then press Shift or a letter. Tab away and Shift+Tab back to reveal a rounded outline around the row. Check the system highlight in forced colors.
- Inspect the gallery at actual size. The work folder and receipt use Tabler Folder and Check. A question, failure and disconnected work each have a distinct shape in monochrome.
- Open the workspace menu with ArrowDown. Arrow keys move the outline, pointer hover uses a fill, and Escape returns focus to the trigger. The desktop toggle uses the same outline with a circular shape.
- Open a completed work. The timeline excerpts its delivered final reply, falling back to the worker report. Open the full result to read the original evidence, including in the workbench tab at narrow widths.
- From a workflow run, open its merged result, reload, close the panel and use the browser Back button. Both timer and event workflows restore the result after checking the links from the visible run history.
