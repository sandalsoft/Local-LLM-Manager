# Capability Specification: `intelligence_and_deprecation`

## Overview
Defines deterministic classification of every `ModelRecord` into a canonical `ModelCategory` (with optional local/cloud LLM fallback and manual lock) and automatic `DeprecationState` + `DeprecationReview` flagging across both same-family upgrades and cross-family same-category/size-tier replacements.

## Requirements & Acceptance Skeletons

### `REQ-INT-001` — Deterministic First-Pass `ModelCategory` Classification
- **EARS:** `WHEN a newly discovered or updated ModelRecord lacks a locked category, THE CategorizationEngine SHALL evaluate deterministic architecture, modality, and filename rules WITHIN 50ms to assign one of [general_purpose, coding, reasoning, vision, image_generation, video_generation, audio, embedding] and a numeric confidence score in [0.0, 1.0].`
- **Acceptance Skeleton:**
  - `GIVEN` newly discovered models `Qwen2.5-Coder-32B-Instruct-Q6_K.gguf`, `flux1-dev.safetensors`, and `wan2.1-t2v-14b.safetensors`
  - `WHEN` `CategorizationEngine` runs deterministic classification
  - `THEN` they are classified within 50ms as `coding`, `image_generation`, and `video_generation` respectively with confidence >= 0.80

### `REQ-INT-002` — Low-Confidence Local/Cloud LLM Fallback Within Privacy & Cost Bounds
- **EARS:** `IF deterministic classification produces confidence below 0.80 AND category_locked is false, THEN THE CategorizationEngine SHALL query an active local LLM (or configured cloud LLM metadata-only fallback transmitting zero user notes or chat transcripts at <= $0.02 USD and <= 3000ms timeout), falling back to general_purpose IF no LLM responds within 3000ms.`
- **Acceptance Skeleton:**
  - `GIVEN` an ambiguously named `custom-exp-v2.gguf` yielding heuristic confidence `0.45` and an unreachable LLM endpoint
  - `WHEN` `CategorizationEngine` attempts fallback classification
  - `THEN` zero private notes or chats are transmitted, and after at most 3000ms `ModelCategory` defaults to `general_purpose`

### `REQ-INT-003` — Manual `ModelCategory` Override Lock
- **EARS:** `WHEN the operator manually assigns a ModelCategory to a ModelRecord, THE CategorizationEngine SHALL set category_locked to true and SHALL preserve that ModelCategory across all subsequent inventory rescans and model updates.`
- **Acceptance Skeleton:**
  - `GIVEN` a `ModelRecord` manually changed by the operator from `general_purpose` to `reasoning`
  - `WHEN` subsequent directory rescans and classification passes run
  - `THEN` `ModelCategory` remains `reasoning` and `category_locked` remains `true`

### `REQ-INT-004` — Automatic Same-Family Deprecation Flagging
- **EARS:** `WHEN a newly ingested or discovered active ModelRecord shares the same model family, ModelCategory, and parameter size tier (within +/- 25% parameter count) as an existing active ModelRecord AND possesses either a higher semantic family version OR a higher-ranked quantization fitting within MemoryBudget, THE DeprecationEngine SHALL set the older ModelRecord DeprecationState to deprecated, record superseded_by_model_id, and attach a DeprecationReview rationale.`
- **Acceptance Skeleton:**
  - `GIVEN` an existing `Qwen3-32B-Q4_K_M` (`active`) in the inventory
  - `WHEN` `Qwen3.5-32B-Q6_K` (same family tier, newer generation + higher quant within `MemoryBudget`) completes ingestion
  - `THEN` `Qwen3-32B-Q4_K_M` transitions to `DeprecationState = deprecated` referencing `Qwen3.5-32B-Q6_K` with a `DeprecationReview` banner, while its weight files remain untouched on disk

### `REQ-INT-005` — Cross-Family Same-Category & Parameter-Tier Deprecation Proposal
- **EARS:** `WHEN a newly ingested or discovered active ModelRecord belongs to a different model family than an existing active ModelRecord in the same ModelCategory and parameter size tier (within +/- 25% parameter count) AND holds a newer release timestamp or higher benchmark/quality rank, THE DeprecationEngine SHALL set DeprecationState to deprecated with cross_family_review = true and surface a DeprecationReview banner comparing both models.`
- **Acceptance Skeleton:**
  - `GIVEN` an existing `DeepSeek-Coder-33B-Instruct-Q5_K_M` (`coding`, 33B)
  - `WHEN` a newer `Qwen3-Coder-32B-Q6_K` (`coding`, 32B, within +/- 25% params) is ingested
  - `THEN` `DeepSeek-Coder-33B-Instruct-Q5_K_M` is flagged with a `DeprecationReview` banner (`cross_family_review = true`) proposing replacement by `Qwen3-Coder-32B-Q6_K`

### `REQ-INT-006` — Operator Deprecation Dismissal ("Keep Both") & Confirmed Cleanup Handoff
- **EARS:** `WHEN the operator selects "Keep Both (Dismiss)" on a DeprecationReview, THE DeprecationEngine SHALL restore DeprecationState to active and persist a pair-level dismissal lock; WHEN the operator selects "Confirm Unload & Delete Old Weights", THE DeprecationEngine SHALL delegate confirmed unloading and weight deletion to InventoryService.`
- **Acceptance Skeleton:**
  - `GIVEN` `DeepSeek-Coder-33B` flagged with a `DeprecationReview` against `Qwen3-Coder-32B`
  - `WHEN` the operator clicks `"Keep Both (Dismiss)"` and runs another inventory rescan
  - `THEN` `DeepSeek-Coder-33B` remains `DeprecationState = active` and is not re-flagged for `Qwen3-Coder-32B`

### `REQ-INT-007` — Automatic `AlignmentProfile` Detection (`aligned` | `ablated` | `uncensored`)
- **EARS:** `WHEN a ModelRecord is discovered, refreshed, or has its ModelNote tags updated while alignmentLocked is false, THE CategorizationEngine SHALL deterministically assign AlignmentProfile to ablated WHEN ablation markers (abliterated, abliteration, ablated, lorablated, orthogonalized, ortho, heretic, dealigned, de-aligned) appear in the model name, filePath, or ModelNote tags, to uncensored WHEN uncensored markers (uncensored, unfiltered, unrestricted, unaligned, dolphin, josiefied, liberated, derestricted) appear, and to aligned otherwise.`
- **Acceptance Skeleton:**
  - `GIVEN` discovered models `Qwen3-32B-abliterated-Q6_K.gguf`, `dolphin-2.9-llama3-8b-Q4_K_M.gguf`, and `Llama-3.1-8B-Instruct-Q4_K_M.gguf`
  - `WHEN` inventory discovery completes
  - `THEN` their `AlignmentProfile` values are `ablated`, `uncensored`, and `aligned` respectively, and adding tag `ablated` to `Llama-3.1-8B-Instruct-Q4_K_M.gguf`'s `ModelNote` updates its `AlignmentProfile` to `ablated`

### `REQ-INT-008` — Manual `AlignmentProfile` Override & Auto-Detect Reset
- **EARS:** `WHEN the operator manually sets an AlignmentProfile on a ModelRecord, THE CategorizationEngine SHALL set alignmentLocked to true and preserve that AlignmentProfile across rescans, note edits, and restarts; WHEN the operator resets AlignmentProfile to null (auto-detect), THE CategorizationEngine SHALL set alignmentLocked to false and recompute AlignmentProfile automatically.`
- **Acceptance Skeleton:**
  - `GIVEN` a custom-named `local-tune-v1.gguf` (`aligned` by default)
  - `WHEN` the operator sets manual `AlignmentProfile` to `uncensored` and runs an inventory rescan
  - `THEN` `alignmentProfile` remains `uncensored` and `alignmentLocked` remains `true`; `WHEN` reset to `null`, `alignmentLocked` becomes `false` and `alignmentProfile` reverts to `aligned`

## Out of Scope
- Unconfirmed automatic deletion or moving of deprecated weight files
- Executing multi-hour local benchmark suites automatically on every model discovery
