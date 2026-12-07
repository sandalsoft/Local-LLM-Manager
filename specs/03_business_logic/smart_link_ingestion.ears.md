# Capability Specification: `smart_link_ingestion`

## Overview
Defines deterministic extraction of Hugging Face model repositories from pasted URLs or X (Twitter) posts, zero-cost HF Hub security status inspection, hardware-aware `QuantizationCandidate` ranking (including automatic community GGUF repo discovery), and resumable `IngestionJob` execution.

## Requirements & Acceptance Skeletons

### `REQ-ING-001` — Hugging Face & X Post Link Resolution Within 3000ms
- **EARS:** `WHEN the operator pastes a Hugging Face URL, an X post URL, or raw post text, THE LinkResolver SHALL extract direct huggingface.co/<namespace>/<repo> identifiers or query public X syndication/oEmbed metadata to resolve candidate repositories and ranked QuantizationCandidate options WITHIN 3000ms p95.`
- **Acceptance Skeleton:**
  - `GIVEN` an X post text or URL containing `https://huggingface.co/Qwen/Qwen3-32B-GGUF`
  - `WHEN` the operator submits the input into Smart Ingestion
  - `THEN` `LinkResolver` resolves the HF repository metadata and ranked `QuantizationCandidate` preview within 3000ms p95

### `REQ-ING-002` — Linkless X Post Model Name Search & Mandatory Confirmation State
- **EARS:** `IF a pasted X post contains no literal huggingface.co link, THEN THE LinkResolver SHALL extract candidate model names, query the public Hugging Face Hub search API, and set IngestionJob state to awaiting_confirmation requiring explicit operator repository selection before downloading.`
- **Acceptance Skeleton:**
  - `GIVEN` a pasted post stating `"Just released DeepCoder-14B-Preview, beats everything at coding!"` with no URL
  - `WHEN` `LinkResolver` processes the text
  - `THEN` matching HF Hub repositories are returned with `IngestionJob` in `awaiting_confirmation` and zero bytes are downloaded until the operator confirms a repository

### `REQ-ING-003` — Format Preference, Community GGUF Discovery & 65% `MemoryBudget` Fit Math
- **EARS:** `WHEN ranking files for a resolved repository, THE VariantSelector SHALL prefer GGUF artifacts for text/vision categories and Safetensors artifacts over pickle (.pt/.bin/.ckpt) for image/video categories, SHALL query community GGUF conversions (bartowski, unsloth, lmstudio-community, Ollama library) WHEN an LLM repository contains only unquantized BF16/FP16 weights, and SHALL pre-select the highest quality quantization (Q8_0 > Q6_K > Q5_K_M > Q4_K_M > IQ4_XS) whose estimated runtime footprint (1.2 * file_size_bytes) is <= 65% of the MemoryBudget allocatable ceiling while exposing all candidates in an override selector.`
- **Acceptance Skeleton:**
  - `GIVEN` a 128 GB host (112 GB allocatable ceiling -> 72.8 GB 65% target envelope) and a pasted link to `Qwen/Qwen3-32B` (raw 64 GB BF16 repo)
  - `WHEN` `VariantSelector` ranks downloadable variants
  - `THEN` it discovers GGUF conversions, calculates `1.2 * size <= 72.8 GB`, pre-selects `Q8_0` (~34 GB file, ~40.8 GB runtime footprint) as recommended, excludes unsafe `.pt` files when `.safetensors` or `.gguf` exist, and lists all other quants in the dropdown

### `REQ-ING-004` — Free Hugging Face Hub Security Metadata Gate on Ingestion Preview
- **EARS:** `WHEN fetching Hugging Face repository files, THE VariantSelector SHALL request free Hub security metadata (?securityStatus=true) and SHALL flag any QuantizationCandidate reported infected or unsafe by ClamAV/PickleScan/ProtectAI with SecurityScanStatus = unsafe, excluding it from automatic pre-selection.`
- **Acceptance Skeleton:**
  - `GIVEN` an HF repository where one `.bin` file is flagged `unsafe` in `?securityStatus=true` and a `.safetensors` sibling is `clean`
  - `WHEN` `VariantSelector` builds the candidate preview
  - `THEN` the `.bin` candidate is marked `unsafe` and never pre-selected, while the `clean` `.safetensors` candidate is recommended

### `REQ-ING-005` — Pre-Flight Free Disk Space Enforcement
- **EARS:** `IF available filesystem free space on the target storage volume is less than (1.1 * candidate_size_bytes + 10737418240 bytes [10 GB]), THEN THE IngestionManager SHALL reject starting the IngestionJob and return a disk capacity error.`
- **Acceptance Skeleton:**
  - `GIVEN` 25 GB free disk space on the target volume and a 20 GB `QuantizationCandidate` (requiring `22 GB + 10 GB = 32 GB`)
  - `WHEN` the operator clicks Download
  - `THEN` `IngestionManager` rejects the download upfront with a structured insufficient-disk error

### `REQ-ING-006` — Resumable HTTP Range Downloads, Verification & Handoff
- **EARS:** `WHILE an IngestionJob is downloading, THE IngestionManager SHALL support pause and HTTP Range resume transitions; WHEN byte transfer completes, THE IngestionManager SHALL transition to verifying, validate expected byte length and SHA-256 digest (when provided), invoke MalwareScanner and DeprecationEngine, and transition to completed (or failed with temp-file quarantine on checksum mismatch).`
- **Acceptance Skeleton:**
  - `GIVEN` an active `IngestionJob` paused at 50% progress and subsequently resumed
  - `WHEN` the remaining bytes finish downloading and pass digest + `MalwareScanner` checks
  - `THEN` HTTP `Range: bytes=...` resumes from the partial offset without re-downloading prior bytes, registers the `ModelRecord` in `InventoryService`, runs `DeprecationEngine`, and marks `IngestionJob = completed`

### `REQ-ING-007` — `AlignmentProfile` Indicator on `QuantizationCandidate` Previews
- **EARS:** `WHEN VariantSelector constructs QuantizationCandidate entries for a resolved repository, THE VariantSelector SHALL populate alignmentProfile (aligned, ablated, or uncensored) on each QuantizationCandidate from the repository ID, candidate filename, and repository tags.`
- **Acceptance Skeleton:**
  - `GIVEN` Hugging Face repositories `mlabonne/Qwen3-32B-abliterated-GGUF` and `cognitivecomputations/dolphin-2.9-llama3-8b-gguf`
  - `WHEN` `SmartIngestionService` resolves each repository
  - `THEN` candidates from the first carry `alignmentProfile = ablated` and candidates from the second carry `alignmentProfile = uncensored`

### `REQ-ING-008` — User, Repository & Model Download Blacklist with Cascading Model Rules and Typed Removal Acknowledgment
- **EARS:** `WHEN the operator blacklists a URL or Hugging Face user, repository, or model name, THE BlacklistService SHALL persist the matching BlacklistEntry rule(s) in SQLite and, IF a model is blacklisted, SHALL also blacklist its resolved repository and Hugging Face user; WHILE any BlacklistEntry matches an IngestionJob or QuantizationCandidate, THE SmartIngestionService SHALL exclude blacklisted candidates from automatic pre-selection and reject download start or resume with BLACKLISTED_ENTITY_BLOCKED UNTIL the operator removes the blocking BlacklistEntry rule(s) by submitting the explicit acknowledgment phrase "i understand i'm downloading a model that I shouldn't".`
- **Acceptance Skeleton:**
  - `GIVEN` the operator blacklists model `https://huggingface.co/EvilOrg/BadModel-GGUF/blob/main/BadModel-Q8_0.gguf`
  - `WHEN` any download is attempted for `BadModel-Q8_0.gguf`, `EvilOrg/BadModel-GGUF`, or another repository under `EvilOrg`
  - `THEN` `BlacklistService` has blacklisted the model, its repo `EvilOrg/BadModel-GGUF`, and user `EvilOrg`, `SmartIngestionService` blocks downloading with `BLACKLISTED_ENTITY_BLOCKED`, and removing the blacklist entries fails with `BLACKLIST_ACK_REQUIRED` unless the exact acknowledgment phrase `"i understand i'm downloading a model that I shouldn't"` is provided

## Out of Scope
- Paid X/Twitter API keys or headless browser scraping of login-walled posts
- Automatic bypassing of Hugging Face gated license agreements without an operator-supplied `HF_TOKEN`
