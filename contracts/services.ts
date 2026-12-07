import type {
  AlignmentProfile,
  ArenaSession,
  ArenaTurn,
  ArenaVoteChoice,
  BlacklistEntry,
  BlacklistTargetKind,
  ExternalAppLink,
  IngestionJob,
  MemoryBudget,
  ModelCategory,
  ModelNote,
  ModelRecord,
  QuantizationCandidate,
  RuntimeBackend,
  SecurityScanStatus,
  SecurityScanTag,
} from "./glossary.js";
import type { TelemetryEmitterContract } from "./telemetry.js";

/* ============================================================================
 * External Boundary Ports (Injectable for Deterministic Clean-Room Testing)
 * ============================================================================ */

export interface OllamaTagEntry {
  readonly name: string;
  readonly digest: string;
  readonly sizeBytes: number;
  readonly modifiedAt: string;
  readonly family?: string;
  readonly parameterSize?: string;
  readonly quantizationLevel?: string;
}

export interface OllamaRunningEntry {
  readonly name: string;
  readonly sizeVramBytes: number;
  readonly expiresAt: string | null;
}

export interface ChatGenerationChunk {
  readonly tokenDelta: string;
  readonly done: boolean;
}

export interface OllamaPortContract {
  isReachable(): Promise<boolean>;
  listInstalledModels(): Promise<readonly OllamaTagEntry[]>;
  listRunningModels(): Promise<readonly OllamaRunningEntry[]>;
  setKeepAlive(modelName: string, keepAlive: "-1" | "5m" | "0"): Promise<void>;
  deleteModel(modelName: string): Promise<void>;
  pullModelStream(
    modelName: string,
    onProgress: (downloadedBytes: number, totalBytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  streamChat(params: {
    readonly modelName: string;
    readonly prompt: string;
    readonly imageAttachmentBase64?: string | null;
    readonly signal?: AbortSignal;
  }): AsyncIterable<ChatGenerationChunk>;
}

export interface ManagedLlamaProcessInfo {
  readonly pid: number;
  readonly modelPath: string;
  readonly port: number;
  readonly paused: boolean;
}

export interface LlamaCppPortContract {
  listProcesses(): Promise<readonly ManagedLlamaProcessInfo[]>;
  startServer(modelPath: string): Promise<ManagedLlamaProcessInfo>;
  sendSignal(pid: number, signal: "SIGSTOP" | "SIGCONT" | "SIGTERM"): Promise<void>;
  streamChat(params: {
    readonly pid: number;
    readonly modelPath: string;
    readonly prompt: string;
    readonly imageAttachmentBase64?: string | null;
    readonly signal?: AbortSignal;
  }): AsyncIterable<ChatGenerationChunk>;
}

export interface HuggingFaceFileEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string | null;
  readonly securityStatus: "clean" | "unsafe" | "warning" | "unverified";
  readonly securityFindings: readonly string[];
}

export interface HuggingFaceRepoMetadata {
  readonly repoId: string;
  readonly pipelineTag: string | null;
  readonly tags: readonly string[];
  readonly createdAt: string | null;
  readonly lastModified: string | null;
  readonly files: readonly HuggingFaceFileEntry[];
}

export interface HuggingFacePortContract {
  getRepoMetadata(repoId: string): Promise<HuggingFaceRepoMetadata>;
  searchRepos(query: string, limit?: number): Promise<readonly string[]>;
  findCommunityGgufRepos(baseRepoId: string): Promise<readonly HuggingFaceRepoMetadata[]>;
  downloadFileRange(params: {
    readonly url: string;
    readonly destinationPath: string;
    readonly resumeFromBytes: number;
    readonly onProgress: (downloadedBytes: number, totalBytes: number) => void;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly bytesWritten: number; readonly sha256: string }>;
}

export interface XSyndicationPortContract {
  fetchPostTextAndUrls(postUrl: string): Promise<{
    readonly text: string;
    readonly expandedUrls: readonly string[];
  }>;
}

export interface LlmClassificationPortContract {
  classifyModelMetadata(metadataSummary: {
    readonly name: string;
    readonly family: string;
    readonly format: string;
    readonly tags: readonly string[];
  }): Promise<{
    readonly category: ModelCategory;
    readonly confidence: number;
    readonly source: "local_llm" | "cloud_fallback";
    readonly estimatedCloudCostUsd: number;
  }>;
}

export interface HostProbePortContract {
  getPhysicalMemoryBytes(): number;
  getFreeDiskBytes(targetDir: string): Promise<number>;
  probeHttpHealth(url: string, timeoutMs: number): Promise<{
    readonly online: boolean;
    readonly httpStatus: number | null;
  }>;
  spawnDetachedCommand(command: string): Promise<{
    readonly pid: number;
    getExitCode(): number | null;
    getRecentStderr(maxLines: number): string;
    terminate(): void;
  }>;
}

/* ============================================================================
 * Capability 1: inventory_and_lifecycle Contracts
 * ============================================================================ */

export interface MalwareScanVerdict {
  readonly status: SecurityScanStatus;
  readonly tag: SecurityScanTag;
  readonly findings: readonly string[];
  readonly flaggedGlobalsCount: number;
  readonly sha256: string | null;
}

export interface MalwareScannerContract {
  scanFile(filePath: string, timeoutMs?: number): Promise<MalwareScanVerdict>;
}

export interface InventorySnapshot {
  readonly models: readonly ModelRecord[];
  readonly memoryBudget: MemoryBudget;
}

export interface LifecycleTransitionRequest {
  readonly modelId: string;
  readonly action: "load" | "pause" | "resume" | "unload";
  readonly forceMemoryOverride?: boolean;
}

export interface InventoryServiceContract {
  getInventorySnapshot(): Promise<InventorySnapshot>;
  refreshInventory(): Promise<InventorySnapshot>;
  getModelById(modelId: string): Promise<ModelRecord>;
  transitionLifecycle(request: LifecycleTransitionRequest): Promise<ModelRecord>;
  grantUnsafeTrustOverride(params: {
    readonly modelId: string;
    readonly confirmedSha256: string;
  }): Promise<ModelRecord>;
  saveModelNote(params: {
    readonly modelId: string;
    readonly markdown: string;
    readonly tags: readonly string[];
  }): Promise<ModelNote>;
  deleteModelWeights(params: {
    readonly modelId: string;
    readonly confirmDeleteWeights: boolean;
    readonly confirmedModelId: string;
  }): Promise<void>;
}

/* ============================================================================
 * Capability 2: intelligence_and_deprecation Contracts
 * ============================================================================ */

export interface CategorizationResult {
  readonly category: ModelCategory;
  readonly confidence: number;
  readonly source:
    | "heuristic"
    | "local_llm"
    | "cloud_fallback"
    | "default_fallback"
    | "manual_override";
  readonly estimatedCloudCostUsd: number;
}

export interface CategorizationEngineContract {
  classifyModel(modelId: string): Promise<CategorizationResult>;
  setManualCategory(modelId: string, category: ModelCategory): Promise<ModelRecord>;
  setManualAlignment(
    modelId: string,
    alignmentProfile: AlignmentProfile | null,
  ): Promise<ModelRecord>;
}

export interface DeprecationEngineContract {
  evaluateDeprecations(triggerModelId?: string): Promise<readonly ModelRecord[]>;
  dismissDeprecation(modelId: string): Promise<ModelRecord>;
  confirmDeprecationCleanup(params: {
    readonly modelId: string;
    readonly confirmDeleteWeights: boolean;
    readonly confirmedModelId: string;
  }): Promise<void>;
}

/* ============================================================================
 * Capability 3: smart_link_ingestion Contracts
 * ============================================================================ */

export interface LinkResolutionPreview {
  readonly job: IngestionJob;
  readonly resolvedRepoId: string | null;
  readonly candidateRepos: readonly string[];
  readonly candidates: readonly QuantizationCandidate[];
  readonly recommendedCandidate: QuantizationCandidate | null;
  readonly blacklistMatches: readonly BlacklistEntry[];
}

export interface BlacklistAdditionResult {
  readonly primaryEntry: BlacklistEntry;
  readonly entries: readonly BlacklistEntry[];
}

export interface BlacklistTargetQuery {
  readonly resolvedRepoId?: string | null;
  readonly candidateRepoId?: string | null;
  readonly fileName?: string | null;
  readonly downloadUrl?: string | null;
  readonly sourceInput?: string | null;
}

export interface BlacklistServiceContract {
  listEntries(): Promise<readonly BlacklistEntry[]>;
  addEntry(params: {
    readonly input: string;
    readonly kind?: "auto" | BlacklistTargetKind;
    readonly repoId?: string | null;
  }): Promise<BlacklistAdditionResult>;
  removeEntries(params: {
    readonly ids: readonly string[];
    readonly acknowledgment: string;
  }): Promise<{ readonly removedIds: readonly string[] }>;
  checkTarget(query: BlacklistTargetQuery): Promise<readonly BlacklistEntry[]>;
}

export interface SmartIngestionServiceContract {
  resolveInput(input: string): Promise<LinkResolutionPreview>;
  confirmRepositorySelection(jobId: string, repoId: string): Promise<LinkResolutionPreview>;
  startDownload(params: {
    readonly jobId: string;
    readonly candidateId?: string;
    readonly targetDirectory?: string;
  }): Promise<IngestionJob>;
  controlJob(jobId: string, action: "pause" | "resume" | "cancel"): Promise<IngestionJob>;
  getJob(jobId: string): Promise<IngestionJob>;
  listJobs(): Promise<readonly IngestionJob[]>;
}

/* ============================================================================
 * Capability 4: chat_and_arena Contracts
 * ============================================================================ */

export interface ArenaStreamDeltaEvent {
  readonly sessionId: string;
  readonly turnId: string;
  readonly modelId: string;
  readonly kind: "delta" | "completed" | "error" | "timeout";
  readonly tokenDelta?: string;
  readonly paneResult?: ArenaTurn["panes"][number];
}

export interface ArenaOrchestratorContract {
  createSession(params: {
    readonly title?: string;
    readonly modelIds: readonly string[];
  }): Promise<ArenaSession>;
  getSession(sessionId: string): Promise<ArenaSession>;
  listSessions(): Promise<readonly ArenaSession[]>;
  executeTurn(params: {
    readonly sessionId: string;
    readonly prompt: string;
    readonly imageAttachmentBase64?: string | null;
    readonly ttftTimeoutMs?: number;
    readonly onEvent?: (event: ArenaStreamDeltaEvent) => void;
  }): Promise<ArenaTurn>;
  voteTurn(params: {
    readonly turnId: string;
    readonly vote: ArenaVoteChoice;
  }): Promise<ArenaTurn>;
  exportSession(sessionId: string, format: "json" | "markdown"): Promise<string>;
  deleteSession(sessionId: string): Promise<void>;
}

/* ============================================================================
 * Capability 5: ecosystem_hub Contracts
 * ============================================================================ */

export interface EcosystemServiceContract {
  listLinks(): Promise<readonly ExternalAppLink[]>;
  upsertLink(params: {
    readonly id?: string;
    readonly name: string;
    readonly slug?: "comfyui" | "openwebui" | "custom";
    readonly url: string;
    readonly healthPath?: string;
    readonly fallbackUrls?: readonly string[];
    readonly launchCommand?: string | null;
  }): Promise<ExternalAppLink>;
  deleteLink(id: string): Promise<void>;
  probeAllLinks(): Promise<readonly ExternalAppLink[]>;
  launchExternalApp(id: string, startupTimeoutMs?: number): Promise<ExternalAppLink>;
}

/* ============================================================================
 * Unified System Container Contract
 * Canonical Entry Point Module: `src/system.ts` -> `createLocalModelSystem`
 * ============================================================================ */

export interface SystemConfig {
  readonly sqlitePath: string;
  readonly scanDirectories: readonly string[];
  readonly downloadDirectory: string;
  readonly telemetryLogPath?: string;
  readonly osSafetyReserveBytes?: number;
  readonly monthlyCloudBudgetUsd?: number;
  readonly watchDirectories?: boolean;
  readonly watchSettleMs?: number;
  readonly ports?: {
    readonly ollama?: OllamaPortContract;
    readonly llamaCpp?: LlamaCppPortContract;
    readonly huggingFace?: HuggingFacePortContract;
    readonly xSyndication?: XSyndicationPortContract;
    readonly llmClassifier?: LlmClassificationPortContract;
    readonly hostProbe?: HostProbePortContract;
  };
}

export interface LocalModelSystem {
  readonly inventory: InventoryServiceContract;
  readonly malwareScanner: MalwareScannerContract;
  readonly categorization: CategorizationEngineContract;
  readonly deprecation: DeprecationEngineContract;
  readonly blacklist: BlacklistServiceContract;
  readonly ingestion: SmartIngestionServiceContract;
  readonly arena: ArenaOrchestratorContract;
  readonly ecosystem: EcosystemServiceContract;
  readonly telemetry: TelemetryEmitterContract;
  close(): Promise<void>;
}

export type CreateLocalModelSystem = (config: SystemConfig) => Promise<LocalModelSystem>;
