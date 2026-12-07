# Capability Specification: `inventory_and_lifecycle`

## Overview
Defines deterministic requirements for discovering `ModelRecord` artifacts across `RuntimeBackend` providers (`ollama`, `llama_cpp`, `local_directory`), executing zero-cost static malware scanning with visible `SecurityScanTag` badges, enforcing `MemoryBudget` ceilings, transitioning `RuntimeState`, and persisting `ModelNote` annotations.

## Requirements & Acceptance Skeletons

### `REQ-INV-001` — Multi-Backend Inventory Discovery Bound
- **EARS:** `WHEN an inventory refresh is triggered, THE InventoryService SHALL query the Ollama daemon on 127.0.0.1:11434, inspect managed llama_cpp processes, and scan configured local_directory paths to return the reconciled ModelRecord list WITHIN 2000ms p95.`
- **Acceptance Skeleton:**
  - `GIVEN` configured `local_directory` folders containing GGUF and Safetensors files and a running `ollama` daemon
  - `WHEN` an inventory refresh is requested
  - `THEN` 100% of present artifacts are returned as `ModelRecord` entries within 2000ms p95 without duplicating previously cataloged fingerprints

### `REQ-INV-002` — Cached Dashboard State Latency Bound
- **EARS:** `WHEN the web client requests current inventory state without forcing a full filesystem rescan, THE InventoryService SHALL return all ModelRecord entries, RuntimeState values, SecurityScanTag badges, and MemoryBudget metrics WITHIN 500ms p95.`
- **Acceptance Skeleton:**
  - `GIVEN` 50 cataloged `ModelRecord` entries in SQLite and cached runtime state
  - `WHEN` the dashboard state endpoint is polled
  - `THEN` the complete payload responds within 500ms p95

### `REQ-INV-003` — Static Malware Scanning & Visible `SecurityScanTag`
- **EARS:** `WHEN a ModelRecord is discovered or modified on disk, THE MalwareScanner SHALL validate GGUF or Safetensors binary headers and statically inspect pickle opcodes (.pt, .pth, .bin, .ckpt, .pkl) against an explicit module allowlist (torch, numpy, collections, builtins safe primitives) WITHOUT executing arbitrary code WITHIN 5000ms, assigning both a SecurityScanStatus and a visible SecurityScanTag to the ModelRecord.`
- **Acceptance Skeleton:**
  - `GIVEN` a `.safetensors` image model and a `.pt` file containing an `os.system` `GLOBAL` pickle opcode
  - `WHEN` `MalwareScanner` inspects both artifacts
  - `THEN` the `.safetensors` `ModelRecord` receives `SecurityScanStatus = clean` and `SecurityScanTag = safetensors-verified`, AND the `.pt` `ModelRecord` receives `SecurityScanStatus = unsafe` and `SecurityScanTag = pickle-unsafe` rendered on its inventory card

### `REQ-INV-004` — Unsafe Model Execution Gate & Two-Step SHA-256 Override
- **EARS:** `IF a ModelRecord has SecurityScanStatus equal to unsafe and lacks an explicit SHA-256 operator trust override, THEN THE LifecycleController SHALL reject any load, resume, or ArenaSession execution request for that ModelRecord.`
- **Acceptance Skeleton:**
  - `GIVEN` a `ModelRecord` with `SecurityScanStatus = unsafe` and `SecurityScanTag = pickle-unsafe`
  - `WHEN` the operator attempts to load the model without completing the two-step SHA-256 trust confirmation
  - `THEN` `LifecycleController` blocks process execution and returns a structured security block error; `WHEN` the operator submits a confirmed SHA-256 trust override matching the file digest, `THEN` loading is permitted for that exact digest

### `REQ-INV-005` — Malware Scan Timeout & Corrupt Header Fallback
- **EARS:** `IF MalwareScanner exceeds 5000ms or encounters a truncated header while inspecting a ModelRecord, THEN THE MalwareScanner SHALL set SecurityScanStatus to warning and SecurityScanTag to scan-warning without crashing the inventory scan.`
- **Acceptance Skeleton:**
  - `GIVEN` a truncated `.gguf` file with an incomplete tensor header
  - `WHEN` `MalwareScanner` runs during inventory discovery
  - `THEN` the `ModelRecord` is marked `SecurityScanStatus = warning` and `SecurityScanTag = scan-warning`, and all remaining models finish scanning

### `REQ-INV-006` — Pause, Resume, and Unload Transitions Across Backends
- **EARS:** `WHEN the operator issues a pause, resume, or unload command on a ModelRecord, THE LifecycleController SHALL apply SIGSTOP (pause), SIGCONT (resume), or SIGTERM (unload) for llama_cpp processes, and SHALL apply Ollama keep_alive transitions (0s unload, 5m idle pause, -1 pinned running) for ollama models, updating RuntimeState accordingly.`
- **Acceptance Skeleton:**
  - `GIVEN` a `ModelRecord` running on `llama_cpp` with `RuntimeState = running`
  - `WHEN` the operator triggers `pause` followed by `resume` and then `unload`
  - `THEN` `RuntimeState` transitions `running -> paused -> running -> stopping -> downloaded` via `SIGSTOP`, `SIGCONT`, and `SIGTERM`

### `REQ-INV-007` — Apple Silicon `MemoryBudget` Guardrail on Single-Model Load
- **EARS:** `IF loading a single ModelRecord causes active allocations plus estimated model footprint to exceed the MemoryBudget allocatable ceiling (host physical RAM minus 16 GB default OS safety reserve, i.e., 112 GB on a 128 GB host) without an explicit operator headroom override, THEN THE LifecycleController SHALL halt the load and return a memory warning detailing required vs. available bytes.`
- **Acceptance Skeleton:**
  - `GIVEN` 95 GB already allocated by running models on a 128 GB host (17 GB remaining below the 112 GB ceiling)
  - `WHEN` the operator requests loading a 24 GB `ModelRecord` without `force_memory_override = true`
  - `THEN` the load is halted with a structured `MemoryBudget` warning showing 24 GB required vs. 17 GB allocatable headroom

### `REQ-INV-008` — Persistent `ModelNote` Survival Across Rescans & Confirmed Deletion Only
- **EARS:** `THE InventoryService SHALL persist ModelNote markdown and tags keyed by canonical artifact identity across filesystem rescans, AND SHALL delete physical model weight files on disk ONLY WHEN the operator submits an explicit per-model delete confirmation token.`
- **Acceptance Skeleton:**
  - `GIVEN` a `ModelRecord` with a saved `ModelNote`
  - `WHEN` an inventory rescan executes or an unconfirmed delete call is attempted
  - `THEN` the `ModelNote` remains intact after rescan AND physical weight deletion is rejected unless `confirm_delete_weights = true` matches the target `ModelRecord` ID

### `REQ-INV-009` — Recursive Directory Events Watcher & Partial Download Detection (`RuntimeState = downloading`)
- **EARS:** `WHEN directory watching is enabled, THE InventoryService SHALL watch configured scanDirectories via recursive filesystem events to automatically reconcile created, growing, renamed, and deleted model artifacts without manual rescans; WHILE an artifact carries a partial download suffix (.part, .partial, .incomplete, .crdownload, .download, .tmp, or .aria2 sidecar) OR is actively growing on disk, THE InventoryService SHALL catalog it under its canonical target model identity with RuntimeState = downloading and SecurityScanStatus = pending, deferring MalwareScanner inspection and DeprecationEngine evaluation UNTIL the file settles at its final filename and transitions to RuntimeState = downloaded.`
- **Acceptance Skeleton:**
  - `GIVEN` a running system with `watchDirectories = true` watching `~/models`
  - `WHEN` an external process writes `Model-7B-Q4_K_M.gguf.part` (or streams bytes directly into `Model-7B-Q4_K_M.gguf`) and subsequently completes the file
  - `THEN` `InventoryService` automatically surfaces `Model-7B-Q4_K_M.gguf` with `RuntimeState = downloading`, blocks load requests while incomplete, and automatically scans and transitions the same `ModelRecord` ID to `RuntimeState = downloaded` once writing finishes

## Out of Scope
- Antivirus kernel extensions or paid cloud sandboxing services
- Automatic background deletion of weight files without explicit operator confirmation
- Distributed VRAM pooling across multiple physical hosts
