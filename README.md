# Local LLM Control Plane

Inventory · Malware Guard · Smart Deprecation · HF/X Ingest · Simultaneous LLM Arena

![Local LLM Control Plane](docs/screenshots/dashboard.jpg)

A local-first web control plane for discovering, inspecting, downloading, comparing, and lifecycle-managing local AI models across **Ollama**, **llama.cpp**, and scanned local model directories — built with unified-memory budget awareness and one-click health links to sibling UIs like **ComfyUI** and **OpenWebUI**.

## Features

- **Unified Model Inventory & Lifecycle** — Scans `~/.ollama/models` (reconciled against the live Ollama daemon), `./data/models`, and configured local model directories. Load, pause, resume, or unload models while tracking Apple Silicon unified memory allocation.
- **Static Malware & Header Verification** — Inspects GGUF, Safetensors, and Pickle v0–v5 opcode streams statically in memory before model execution, surfacing verification badges (`hf-verified`, `gguf-verified`, etc.) and requiring explicit operator confirmation for flagged weights.
- **Auto-Categorization & Persistent Notes** — Classifies models across General, Coding, Reasoning, Vision, Image, Video, Audio, and Embedding categories with manual overrides and Markdown notes.
- **Smart Ingest (Hugging Face & X)** — Paste a Hugging Face repo URL or X post URL to resolve hardware-fitted quantization candidates and manage resumable HTTP `Range` downloads with pre-flight disk checks.
- **Smart Deprecation** — Flags older model weights superseded by newly ingested versions, with safe opt-in confirmation before unloading or deleting files from disk.
- **Simultaneous LLM Arena** — Stream side-by-side single-model chats or 2–4 model Arena comparisons over SSE within memory safety bounds, record votes, and export sessions as Markdown or JSON.
- **Local Ecosystem Hub** — Live background health probes and quick-launch links for external local tools such as ComfyUI and OpenWebUI.
- **LAN-Safe Access Control** — Binds to `:8420` by default while enforcing a strict socket-address and `Host` header allowlist (loopback and `10.0.0.0/8` by default).

## Getting Started

### Prerequisites

- **Node.js** 22.5+ (uses built-in `node:sqlite`)
- Optional local runtimes: **Ollama** (`127.0.0.1:11434`) and/or **`llama-server`** (`llama.cpp`)

### Installation

```bash
npm install
```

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
| `PORT` | `8420` | HTTP port for the Hono API + static UI server |
| `HOST` | `0.0.0.0` | Listen address |
| `ALLOWED_CIDRS` | `127.0.0.0/8,::1,10.0.0.0/8` | Comma-separated client IP/CIDR allowlist |
| `ALLOWED_HOSTS` | *(derived from allowlist)* | Additional allowed `Host` header hostnames |

## Verification

```bash
npm run typecheck
npm run typecheck:contracts
npm test
```
