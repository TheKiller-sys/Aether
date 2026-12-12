# UI modularization acceptance checklist (6.6)

- [ ] `styles.css` remains the stylesheet entrypoint and imports the seven CSS modules.
- [ ] `index.html` loads only `js/main.js`; no legacy chat DOM, legacy modal markup, or `app.js` remains.
- [ ] Every route mounts from the hash router and releases requests, subscriptions, timers, and observers on unmount.
- [ ] Store updates notify at most once per animation frame; selectors reuse cached results for unchanged inputs.
- [ ] Thought and event feeds keep a bounded 200-item DOM window and load older items as the user scrolls.
- [ ] Runs and file trees keep a bounded DOM window; search is debounced at 150 ms.
- [ ] Inspector, run detail, and settings tabs expose tablist/tab/tabpanel semantics and keyboard selection.
- [ ] Dialogs trap focus, close on Escape, and restore focus to the opener.
- [ ] Skip link, live-region announcements, keyboard-operable file tree and runs table are present.
- [ ] Reduced-motion preferences are respected by both tokens and effects.
- [ ] At 1280px+, rail/workspace/inspector use three columns; 1024–1279px uses an inspector drawer; 720–1023px uses a full-screen inspector; below 720px uses a bottom rail, modal inspector, and single-column chat.
- [ ] SSE disconnection and retry count are visible; aborts are not presented as request failures.
- [ ] Metrics and run-list requests time out after 10 seconds; errors expose a retry action.
- [ ] No view imports or uses the legacy application, `pre()` for structured data, `JSON.stringify`, or inline `style` assignments.
- [ ] CSS contrast, especially warning-state text on dark and light surfaces, is at least 4.5:1.
- [ ] Chat composer exposes a labeled image-attachment button, thumbnails with a count and remove controls, and supports drag-and-drop and clipboard paste.
- [ ] Attachment errors, including the missing-active-project case, are visible and actionable.
- [ ] JavaScript and CSS syntax checks pass.
