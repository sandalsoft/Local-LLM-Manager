import { z } from "zod";
import {
  ExternalAppStatusSchema,
  IngestionJobStatusSchema,
  RuntimeBackendSchema,
  SecurityScanStatusSchema,
  SecurityScanTagSchema,
} from "./glossary.js";

export const TelemetryCapabilitySchema = z.enum([
  "inventory_and_lifecycle",
  "intelligence_and_deprecation",
  "smart_link_ingestion",
  "chat_and_arena",
  "ecosystem_hub",
]);
export type TelemetryCapability = z.infer<typeof TelemetryCapabilitySchema>;

export const TelemetrySeveritySchema = z.enum(["INFO", "WARN", "ERROR"]);
export type TelemetrySeverity = z.infer<typeof TelemetrySeveritySchema>;

export const TelemetryEventNameSchema = z.enum([
  "inventory.state.read",
  "inventory.refresh.completed",
  "security.malware_scan.completed",
  "lifecycle.transition.completed",
  "intelligence.classify.completed",
  "intelligence.deprecation.evaluated",
  "ingestion.link.resolved",
  "ingestion.job.state_changed",
  "arena.turn.completed",
  "ecosystem.probe.completed",
]);
export type TelemetryEventName = z.infer<typeof TelemetryEventNameSchema>;

export const InventoryStateReadAttrsSchema = z
  .object({
    model_count: z.number().int().nonnegative(),
    running_count: z.number().int().nonnegative(),
    paused_count: z.number().int().nonnegative(),
    allocated_ram_bytes: z.number().int().nonnegative(),
    allocatable_ceiling_bytes: z.number().int().nonnegative(),
  })
  .readonly();

export const InventoryRefreshCompletedAttrsSchema = z
  .object({
    discovered_count: z.number().int().nonnegative(),
    ollama_reachable: z.boolean(),
    scanned_directories_count: z.number().int().nonnegative(),
  })
  .readonly();

export const SecurityMalwareScanCompletedAttrsSchema = z
  .object({
    model_id: z.string(),
    scan_status: SecurityScanStatusSchema,
    scan_tag: SecurityScanTagSchema,
    flagged_globals_count: z.number().int().nonnegative(),
  })
  .readonly();

export const LifecycleTransitionCompletedAttrsSchema = z
  .object({
    model_id: z.string(),
    backend: RuntimeBackendSchema,
    action: z.enum(["load", "pause", "resume", "unload", "delete_weights"]),
    from_state: z.string(),
    to_state: z.string(),
    memory_override_used: z.boolean(),
  })
  .readonly();

export const IntelligenceClassifyCompletedAttrsSchema = z
  .object({
    model_id: z.string(),
    assigned_category: z.string(),
    confidence: z.number().min(0).max(1),
    source: z.enum([
      "heuristic",
      "local_llm",
      "cloud_fallback",
      "default_fallback",
      "manual_override",
    ]),
    estimated_cloud_cost_usd: z.number().nonnegative(),
  })
  .readonly();

export const IntelligenceDeprecationEvaluatedAttrsSchema = z
  .object({
    trigger_model_id: z.string(),
    deprecated_count: z.number().int().nonnegative(),
    cross_family_count: z.number().int().nonnegative(),
  })
  .readonly();

export const IngestionLinkResolvedAttrsSchema = z
  .object({
    source_kind: z.enum(["hf_url", "x_url", "raw_text"]),
    resolved_repo: z.string(),
    candidate_count: z.number().int().nonnegative(),
    recommended_variant: z.string(),
    community_gguf_used: z.boolean(),
    estimated_cloud_cost_usd: z.number().nonnegative(),
  })
  .readonly();

export const IngestionJobStateChangedAttrsSchema = z
  .object({
    job_id: z.string(),
    status: IngestionJobStatusSchema,
    bytes_downloaded: z.number().int().nonnegative(),
    total_bytes: z.number().int().nonnegative(),
  })
  .readonly();

export const ArenaTurnCompletedAttrsSchema = z
  .object({
    session_id: z.string(),
    turn_id: z.string(),
    model_count: z.number().int().min(1).max(4),
    combined_ram_bytes: z.number().int().nonnegative(),
    pane_metrics: z
      .array(
        z
          .object({
            model_id: z.string(),
            ttft_ms: z.number().nonnegative().nullable(),
            tokens_per_sec: z.number().nonnegative(),
            status: z.string(),
          })
          .readonly(),
      )
      .readonly(),
  })
  .readonly();

export const EcosystemProbeCompletedAttrsSchema = z
  .object({
    app_id: z.string(),
    status: ExternalAppStatusSchema,
    http_status: z.number().int().nullable(),
  })
  .readonly();

export const TelemetryEnvelopeSchema = z
  .object({
    timestamp: z.string().datetime(),
    trace_id: z.string().length(32),
    span_id: z.string().length(16),
    event_name: TelemetryEventNameSchema,
    capability: TelemetryCapabilitySchema,
    severity: TelemetrySeveritySchema,
    duration_ms: z.number().nonnegative(),
    attributes: z.record(z.unknown()),
  })
  .readonly();
export type TelemetryEnvelope = z.infer<typeof TelemetryEnvelopeSchema>;

export interface TelemetryEmitterContract {
  emit(event: Omit<TelemetryEnvelope, "timestamp" | "trace_id" | "span_id">): void;
  getRecentEvents(limit?: number): readonly TelemetryEnvelope[];
}
