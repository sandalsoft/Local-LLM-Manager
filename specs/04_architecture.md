# Stage 4 Architecture Specification (`04_architecture.md`)

## 1. Selected Stack & Justification (`CONST-STACK-001`)

| Layer | Technology | Justification Against `01_constraints.yaml` |
| :--- | :--- | :--- |
| **Language & Contracts** | **TypeScript 5.x (`strict: true`) + `zod`** | Shares zero-implementation `/contracts/*.ts` verbatim across server, React UI, and Vitest suite (`tsc --noEmit`). Eliminates cross-language serialization drift. |
| **HTTP & Streaming Server** | **Node.js 26 + `hono` + `@hono/node-server`** | Binds to `0.0.0.0:8420` by default (`HOST` configurable) and serves only loopback plus `10.0.0.0/8` clients via a socket-address allowlist (`CONST-PRIV-001`). Sub-millisecond routing overhead keeps cached inventory responses well under `500ms p95` (`CONST-LAT-001`). Native `ReadableStream` SSE powers 4-pane concurrent `ArenaSession` streaming. |
| **Persistence** | **Node Built-in `node:sqlite` (`DatabaseSync`, WAL mode)** | Zero native C++ compilation (`node-gyp` free), single-file durability at `./data/llm-manager.sqlite`, synchronous prepared statements (<2ms read latency). |
| **Malware & Header Scanner** | **Pure-TS Binary Inspector + `fflate` (ZIP central dir/stream)** | Parses GGUF (`0x46554747`), Safetensors (`uint64_le` JSON header), and Pickle v0–v5 opcode streams (`GLOBAL`, `STACK_GLOBAL`, `INST`, `REDUCE`) statically in memory (<30ms) without executing arbitrary Python code (`CONST-PRIV-001`, `CONST-COST-001`). |
| **Frontend UI** | **React 19 + Vite + Tailwind CSS v4 + `@tanstack/react-query` + `react-markdown` + `lucide-react`** | Responsive desktop-first control plane with cached optimistic queries, side-by-side 1–4 pane Arena grid, Markdown notes/transcripts, and visible `SecurityScanTag` badges. |
| **Verification** | **`typescript` (`tsc --noEmit`) + `vitest`** | Fast deterministic execution of clean-room unit tests, integration contract tests, and LLM classification/deprecation eval fixtures. |
| **Observability** | **Structured OpenTelemetry-compatible JSONL (`./logs/otel-traces.jsonl`)** | Zero-SaaS local trace & metric sink rotated at 50 MB feeding Stage 8 `asep-triage.py`. |

## 2. Process & Storage Topology

```mermaid
flowchart TD
    UI["React 19 Control Plane (Vite / Static served on :8420, loopback + 10.0.0.0/8)"]
    API["Hono API + SSE Server (:8420, allowlisted clients only)"]
    DB[("node:sqlite WAL (./data/llm-manager.sqlite)")]
    LOG[("OTel JSONL Sink (./logs/otel-traces.jsonl)")]

    INV["Inventory & Lifecycle Service + MalwareScanner"]
    INT["Categorization & Smart Deprecation Engine"]
    ING["HF / X Link Resolver & Range Downloader"]
    ARENA["Concurrent 1-4 Pane Arena Orchestrator"]
    ECO["Ecosystem Hub Service"]

    OLLAMA["Ollama Daemon (127.0.0.1:11434)"]
    LLAMA["Managed llama-server Child Processes (SIGSTOP/SIGCONT/SIGTERM)"]
    FS["Scanned Model Directories (~/.ollama/models, ./data/models, SCAN_DIRS, custom)"]
    HF["Hugging Face Hub API (?blobs=true&securityStatus=true) + X Syndication"]
    EXT["Sibling Local UIs (ComfyUI :8188, OpenWebUI :3000/:8080)"]

    UI <-->|"REST + SSE (/api/*)"| API
    API --> INV & INT & ING & ARENA & ECO
    INV & INT & ING & ARENA & ECO --> DB
    API --> LOG
    INV <--> OLLAMA & LLAMA & FS
    ING <--> HF & FS
    ARENA <--> OLLAMA & LLAMA
    ECO <--> EXT
```

### Default Discovery Paths
- `~/.ollama/models` (reconciled with live `http://127.0.0.1:11434/api/tags` and `/api/ps`)
- `./data/models` and any paths configured via `SCAN_DIRS` (excluding `node_modules`, `.git`, `data`, `logs`)
- Operator-configurable additional scan directories stored in SQLite `settings`

## 3. UI & API State Boundaries

- **`GET /api/inventory`** — Returns cached `ModelRecord[]`, `SecurityScanTag` badges, `DeprecationReview` banners, and live `MemoryBudget` (`<= 500ms p95`).
- **`POST /api/inventory/refresh`** — Triggers full runtime + directory scan, incremental `(path, size, mtime_ns)` malware verification, categorization, and deprecation pass (`<= 2000ms p95`).
- **`POST /api/models/:id/lifecycle`** — Executes `load`, `pause`, `resume`, or `unload` (`SIGSTOP`/`SIGCONT`/`SIGTERM` for `llama_cpp`; `keep_alive` transitions for `ollama`), enforcing `SecurityScanStatus` and `MemoryBudget` gates.
- **`POST /api/models/:id/security-override`** — Persists two-step SHA-256 operator trust override for an `unsafe` artifact.
- **`PUT /api/models/:id/note`, `PUT /api/models/:id/category` & `PUT /api/models/:id/alignment`** — Persists `ModelNote` markdown/tags, `category_locked = true` override, and manual `AlignmentProfile` (`aligned` | `ablated` | `uncensored` | `null` auto-reset).
- **`POST /api/models/:id/deprecation-action`** — Executes `"dismiss"` (`Keep Both`) or confirmed `"unload_and_delete"` (`confirm_delete_weights = true` + matching model ID).
- **`POST /api/ingestion/resolve`** — Resolves pasted HF URL / X post URL / post text into ranked `QuantizationCandidate[]` with community GGUF lookup and `?securityStatus=true` metadata (`<= 3000ms p95`).
- **`POST /api/ingestion/jobs` & `POST /api/ingestion/jobs/:id/control`** — Starts, pauses, resumes (HTTP `Range`), or cancels downloads after pre-flight disk check (`>= 1.1x size + 10 GB`).
- **`POST /api/arena/sessions`, `POST /api/arena/sessions/:id/turns` (SSE), `POST /api/arena/turns/:turnId/vote`, `GET /api/arena/sessions/:id/export`** — Enforces `1 <= models <= 4` and simultaneous `<= 112 GB` `MemoryBudget` fit, streams concurrent SSE deltas per model pane with 60s TTFT isolation, records votes, and exports Markdown/JSON.
- **`GET /api/ecosystem/links`, `POST /api/ecosystem/links`, `POST /api/ecosystem/links/:id/launch`** — Manages `ExternalAppLink` entries, 10s background health probes, and bounded 30s local launch commands.

## 4. Approved Third-Party Dependencies
- **Runtime:** `hono`, `@hono/node-server`, `zod`, `fflate`, `react`, `react-dom`, `@tanstack/react-query`, `react-markdown`, `lucide-react`
- **Build & Test:** `typescript`, `vite`, `@vitejs/plugin-react`, `tailwindcss`, `@tailwindcss/vite`, `vitest`, `tsx`, `@types/node`, `@types/react`, `@types/react-dom`

## Out of Scope
- External database servers (PostgreSQL, Redis) or Docker Compose requirements
- Exposing the control plane to the public internet or tunnels, or serving clients outside the loopback/`10.0.0.0/8` allowlist
- Native C++ addon dependencies requiring Xcode compilation
