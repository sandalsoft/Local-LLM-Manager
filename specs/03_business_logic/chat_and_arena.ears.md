# Capability Specification: `chat_and_arena`

## Overview
Defines single-model streaming chat and 2-to-4 concurrent model side-by-side LLM `ArenaSession` execution, enforcing the strict simultaneous `MemoryBudget` ceiling, per-pane fault isolation, telemetry capture (`TTFT`, `tok/s`), preference voting, and transcript persistence/export.

## Requirements & Acceptance Skeletons

### `REQ-CHAT-001` — Single-Model & 2-to-4 Concurrent Model `ArenaSession` Bounds
- **EARS:** `THE ArenaOrchestrator SHALL allow creating or continuing an ArenaSession with 1 runnable text/vision ModelRecord (standard chat) or 2 to 4 distinct runnable text/vision ModelRecord entries (side-by-side LLM Arena), rejecting selections of 0 or more than 4 models.`
- **Acceptance Skeleton:**
  - `GIVEN` 5 downloaded chat models in the inventory
  - `WHEN` the operator attempts to start an `ArenaSession` with 5 models
  - `THEN` `ArenaOrchestrator` rejects the request with a validation error enforcing `1 <= model_count <= 4`

### `REQ-CHAT-002` — Strict Simultaneous `MemoryBudget` Fit Gate (No Sequential Fallback)
- **EARS:** `IF the combined estimated memory footprint of all selected ArenaSession models (plus any other currently running models not in the session) exceeds the MemoryBudget allocatable ceiling (112 GB default on a 128 GB host), THEN THE ArenaOrchestrator SHALL reject starting the ArenaTurn upfront and return actionable remediation options (unload idle models or select smaller quantizations) WITHOUT falling back to sequential model execution.`
- **Acceptance Skeleton:**
  - `GIVEN` 3 selected 45 GB `ModelRecord` entries totaling 135 GB (> 112 GB allocatable ceiling)
  - `WHEN` the operator submits a prompt in the `ArenaSession`
  - `THEN` `ArenaOrchestrator` rejects the turn before loading weights, does NOT run the models sequentially, and lists currently loaded models and smaller available quantizations

### `REQ-CHAT-003` — Concurrent Streaming & Per-Model `ArenaTurn` Telemetry
- **EARS:** `WHEN an ArenaTurn passes MemoryBudget and SecurityScanStatus validation, THE ArenaOrchestrator SHALL ensure all selected models are in RuntimeState = running, dispatch the prompt concurrently to all selected backends, stream token deltas to each pane, and record per-model time_to_first_token_ms, tokens_per_second, total_tokens, and completion status in SQLite.`
- **Acceptance Skeleton:**
  - `GIVEN` an `ArenaSession` with 3 runnable models whose combined footprint is 54 GB (<= 112 GB)
  - `WHEN` the operator sends a prompt
  - `THEN` all 3 models stream tokens concurrently in parallel and persist `time_to_first_token_ms` and `tokens_per_second` on completion

### `REQ-CHAT-004` — Per-Pane Fault & 60-Second TTFT Timeout Isolation
- **EARS:** `IF an individual model in a multi-model ArenaTurn fails or produces no first token within 60000ms, THEN THE ArenaOrchestrator SHALL mark only that model pane as errored with a per-pane retry action WHILE allowing all surviving concurrent model streams in the ArenaTurn to complete and persist.`
- **Acceptance Skeleton:**
  - `GIVEN` a 3-model `ArenaTurn` where Model B stalls past 60000ms without emitting a first token while Models A and C stream tokens
  - `WHEN` the 60000ms TTFT bound elapses on Model B
  - `THEN` Model B's pane transitions to `error` (`timeout`), and Models A and C finish streaming and save their responses in SQLite

### `REQ-CHAT-005` — Operator Preference Voting & Transcript Export
- **EARS:** `WHEN an ArenaTurn completes with at least 2 model responses, THE ArenaOrchestrator SHALL allow the operator to record or update a winner model ID, tie, or all-bad vote on that ArenaTurn, and SHALL support exporting any ArenaSession as structured JSON or Markdown.`
- **Acceptance Skeleton:**
  - `GIVEN` a completed 2-model `ArenaTurn`
  - `WHEN` the operator votes Model A as winner and clicks Export Markdown
  - `THEN` the vote is persisted on the `ArenaTurn` record in SQLite and a complete Markdown transcript containing prompts, responses, TTFT, tok/s, and vote metadata is returned

## Out of Scope
- Sequential load-unload round-robin Arena execution when selected models exceed simultaneous RAM
- Cloud-hosted third-party models participating as Arena panes
- Multi-user blind public leaderboard aggregation
