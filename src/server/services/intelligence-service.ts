import {
  AlignmentProfileSchema,
  ContractDomainError,
  type AlignmentProfile,
  type CategorizationEngineContract,
  type CategorizationResult,
  type DeprecationEngineContract,
  type DeprecationReview,
  type LlmClassificationPortContract,
  type ModelCategory,
  type ModelRecord,
  type TelemetryEmitterContract,
} from "../../../contracts/index.js";
import type { LocalSqliteStore } from "../db/sqlite.js";
import {
  areWithinParameterTier,
  classifyModelHeuristic,
  compareSemanticVersions,
  detectAlignmentProfile,
} from "../utils/model-metadata.js";
import type { InventoryService } from "./inventory-service.js";

const PER_ACTION_CLOUD_CAP_USD = 0.02;
const LLM_FALLBACK_TIMEOUT_MS = 3000;

export class IntelligenceService
  implements CategorizationEngineContract, DeprecationEngineContract
{
  constructor(
    private readonly store: LocalSqliteStore,
    private readonly inventoryService: InventoryService,
    private readonly llmClassifier: LlmClassificationPortContract | undefined,
    private readonly telemetry: TelemetryEmitterContract,
    private readonly monthlyCloudBudgetUsd = 1.0,
  ) {}

  public async classifyModel(modelId: string): Promise<CategorizationResult> {
    const startMs = performance.now();
    const model = await this.inventoryService.getModelById(modelId);

    // REQ-INT-003: Preserve locked manual category across all rescans & classification calls
    if (model.categoryLocked) {
      const res: CategorizationResult = {
        category: model.category,
        confidence: model.categoryConfidence,
        source: "manual_override",
        estimatedCloudCostUsd: 0,
      };
      this.emitClassificationTelemetry(model.id, res, startMs);
      return res;
    }

    // REQ-INT-001: Deterministic < 50ms first-pass rules
    const heuristic = classifyModelHeuristic({
      name: model.name,
      family: model.family,
      format: model.format,
    });

    if (heuristic.confidence >= 0.8) {
      const updated: ModelRecord = {
        ...model,
        category: heuristic.category,
        categoryConfidence: heuristic.confidence,
        updatedAt: new Date().toISOString(),
      };
      this.store.upsertModel(updated);
      const res: CategorizationResult = {
        category: heuristic.category,
        confidence: heuristic.confidence,
        source: "heuristic",
        estimatedCloudCostUsd: 0,
      };
      this.emitClassificationTelemetry(model.id, res, startMs);
      return res;
    }

    // REQ-INT-002: Low-confidence (< 0.80) local/cloud LLM metadata-only fallback
    if (this.llmClassifier) {
      const currentMonthSpend = this.store.getMonthlyCloudSpendUsd();

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error("LLM classification exceeded 3000ms timeout")),
          LLM_FALLBACK_TIMEOUT_MS,
        );
        timeoutHandle.unref?.();
      });

      try {
        // Strictly pass public model metadata ONLY (zero notes, zero chat transcripts - CONST-PRIV-001)
        const llmRes = await Promise.race([
          this.llmClassifier.classifyModelMetadata({
            name: model.name,
            family: model.family,
            format: model.format,
            tags: [],
          }),
          timeoutPromise,
        ]);

        if (llmRes.source === "cloud_fallback") {
          if (
            llmRes.estimatedCloudCostUsd > PER_ACTION_CLOUD_CAP_USD + 1e-9 ||
            currentMonthSpend + llmRes.estimatedCloudCostUsd >
              this.monthlyCloudBudgetUsd + 1e-9
          ) {
            // Circuit breaker tripped: refuse cloud spend and fall back to deterministic default ($0.00)
            throw new Error("Monthly or per-action cloud budget circuit breaker tripped");
          }
          this.store.addMonthlyCloudSpendUsd(llmRes.estimatedCloudCostUsd);
        }

        const updated: ModelRecord = {
          ...model,
          category: llmRes.category,
          categoryConfidence: llmRes.confidence,
          updatedAt: new Date().toISOString(),
        };
        this.store.upsertModel(updated);

        const res: CategorizationResult = {
          category: llmRes.category,
          confidence: llmRes.confidence,
          source: llmRes.source,
          estimatedCloudCostUsd: llmRes.estimatedCloudCostUsd,
        };
        this.emitClassificationTelemetry(model.id, res, startMs);
        return res;
      } catch (err) {
        if (
          err instanceof ContractDomainError &&
          err.code === "CLOUD_BUDGET_EXCEEDED"
        ) {
          throw err;
        }
        // REQ-INT-002: Fallback to general_purpose if no LLM responds within 3000ms or errors
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    }

    const fallbackUpdated: ModelRecord = {
      ...model,
      category: "general_purpose",
      categoryConfidence: heuristic.confidence,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertModel(fallbackUpdated);

    const fallbackRes: CategorizationResult = {
      category: "general_purpose",
      confidence: heuristic.confidence,
      source: "default_fallback",
      estimatedCloudCostUsd: 0,
    };
    this.emitClassificationTelemetry(model.id, fallbackRes, startMs);
    return fallbackRes;
  }

  private emitClassificationTelemetry(
    modelId: string,
    res: CategorizationResult,
    startMs: number,
  ): void {
    this.telemetry.emit({
      event_name: "intelligence.classify.completed",
      capability: "intelligence_and_deprecation",
      severity: "INFO",
      duration_ms: Math.round(performance.now() - startMs),
      attributes: {
        model_id: modelId,
        assigned_category: res.category,
        confidence: res.confidence,
        source: res.source,
        estimated_cloud_cost_usd: res.estimatedCloudCostUsd,
      },
    });
  }

  public async setManualCategory(
    modelId: string,
    category: ModelCategory,
  ): Promise<ModelRecord> {
    const startMs = performance.now();
    const model = await this.inventoryService.getModelById(modelId);
    const updated: ModelRecord = {
      ...model,
      category,
      categoryConfidence: 1.0,
      categoryLocked: true,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertModel(updated);

    this.emitClassificationTelemetry(
      model.id,
      {
        category,
        confidence: 1.0,
        source: "manual_override",
        estimatedCloudCostUsd: 0,
      },
      startMs,
    );

    return this.inventoryService.getModelById(modelId);
  }

  public async setManualAlignment(
    modelId: string,
    alignmentProfile: AlignmentProfile | null,
  ): Promise<ModelRecord> {
    const model = await this.inventoryService.getModelById(modelId);

    if (alignmentProfile === null) {
      const autoDetected = detectAlignmentProfile({
        name: model.name,
        filePath: model.filePath,
        tags: model.note?.tags,
      });
      this.store.upsertModel({
        ...model,
        alignmentProfile: autoDetected,
        alignmentLocked: false,
        updatedAt: new Date().toISOString(),
      });
      return this.inventoryService.getModelById(modelId);
    }

    const parsed = AlignmentProfileSchema.safeParse(alignmentProfile);
    if (!parsed.success) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        requirementId: "REQ-INT-008",
        message: `Invalid AlignmentProfile "${String(alignmentProfile)}"`,
      });
    }

    this.store.upsertModel({
      ...model,
      alignmentProfile: parsed.data,
      alignmentLocked: true,
      updatedAt: new Date().toISOString(),
    });
    return this.inventoryService.getModelById(modelId);
  }

  public async evaluateDeprecations(
    triggerModelId?: string,
  ): Promise<readonly ModelRecord[]> {
    const startMs = performance.now();
    const allModels = this.store.listModels();
    const budget = this.inventoryService.computeMemoryBudget(allModels);
    const nowIso = new Date().toISOString();

    let deprecatedCount = 0;
    let crossFamilyCount = 0;

    // Eligible superseding candidates must be completely downloaded, non-unsafe, and fit within allocatable MemoryBudget
    const candidates = allModels.filter(
      (m) =>
        m.runtimeState !== "downloading" &&
        m.securityScanStatus !== "unsafe" &&
        m.estimatedRamBytes <= budget.allocatableCeilingBytes,
    );

    for (const target of allModels) {
      if (target.runtimeState === "downloading") continue;
      let winningReplacement: {
        model: ModelRecord;
        crossFamily: boolean;
        rationale: string;
      } | null = null;

      for (const challenger of candidates) {
        if (challenger.id === target.id) continue;
        if (challenger.category !== target.category) continue;
        if (
          !areWithinParameterTier(
            target.parameterCountBillions,
            challenger.parameterCountBillions,
          )
        ) {
          continue;
        }
        if (
          this.store.isDeprecationDismissed(
            target.fingerprint,
            challenger.fingerprint,
          )
        ) {
          continue;
        }

        // Prevent mutual ping-pong deprecation if challenger is already deprecated by target
        if (challenger.supersededByModelId === target.id) {
          continue;
        }

        const sameFamily = challenger.family === target.family;

        if (sameFamily) {
          // REQ-INT-004: Same family + category + param tier (+/-25%) AND newer version OR higher quant rank
          const verCmp = compareSemanticVersions(
            challenger.familyVersion,
            target.familyVersion,
          );
          if (verCmp > 0) {
            winningReplacement = {
              model: challenger,
              crossFamily: false,
              rationale: `Newer ${challenger.family} v${challenger.familyVersion} supersedes v${target.familyVersion} in the same parameter tier and fits within MemoryBudget.`,
            };
            break;
          }
          if (verCmp === 0 && challenger.qualityRank > target.qualityRank) {
            winningReplacement = {
              model: challenger,
              crossFamily: false,
              rationale: `Higher quantization quality (${challenger.quantization ?? challenger.format}, rank ${challenger.qualityRank}) supersedes ${target.quantization ?? target.format} (rank ${target.qualityRank}) within MemoryBudget.`,
            };
            break;
          }
        } else {
          // REQ-INT-005: Cross-family same category + param tier (+/-25%) when challenger has newer release timestamp or higher rank
          if (
            target.parameterCountBillions === null ||
            challenger.parameterCountBillions === null
          ) {
            continue;
          }

          const targetReleaseMs = target.releaseTimestamp
            ? Date.parse(target.releaseTimestamp)
            : Date.parse(target.discoveredAt);
          const challengerReleaseMs = challenger.releaseTimestamp
            ? Date.parse(challenger.releaseTimestamp)
            : Date.parse(challenger.discoveredAt);

          const isNewerRelease = challengerReleaseMs > targetReleaseMs;
          const isHigherQuality = challenger.qualityRank > target.qualityRank;
          const isExplicitTrigger =
            triggerModelId === challenger.id &&
            (isNewerRelease || isHigherQuality || challenger.discoveredAt >= target.discoveredAt);

          if (
            (isNewerRelease && challenger.qualityRank >= target.qualityRank) ||
            (isHigherQuality && challengerReleaseMs >= targetReleaseMs) ||
            isExplicitTrigger
          ) {
            // Only pick cross-family if no same-family replacement already matched
            if (!winningReplacement) {
              winningReplacement = {
                model: challenger,
                crossFamily: true,
                rationale: `Cross-family ${challenger.category} candidate "${challenger.name}" (${challenger.parameterCountBillions}B) is newer/higher-ranked than "${target.name}" (${target.parameterCountBillions}B) in the same size tier.`,
              };
            }
          }
        }
      }

      if (winningReplacement) {
        deprecatedCount += 1;
        if (winningReplacement.crossFamily) crossFamilyCount += 1;

        const review: DeprecationReview = {
          supersededModelId: target.id,
          supersededByModelId: winningReplacement.model.id,
          supersededByName: winningReplacement.model.name,
          crossFamilyReview: winningReplacement.crossFamily,
          rationale: winningReplacement.rationale,
          createdAt: target.deprecationReview?.createdAt ?? nowIso,
          dismissed: false,
        };

        this.store.upsertModel({
          ...target,
          deprecationState: "deprecated",
          supersededByModelId: winningReplacement.model.id,
          deprecationReview: review,
          updatedAt: nowIso,
        });
      }
    }

    this.telemetry.emit({
      event_name: "intelligence.deprecation.evaluated",
      capability: "intelligence_and_deprecation",
      severity: "INFO",
      duration_ms: Math.round(performance.now() - startMs),
      attributes: {
        trigger_model_id: triggerModelId ?? "inventory_scan",
        deprecated_count: deprecatedCount,
        cross_family_count: crossFamilyCount,
      },
    });

    const snapshot = await this.inventoryService.getInventorySnapshot();
    return snapshot.models.filter((m) => m.deprecationState === "deprecated");
  }

  public async dismissDeprecation(modelId: string): Promise<ModelRecord> {
    const model = await this.inventoryService.getModelById(modelId);
    if (model.supersededByModelId) {
      const superseding = this.store.getModelById(model.supersededByModelId);
      if (superseding) {
        this.store.recordDeprecationDismissal(
          model.fingerprint,
          superseding.fingerprint,
        );
      }
    }

    const updated: ModelRecord = {
      ...model,
      deprecationState: "active",
      supersededByModelId: null,
      deprecationReview: null,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertModel(updated);
    return this.inventoryService.getModelById(modelId);
  }

  public async confirmDeprecationCleanup(params: {
    readonly modelId: string;
    readonly confirmDeleteWeights: boolean;
    readonly confirmedModelId: string;
  }): Promise<void> {
    // REQ-INT-006: Delegate confirmed unload & weight deletion strictly to InventoryService
    await this.inventoryService.deleteModelWeights(params);
  }
}
