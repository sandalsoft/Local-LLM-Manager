# Capability Specification: `ecosystem_hub`

## Overview
Defines configurable `ExternalAppLink` management (pre-seeded with ComfyUI and OpenWebUI), non-blocking loopback/local HTTP health polling, contextual model-card deep-link actions, and optional bounded local startup command execution.

## Requirements & Acceptance Skeletons

### `REQ-ECO-001` — Pre-Seeded & Custom `ExternalAppLink` Registry
- **EARS:** `THE EcosystemService SHALL initialize default ExternalAppLink entries for ComfyUI (http://127.0.0.1:8188) and OpenWebUI (http://127.0.0.1:3000 with fallback probe http://127.0.0.1:8080) on first startup, and SHALL persist operator-added, edited, or deleted ExternalAppLink configurations in SQLite.`
- **Acceptance Skeleton:**
  - `GIVEN` a fresh installation with an empty SQLite database
  - `WHEN` `EcosystemService` initializes
  - `THEN` ComfyUI and OpenWebUI `ExternalAppLink` entries exist and custom links added by the operator survive restarts

### `REQ-ECO-002` — Non-Blocking Periodic Health Probes
- **EARS:** `WHILE the application server is running, THE EcosystemService SHALL probe each configured ExternalAppLink health URL every 10000ms with a 1500ms per-probe timeout, setting status to online on HTTP 2xx/3xx responses and offline on connection refusal or timeout WITHOUT blocking inventory or chat endpoints.`
- **Acceptance Skeleton:**
  - `GIVEN` ComfyUI listening on `127.0.0.1:8188` returning HTTP 200 and OpenWebUI stopped on `127.0.0.1:3000`
  - `WHEN` the health probe cycle executes
  - `THEN` ComfyUI reports `online`, OpenWebUI reports `offline` within 1500ms, and dashboard API latency remains <= 500ms p95

### `REQ-ECO-003` — Contextual Model-Card Deep-Link Actions
- **EARS:** `WHERE a ModelRecord has ModelCategory in [image_generation, video_generation] or RuntimeBackend equal to ollama, THE EcosystemService SHALL expose contextual ExternalAppLink launch targets (ComfyUI for image/video models, OpenWebUI for Ollama chat/vision models) directly on that ModelRecord inventory representation.`
- **Acceptance Skeleton:**
  - `GIVEN` an `image_generation` `ModelRecord` (`flux1-dev.safetensors`) and an `ollama` `coding` `ModelRecord` (`qwen2.5-coder:32b`)
  - `WHEN` inventory cards are rendered
  - `THEN` `flux1-dev.safetensors` includes an `"Open in ComfyUI"` action target and `qwen2.5-coder:32b` includes an `"Open in OpenWebUI"` action target

### `REQ-ECO-004` — Bounded Optional Local Startup Command & Diagnostic Fallback
- **EARS:** `WHERE an ExternalAppLink defines an operator-configured launch_command, WHEN the operator triggers Launch while status is offline, THE EcosystemService SHALL spawn the configured local command, set status to starting, poll health every 1000ms for up to 30000ms, transition to online upon HTTP 2xx/3xx, OR transition back to offline with the last 20 lines of stderr IF 30000ms elapses or the process exits non-zero.`
- **Acceptance Skeleton:**
  - `GIVEN` an `ExternalAppLink` with a `launch_command` that exits with code 1 after 2 seconds
  - `WHEN` the operator triggers Launch
  - `THEN` status transitions `offline -> starting -> offline` and returns the captured stderr diagnostic output

## Out of Scope
- Embedding external UI iframes that break Content-Security-Policy or X-Frame-Options
- Constructing or mutating ComfyUI node-graph JSON workflows inside this application
- Remote SSH process launching on external machines
