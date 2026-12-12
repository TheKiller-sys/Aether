# UI conventions

## Creating a view

1. Add `public/js/views/<name>.js` and register its dynamic import in `core/router.js`.
2. Export `mount({ host, params, ui })`. Build DOM with the shared helpers/components; do not write user or server data with `innerHTML`.
3. Keep an `AbortController` for requests and pass its signal to `requestJson`.
4. Keep every `on()` and store `subscribe()` cleanup callback. Abort requests, clear timers, disconnect observers, and unsubscribe in `unmount()`.
5. Ignore `AbortError` in user-facing error handling. Show real failures with `showError`; the retry action remounts the current route.
6. Debounce interactive search inputs at 150 ms. Use a bounded DOM window and `IntersectionObserver` for long lists.
7. Preserve semantic controls and keyboard operation. Use `mountTabs` for tabs and `mountTable` for tabular data.

## Data and accessibility

- Use `kvGrid`, badges, tables, and dedicated widgets for structured values. Do not use the shared `pre()` helper to display structured data; the helper has been removed.
- Keep the inspector state synchronized in `window.ui.inspector` and `store.ui.inspector`.
- Use `aria-live="polite"` for incremental status/event streams and `aria-live="assertive"` for urgent error announcements.
- Provide visible focus indicators, descriptive accessible names, and a skip link to the main route mount.
- Use CSS classes and design tokens; do not assign inline `style` properties.
- Respect `prefers-reduced-motion` and the explicit `data-motion="reduce"` preference.
