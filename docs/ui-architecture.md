# UI architecture

## Module tree

```text
public/
  index.html
  styles.css
  css/
    tokens.css
    base.css
    layout.css
    components.css
    widgets.css
    views.css
    effects.css
  js/
    main.js
    core/
      api.js
      format.js
      icons.js
      prefs.js
      router.js
      sse.js
      store.js
    components/
      commandPalette.js
      inspector.js
      modal.js
      table.js
      tabs.js
      toast.js
    views/
      chat.js
      common.js
      diagnostics.js
      files.js
      projects.js
      runDetail.js
      runs.js
      settings.js
    widgets/
      errorCard.js
      eventFeed.js
      fileLedger.js
      phasePipeline.js
      perspectiveLadder.js
      thoughtStream.js
      verificationCard.js
```

`styles.css` is the stable CSS entrypoint. `main.js` initializes appearance preferences, the shared SSE connection, router, inspector, palette, and toast host. The hash router loads one view at a time; each view exports `mount({ host, params, ui })` and `unmount()`.

## SSE and store contract

`core/sse.js` owns one `EventSource` for `/api/events`, dispatches named events from `KNOWN`, applies each event to `core/store.js`, and then notifies event-specific and wildcard subscribers. `on(type, handler)` returns an unsubscribe callback. Event handlers receive `(data, type)`; `data` is the parsed event payload.

Store writes (`setState` and `reduceEvent`) schedule one notification per animation frame. `getState()` returns the latest state synchronously. Components should read that state when handling a notification rather than expecting the subscriber argument to be a snapshot.

| SSE event family | Store projection |
|---|---|
| `agent_phase_changed`, `coding_task_*`, `coding_part_*`, `coding_run_completed` | `run.phase` and `run.pipeline` |
| `coding_file_written`, `coding_edit_applied` | Deduplicated `run.ledger` |
| `coding_runtime_autofix_*` | `run.verification` |
| `coding_replan_inserted` | `run.repairCycle.history` |
| `coding_*` trace events | `thought.byRun[runId]` |
| `chat_thinking_start/step/end` | `thought.steps` (events for a non-active `sessionId` are ignored) |
| `tool_pending_created/resolved`, `pending_snapshot` | `pending.actions` |
| connection callbacks | `conn.connected`, `conn.retries` |

Views and widgets must unsubscribe from every event/store subscription in their cleanup callback.

## View endpoints

| View | REST endpoints |
|---|---|
| Chat | `/api/sessions`, `/api/sessions/:id`, `/api/chat`, `/api/tools/pending`, `/api/tools/confirm/:id`, `/api/tools/reject/:id`, `/api/answer/:runId` |
| Runs | `/api/runs?limit=200` |
| Run detail | `/api/runs/:id`, `/api/runs/:id/trace`, `/api/runs/:id/verification`, `/api/runs/:id/screenshots` |
| Projects | `/api/projects/summaries`, `/api/projects/:id/context`, `/api/projects/:id/start-command`, project create/activate/rename/delete endpoints |
| Files | `/api/files`, `/api/files/recent`, `/api/files/content` |
| Settings | `GET` and `PATCH /api/config` |
| Diagnostics | `/api/diagnostics`, `/api/metrics`, `/api/system/info`, `/api/traces?limit=50`, `/api/terminals` |

The diagnostics terminal additionally uses `/api/terminals/:id/output` and `/api/terminals/:id/write`. The backend requires terminal authentication to be configured before this API is enabled.

## Visor local de imagenes

El contrato `view_image` usa `OpenCV/Tesseract` mediante la API local y devuelve
metricas geometricas como nitidez, contornos, lineas, circulos, OCR y orientacion.
Las tools `image_ocr`, `image_compare` e `image_api_health` exponen OCR, comparacion
de imagenes y estado del servicio. Estas herramientas no reconocen personas,
objetos concretos ni escenas semanticas; esas preguntas siguen requiriendo el
fallback de vision LLM cuando esta habilitado.
