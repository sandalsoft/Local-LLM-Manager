# Local LLM Control Plane

Inventory · Malware Guard · Smart Deprecation · HF/X Ingest · Simultaneous LLM Arena

![Local LLM Control Plane](docs/screenshots/dashboard.jpg)

A local-first web control plane for discovering, inspecting, downloading, comparing, and lifecycle-managing local AI models across **Ollama**, **llama.cpp**, and scanned local model directories — built with unified-memory budget awareness and one-click health links to sibling UIs like **ComfyUI** and **OpenWebUI**.

## Features

- **Unified Model Inventory & Lifecycle** — Scans `~/.ollama/models` (reconciled against the live Ollama daemon), `./data/models`, and extra paths configured via `SCAN_DIRS`. Load, pause, resume, or unload models while tracking Apple Silicon unified memory allocation.
- **Static Malware & Header Verification** — Inspects GGUF, Safetensors, and Pickle v0–v5 opcode streams statically in memory before model execution, surfacing verification badges (`hf-verified`, `gguf-verified`, etc.) and requiring explicit operator confirmation for flagged weights.
- **Auto-Categorization & Persistent Notes** — Classifies models across General, Coding, Reasoning, Vision, Image, Video, Audio, and Embedding categories with manual overrides and Markdown notes.
- **Smart Ingest (Hugging Face & X)** — Paste a Hugging Face repo URL or X post URL to resolve hardware-fitted quantization candidates and manage resumable HTTP `Range` downloads with pre-flight disk checks.
- **Smart Deprecation** — Flags older model weights superseded by newly ingested versions, with safe opt-in confirmation before unloading or deleting files from disk.
- **Simultaneous LLM Arena** — Stream side-by-side single-model chats or 2–4 model Arena comparisons over SSE within memory safety bounds, record votes, and export sessions as Markdown or JSON.
- **Local Ecosystem Hub** — Live background health probes and quick-launch links for external local tools such as ComfyUI and OpenWebUI.
- **Loopback-First Access Control** — Binds to `127.0.0.1:8420` by default, with optional LAN CIDR + `Host` header allowlisting via `.env` for trusted private networks.

## Getting Started

### Prerequisites

- **Node.js** 22.5+ (uses built-in `node:sqlite` and `process.loadEnvFile`)
- Optional local runtimes: **Ollama** (`127.0.0.1:11434`) and/or **`llama-server`** (`llama.cpp`)

### Installation

```bash
npm install
cp .env.example .env
```

Edit `.env` if you want to add local model directories (`SCAN_DIRS=~/Models`) or opt into trusted home-LAN access.

### Development

Run the API server (`:8420`) and Vite UI dev server (`:5173`, proxying `/api` to `:8420`) in separate terminals:

```bash
npm run dev
npm run dev:ui
```

### Production Build & Start

Build the frontend bundle into `dist/client` and serve both the UI and API from `:8420`:

```bash
npm run build
npm start
```

Then open `http://localhost:8420`.

## Configuration

| Environment Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Listen address (`127.0.0.1` loopback by default; `0.0.0.0` for LAN) |
| `PORT` | `8420` | HTTP port for the Hono API + static UI server |
| `ALLOWED_CIDRS` | `127.0.0.0/8,::1` (or `...,10.0.0.0/8` on non-loopback `HOST`) | Comma-separated client IP/CIDR allowlist checked against socket `remoteAddress` |
| `ALLOWED_HOSTS` | `localhost` (+ allowlisted CIDR IPs) | Additional allowed `Host` header hostnames (e.g. `my-mac.local`) |
| `SCAN_DIRS` | *(empty — scans `./data/models` + `~/.ollama/models`)* | Comma-separated extra directories to scan for model files (supports `~/`) |
| `HF_TOKEN` | *(unset)* | Optional Hugging Face token for gated repositories |
| `GEMINI_API_KEY` | *(unset)* | Optional cloud fallback key for metadata-only link/category classification |

## Security Note

This control plane has **no user authentication** and exposes administrative local actions (loading/unloading models, deleting confirmed deprecated weights, and launching configured local apps).

- Keep the default `HOST=127.0.0.1` on laptops or untrusted/shared networks (office Wi-Fi, cafes, VPNs).
- Only set `HOST=0.0.0.0` and widen `ALLOWED_CIDRS` on a trusted private home LAN, and never expose `:8420` or `:5173` to the public internet or reverse tunnels.

## Verification

```bash
npm run typecheck
npm run typecheck:contracts
npm test
```

## License

Released under the [MIT License](LICENSE).
