import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ContractDomainError,
  type CategorizationEngineContract,
  type DeprecationEngineContract,
  type EcosystemServiceContract,
  type ExternalLaunchTarget,
  type HostProbePortContract,
  type InventoryServiceContract,
  type InventorySnapshot,
  type LifecycleTransitionRequest,
  type LlamaCppPortContract,
  type MalwareScannerContract,
  type MemoryBudget,
  type ModelNote,
  type ModelRecord,
  type OllamaPortContract,
  type RuntimeBackend,
  type RuntimeState,
  type TelemetryEmitterContract,
} from "../../../contracts/index.js";
import type { LocalSqliteStore } from "../db/sqlite.js";
import {
  classifyModelHeuristic,
  estimateRamBytes,
  parseModelIdentity,
} from "../utils/model-metadata.js";

const DEFAULT_OS_RESERVE_BYTES = 16 * 1024 ** 3; // 16 GB OS safety reserve
const MODEL_EXTENSIONS = new Set([
  ".gguf",
  ".safetensors",
  ".pt",
  ".pth",
  ".bin",
  ".ckpt",
  ".pkl",
  ".pickle",
]);
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "data",
  "logs",
  ".asep",
  "__pycache__",
  ".venv",
  "venv",
]);

function stableModelId(prefix: string, canonicalKey: string): string {
  const digest = createHash("sha256")
    .update(`${prefix}:${canonicalKey}`)
    .digest("hex")
    .slice(0, 16);
  return `${prefix}-${digest}`;
}

async function walkModelFiles(
  rootDir: string,
  maxDepth = 5,
): Promise<Array<{ filePath: string; stat: fs.Stats }>> {
  const results: Array<{ filePath: string; stat: fs.Stats }> = [];
  if (!fs.existsSync(rootDir)) return results;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith(".") && entry.name !== ".ollama") continue;

      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (MODEL_EXTENSIONS.has(ext)) {
          try {
            const stat = await fs.promises.stat(fullPath);
            results.push({ filePath: path.resolve(fullPath), stat });
          } catch {
            // Skip vanished file
          }
        }
      }
    }
  };

  await walk(path.resolve(rootDir), 0);
  return results;
}

export class InventoryService implements InventoryServiceContract {
  private categorizationEngine: CategorizationEngineContract | null = null;
  private deprecationEngine: DeprecationEngineContract | null = null;
  private ecosystemService: EcosystemServiceContract | null = null;
  private readonly extraRegisteredPaths = new Set<string>();

  public trackDownloadedFilePath(filePath: string): void {
    this.extraRegisteredPaths.add(path.resolve(filePath));
  }

  private async collectExtraRegisteredFiles(): Promise<Array<{ filePath: string; stat: fs.Stats }>> {
    const out: Array<{ filePath: string; stat: fs.Stats }> = [];
    const scannedRoots = this.scanDirectories.map((d) => path.resolve(d));
    for (const p of this.extraRegisteredPaths) {
      if (scannedRoots.some((root) => p.startsWith(root + path.sep))) continue;
      try {
        const stat = await fs.promises.stat(p);
        if (stat.isFile()) out.push({ filePath: p, stat });
      } catch {
        this.extraRegisteredPaths.delete(p);
      }
    }
    return out;
  }

  constructor(
    private readonly store: LocalSqliteStore,
    private readonly malwareScanner: MalwareScannerContract,
    private readonly ollamaPort: OllamaPortContract,
    private readonly llamaCppPort: LlamaCppPortContract,
    private readonly hostProbe: HostProbePortContract,
    private readonly scanDirectories: readonly string[],
    private readonly telemetry: TelemetryEmitterContract,
    private readonly osSafetyReserveBytes = DEFAULT_OS_RESERVE_BYTES,
  ) {}

  public bindPeerServices(peers: {
    readonly categorization?: CategorizationEngineContract;
    readonly deprecation?: DeprecationEngineContract;
    readonly ecosystem?: EcosystemServiceContract;
  }): void {
    if (peers.categorization) this.categorizationEngine = peers.categorization;
    if (peers.deprecation) this.deprecationEngine = peers.deprecation;
    if (peers.ecosystem) this.ecosystemService = peers.ecosystem;
  }

  public computeMemoryBudget(models: readonly ModelRecord[]): MemoryBudget {
    const totalPhysicalBytes = this.hostProbe.getPhysicalMemoryBytes();
    const allocatableCeilingBytes = Math.max(
      0,
      totalPhysicalBytes - this.osSafetyReserveBytes,
    );
    const allocatedActiveBytes = models
      .filter(
        (m) =>
          m.runtimeState === "running" ||
          m.runtimeState === "paused" ||
          m.runtimeState === "loading",
      )
      .reduce((acc, m) => acc + m.estimatedRamBytes, 0);

    return {
      totalPhysicalBytes,
      osSafetyReserveBytes: this.osSafetyReserveBytes,
      allocatableCeilingBytes,
      allocatedActiveBytes,
      availableHeadroomBytes: allocatableCeilingBytes - allocatedActiveBytes,
    };
  }

  private computeContextualLaunchTargets(
    model: ModelRecord,
    links: ReadonlyArray<{ id: string; name: string; slug: string; url: string }>,
  ): readonly ExternalLaunchTarget[] {
    const targets: ExternalLaunchTarget[] = [];
    const comfy = links.find((l) => l.slug === "comfyui");
    const openWebUi = links.find((l) => l.slug === "openwebui");

    if (
      (model.category === "image_generation" ||
        model.category === "video_generation") &&
      comfy
    ) {
      targets.push({
        appId: comfy.id,
        label: `Open in ${comfy.name}`,
        url: comfy.url,
      });
    }

    if (model.backend === "ollama" && openWebUi) {
      const separator = openWebUi.url.includes("?") ? "&" : "?";
      targets.push({
        appId: openWebUi.id,
        label: `Open in ${openWebUi.name}`,
        url: `${openWebUi.url.replace(/\/$/, "")}/${separator}models=${encodeURIComponent(model.name)}`,
      });
    }

    return targets;
  }

  private enrichModelsForRead(rawModels: readonly ModelRecord[]): ModelRecord[] {
    const links = this.store.listExternalLinks();
    return rawModels.map((m) => {
      const persistedNote = this.store.getNoteByFingerprint(m.fingerprint, m.id);
      const externalLaunchTargets = this.computeContextualLaunchTargets(m, links);
      return {
        ...m,
        note: persistedNote ?? m.note,
        externalLaunchTargets,
      };
    });
  }

  public async getInventorySnapshot(): Promise<InventorySnapshot> {
    const startMs = performance.now();
    const models = this.enrichModelsForRead(this.store.listModels());
    const memoryBudget = this.computeMemoryBudget(models);

    this.telemetry.emit({
      event_name: "inventory.state.read",
      capability: "inventory_and_lifecycle",
      severity: "INFO",
      duration_ms: Math.round(performance.now() - startMs),
      attributes: {
        model_count: models.length,
        running_count: models.filter((m) => m.runtimeState === "running").length,
        paused_count: models.filter((m) => m.runtimeState === "paused").length,
        allocated_ram_bytes: memoryBudget.allocatedActiveBytes,
        allocatable_ceiling_bytes: memoryBudget.allocatableCeilingBytes,
      },
    });

    return { models, memoryBudget };
  }

  public async refreshInventory(): Promise<InventorySnapshot> {
    const startMs = performance.now();
    const nowIso = new Date().toISOString();

    const ollamaReachable = await this.ollamaPort.isReachable().catch(() => false);
    const [ollamaTags, ollamaRunning, llamaProcesses, dirFilesNested] =
      await Promise.all([
        ollamaReachable
          ? this.ollamaPort.listInstalledModels().catch(() => [])
          : Promise.resolve([]),
        ollamaReachable
          ? this.ollamaPort.listRunningModels().catch(() => [])
          : Promise.resolve([]),
        this.llamaCppPort.listProcesses(),
        Promise.all(this.scanDirectories.map((d) => walkModelFiles(d))),
      ]);

    const dirFiles = [...dirFilesNested.flat(), ...await this.collectExtraRegisteredFiles()];
    const runningOllamaMap = new Map(ollamaRunning.map((r) => [r.name, r]));
    const runningLlamaByPath = new Map(
      llamaProcesses.map((p) => [path.resolve(p.modelPath), p]),
    );

    const existingModels = this.store.listModels();
    const existingById = new Map(existingModels.map((m) => [m.id, m]));
    const seenIds = new Set<string>();
    const newlyDiscoveredIds: string[] = [];

    // 1. Reconcile Ollama Models
    for (const tag of ollamaTags) {
      const id = stableModelId("ollama", tag.name);
      seenIds.add(id);
      const fingerprint = `ollama:${tag.name}`;
      const prev = existingById.get(id) ?? this.store.getModelByFingerprint(fingerprint);

      const runningEntry = runningOllamaMap.get(tag.name);
      let runtimeState: RuntimeState = "downloaded";
      if (runningEntry) {
        runtimeState =
          prev?.runtimeState === "paused" ? "paused" : "running";
      }

      const identity = parseModelIdentity({
        name: tag.name,
        fileSizeBytes: tag.sizeBytes,
        isOllama: true,
        explicitFamily: tag.family,
        explicitParamSize: tag.parameterSize,
        explicitQuant: tag.quantizationLevel,
      });

      const heuristic = classifyModelHeuristic({
        name: tag.name,
        family: identity.family,
        format: identity.format,
      });

      const estimatedRam =
        runningEntry && runningEntry.sizeVramBytes > 0
          ? runningEntry.sizeVramBytes
          : estimateRamBytes(tag.sizeBytes);

      const note = this.store.getNoteByFingerprint(fingerprint, id);
      const links = this.store.listExternalLinks();

      const record: ModelRecord = {
        id,
        fingerprint,
        name: tag.name,
        family: identity.family,
        familyVersion: identity.familyVersion,
        parameterCountBillions: identity.parameterCountBillions,
        quantization: identity.quantization,
        format: "ollama_manifest",
        filePath: null,
        fileSizeBytes: tag.sizeBytes,
        estimatedRamBytes: estimatedRam,
        sha256: tag.digest || null,
        backend: "ollama",
        runtimeState,
        processPid: null,
        category: prev?.categoryLocked ? prev.category : (prev?.category ?? heuristic.category),
        categoryConfidence: prev?.categoryLocked
          ? prev.categoryConfidence
          : (prev?.categoryConfidence ?? heuristic.confidence),
        categoryLocked: prev?.categoryLocked ?? false,
        deprecationState: prev?.deprecationState ?? "active",
        supersededByModelId: prev?.supersededByModelId ?? null,
        deprecationReview: prev?.deprecationReview ?? null,
        securityScanStatus: "clean",
        securityScanTag: "hf-verified",
        securityScanFindings: [],
        trustedSha256Override: prev?.trustedSha256Override ?? null,
        note,
        externalLaunchTargets: [],
        releaseTimestamp: tag.modifiedAt
          ? new Date(tag.modifiedAt).toISOString()
          : (prev?.releaseTimestamp ?? null),
        qualityRank: identity.qualityRank,
        discoveredAt: prev?.discoveredAt ?? nowIso,
        updatedAt: nowIso,
      };

      const withTargets: ModelRecord = {
        ...record,
        externalLaunchTargets: this.computeContextualLaunchTargets(record, links),
      };

      this.store.upsertModel(withTargets, null);
      if (!prev) {
        newlyDiscoveredIds.push(id);
      }
    }

    // 2. Reconcile Filesystem Models (.gguf, .safetensors, .pt, .bin, etc.)
    for (const { filePath, stat } of dirFiles) {
      const id = stableModelId("file", filePath);
      seenIds.add(id);

      const mtimeKey = `${filePath}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
      let scanVerdict = this.store.getCachedScan(mtimeKey);
      if (!scanVerdict) {
        scanVerdict = await this.malwareScanner.scanFile(filePath, 5000);
        this.store.setCachedScan(mtimeKey, scanVerdict);
      }

      const fileName = path.basename(filePath);
      const fingerprint = `file:${filePath}`;

      const prev =
        existingById.get(id) ?? this.store.getModelByFingerprint(fingerprint);

      const identity = parseModelIdentity({
        name: fileName,
        filePath,
        fileSizeBytes: stat.size,
        isOllama: false,
      });

      const backend: RuntimeBackend =
        identity.format === "gguf" ? "llama_cpp" : "local_directory";

      const procInfo = runningLlamaByPath.get(filePath);
      let runtimeState: RuntimeState = "downloaded";
      let processPid: number | null = null;
      if (procInfo) {
        runtimeState = procInfo.paused ? "paused" : "running";
        processPid = procInfo.pid;
      }

      const heuristic = classifyModelHeuristic({
        name: fileName,
        family: identity.family,
        format: identity.format,
      });

      const note = this.store.getNoteByFingerprint(fingerprint, id);
      const links = this.store.listExternalLinks();

      // Invalidate trust override if SHA-256 changed
      const validTrustOverride =
        prev?.trustedSha256Override &&
        scanVerdict.sha256 &&
        prev.trustedSha256Override === scanVerdict.sha256
          ? prev.trustedSha256Override
          : null;

      const record: ModelRecord = {
        id,
        fingerprint,
        name: fileName,
        family: identity.family,
        familyVersion: identity.familyVersion,
        parameterCountBillions: identity.parameterCountBillions,
        quantization: identity.quantization,
        format: identity.format,
        filePath,
        fileSizeBytes: stat.size,
        estimatedRamBytes: estimateRamBytes(stat.size),
        sha256: scanVerdict.sha256,
        backend,
        runtimeState,
        processPid,
        category: prev?.categoryLocked ? prev.category : (prev?.category ?? heuristic.category),
        categoryConfidence: prev?.categoryLocked
          ? prev.categoryConfidence
          : (prev?.categoryConfidence ?? heuristic.confidence),
        categoryLocked: prev?.categoryLocked ?? false,
        deprecationState: prev?.deprecationState ?? "active",
        supersededByModelId: prev?.supersededByModelId ?? null,
        deprecationReview: prev?.deprecationReview ?? null,
        securityScanStatus: scanVerdict.status,
        securityScanTag: scanVerdict.tag,
        securityScanFindings: scanVerdict.findings,
        trustedSha256Override: validTrustOverride,
        note,
        externalLaunchTargets: [],
        releaseTimestamp: new Date(stat.mtimeMs).toISOString(),
        qualityRank: identity.qualityRank,
        discoveredAt: prev?.discoveredAt ?? nowIso,
        updatedAt: nowIso,
      };

      const withTargets: ModelRecord = {
        ...record,
        externalLaunchTargets: this.computeContextualLaunchTargets(record, links),
      };

      this.store.upsertModel(withTargets, String(Math.trunc(stat.mtimeMs)));
      if (!prev) {
        newlyDiscoveredIds.push(id);
      }
    }

    // Remove vanished records while keeping ModelNote table intact by fingerprint (REQ-INV-008)
    for (const prev of existingModels) {
      if (!seenIds.has(prev.id)) {
        if (prev.backend === "ollama" && !ollamaReachable) {
          continue; // Keep cached Ollama catalog if daemon is temporarily offline
        }
        this.store.deleteModelRecord(prev.id);
      }
    }

    // Classify newly discovered models (including low-confidence LLM fallback) & evaluate deprecations
    if (this.categorizationEngine) {
      for (const newId of newlyDiscoveredIds) {
        try {
          await this.categorizationEngine.classifyModel(newId);
        } catch {
          // Preserve deterministic heuristic classification if LLM budget/fallback throws
        }
      }
    }

    if (this.deprecationEngine && newlyDiscoveredIds.length > 0) {
      await this.deprecationEngine.evaluateDeprecations(
        newlyDiscoveredIds[newlyDiscoveredIds.length - 1],
      );
    }

    const models = this.enrichModelsForRead(this.store.listModels());
    const memoryBudget = this.computeMemoryBudget(models);

    this.telemetry.emit({
      event_name: "inventory.refresh.completed",
      capability: "inventory_and_lifecycle",
      severity: "INFO",
      duration_ms: Math.round(performance.now() - startMs),
      attributes: {
        discovered_count: models.length,
        ollama_reachable: ollamaReachable,
        scanned_directories_count: this.scanDirectories.length,
      },
    });

    return { models, memoryBudget };
  }

  public async getModelById(modelId: string): Promise<ModelRecord> {
    const found = this.store.getModelById(modelId);
    if (!found) {
      throw new ContractDomainError({
        code: "MODEL_NOT_FOUND",
        message: `ModelRecord "${modelId}" not found`,
      });
    }
    return this.enrichModelsForRead([found])[0]!;
  }

  public async transitionLifecycle(
    request: LifecycleTransitionRequest,
  ): Promise<ModelRecord> {
    const startMs = performance.now();
    const model = await this.getModelById(request.modelId);
    const fromState = model.runtimeState;

    // REQ-INV-004: Block unsafe model execution without matching SHA-256 trust override
    if (request.action === "load" || request.action === "resume") {
      const hasValidTrust =
        Boolean(model.trustedSha256Override) &&
        (model.sha256 === null ||
          model.trustedSha256Override === model.sha256);

      if (model.securityScanStatus === "unsafe" && !hasValidTrust) {
        throw new ContractDomainError({
          code: "UNSAFE_MODEL_BLOCKED",
          requirementId: "REQ-INV-004",
          message: `Execution blocked: "${model.name}" is marked unsafe (${model.securityScanTag}) without a confirmed SHA-256 trust override.`,
          metadata: {
            modelId: model.id,
            sha256: model.sha256,
            findings: model.securityScanFindings,
          },
        });
      }
    }

    // REQ-INV-007: Enforce Apple Silicon MemoryBudget ceiling on single-model load
    const allModels = this.store.listModels();
    const budget = this.computeMemoryBudget(allModels);
    const alreadyAllocated =
      model.runtimeState === "running" ||
      model.runtimeState === "paused" ||
      model.runtimeState === "loading";

    if (
      request.action === "load" &&
      !alreadyAllocated &&
      budget.allocatedActiveBytes + model.estimatedRamBytes >
        budget.allocatableCeilingBytes &&
      !request.forceMemoryOverride
    ) {
      throw new ContractDomainError({
        code: "MEMORY_BUDGET_EXCEEDED",
        requirementId: "REQ-INV-007",
        message: `Loading "${model.name}" requires ${model.estimatedRamBytes} bytes, exceeding remaining MemoryBudget headroom (${budget.availableHeadroomBytes} bytes below ${budget.allocatableCeilingBytes} ceiling).`,
        metadata: {
          modelId: model.id,
          requiredBytes: model.estimatedRamBytes,
          availableHeadroomBytes: budget.availableHeadroomBytes,
          allocatableCeilingBytes: budget.allocatableCeilingBytes,
          allocatedActiveBytes: budget.allocatedActiveBytes,
        },
      });
    }

    let nextState: RuntimeState = model.runtimeState;
    let nextPid: number | null = model.processPid;

    if (model.backend === "ollama") {
      if (request.action === "load" || request.action === "resume") {
        await this.ollamaPort.setKeepAlive(model.name, "-1");
        nextState = "running";
      } else if (request.action === "pause") {
        await this.ollamaPort.setKeepAlive(model.name, "5m");
        nextState = "paused";
      } else if (request.action === "unload") {
        await this.ollamaPort.setKeepAlive(model.name, "0");
        nextState = "downloaded";
      }
    } else if (model.backend === "llama_cpp") {
      if (request.action === "load") {
        if (model.runtimeState === "paused" && model.processPid) {
          await this.llamaCppPort.sendSignal(model.processPid, "SIGCONT");
          nextState = "running";
        } else if (model.runtimeState !== "running") {
          if (!model.filePath) {
            throw new ContractDomainError({
              code: "BACKEND_UNAVAILABLE",
              message: `Model "${model.name}" has no local GGUF filePath`,
            });
          }
          const procInfo = await this.llamaCppPort.startServer(model.filePath);
          nextState = "running";
          nextPid = procInfo.pid;
        }
      } else if (request.action === "pause") {
        if (!model.processPid) {
          throw new ContractDomainError({
            code: "VALIDATION_ERROR",
            requirementId: "REQ-INV-006",
            message: `Cannot pause "${model.name}": process is not running`,
          });
        }
        await this.llamaCppPort.sendSignal(model.processPid, "SIGSTOP");
        nextState = "paused";
      } else if (request.action === "resume") {
        if (!model.processPid) {
          throw new ContractDomainError({
            code: "VALIDATION_ERROR",
            requirementId: "REQ-INV-006",
            message: `Cannot resume "${model.name}": no paused process PID`,
          });
        }
        await this.llamaCppPort.sendSignal(model.processPid, "SIGCONT");
        nextState = "running";
      } else if (request.action === "unload") {
        if (model.processPid) {
          await this.llamaCppPort.sendSignal(model.processPid, "SIGTERM");
        }
        nextState = "downloaded";
        nextPid = null;
      }
    } else {
      if (request.action === "load" || request.action === "resume") {
        nextState = "running";
      } else if (request.action === "pause") {
        nextState = "paused";
      } else if (request.action === "unload") {
        nextState = "downloaded";
      }
    }

    const updated: ModelRecord = {
      ...model,
      runtimeState: nextState,
      processPid: nextPid,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertModel(updated);

    this.telemetry.emit({
      event_name: "lifecycle.transition.completed",
      capability: "inventory_and_lifecycle",
      severity: "INFO",
      duration_ms: Math.round(performance.now() - startMs),
      attributes: {
        model_id: model.id,
        backend: model.backend,
        action: request.action,
        from_state: fromState,
        to_state: nextState,
        memory_override_used: Boolean(request.forceMemoryOverride),
      },
    });

    return this.getModelById(model.id);
  }

  public async grantUnsafeTrustOverride(params: {
    readonly modelId: string;
    readonly confirmedSha256: string;
  }): Promise<ModelRecord> {
    const model = await this.getModelById(params.modelId);
    const trimmed = params.confirmedSha256.trim().toLowerCase();
    if (!trimmed) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        requirementId: "REQ-INV-004",
        message: "confirmedSha256 is required to grant trust override",
      });
    }
    if (model.sha256 && model.sha256.toLowerCase() !== trimmed) {
      throw new ContractDomainError({
        code: "UNSAFE_MODEL_BLOCKED",
        requirementId: "REQ-INV-004",
        message: `SHA-256 mismatch: expected "${model.sha256}", received "${params.confirmedSha256}"`,
      });
    }

    const updated: ModelRecord = {
      ...model,
      trustedSha256Override: model.sha256 ?? trimmed,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertModel(updated);
    return this.getModelById(model.id);
  }

  public async saveModelNote(params: {
    readonly modelId: string;
    readonly markdown: string;
    readonly tags: readonly string[];
  }): Promise<ModelNote> {
    const model = await this.getModelById(params.modelId);
    const note: ModelNote = {
      modelId: model.id,
      markdown: params.markdown,
      tags: [...params.tags],
      updatedAt: new Date().toISOString(),
    };
    this.store.saveNote(model.fingerprint, note);
    this.store.upsertModel({
      ...model,
      note,
      updatedAt: note.updatedAt,
    });
    return note;
  }

  public async deleteModelWeights(params: {
    readonly modelId: string;
    readonly confirmDeleteWeights: boolean;
    readonly confirmedModelId: string;
  }): Promise<void> {
    const startMs = performance.now();
    if (!params.confirmDeleteWeights || params.confirmedModelId !== params.modelId) {
      throw new ContractDomainError({
        code: "UNCONFIRMED_WEIGHT_DELETION",
        requirementId: "REQ-INV-008",
        message:
          "Physical model weight deletion requires confirmDeleteWeights=true and exact confirmedModelId match.",
      });
    }

    const model = await this.getModelById(params.modelId);

    // Unload first if active
    if (model.runtimeState === "running" || model.runtimeState === "paused") {
      try {
        await this.transitionLifecycle({ modelId: model.id, action: "unload" });
      } catch {
        // Proceed with cleanup even if process already exited
      }
    }

    if (model.backend === "ollama") {
      await this.ollamaPort.deleteModel(model.name);
    } else if (model.filePath && fs.existsSync(model.filePath)) {
      await fs.promises.unlink(model.filePath);
    }

    this.store.deleteModelRecord(model.id);

    this.telemetry.emit({
      event_name: "lifecycle.transition.completed",
      capability: "inventory_and_lifecycle",
      severity: "INFO",
      duration_ms: Math.round(performance.now() - startMs),
      attributes: {
        model_id: model.id,
        backend: model.backend,
        action: "delete_weights",
        from_state: model.runtimeState,
        to_state: "deleted",
        memory_override_used: false,
      },
    });
  }
}
