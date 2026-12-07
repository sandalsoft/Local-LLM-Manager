import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ContractDomainError,
  type BlacklistEntry,
  type DeprecationEngineContract,
  type HostProbePortContract,
  type HuggingFaceFileEntry,
  type HuggingFacePortContract,
  type HuggingFaceRepoMetadata,
  type IngestionJob,
  type LinkResolutionPreview,
  type MalwareScannerContract,
  type QuantizationCandidate,
  type SecurityScanStatus,
  type SecurityScanTag,
  type SmartIngestionServiceContract,
  type TelemetryEmitterContract,
  type XSyndicationPortContract,
} from "../../../contracts/index.js";
import type { LocalSqliteStore } from "../db/sqlite.js";
import {
  classifyModelHeuristic,
  detectAlignmentProfile,
  detectArtifactFormat,
  estimateRamBytes,
  extractQuantization,
} from "../utils/model-metadata.js";
import type { BlacklistService } from "./blacklist-service.js";
import type { InventoryService } from "./inventory-service.js";

const TEN_GB_BYTES = 10 * 1024 ** 3; // 10,737,418,240 bytes

const GGUF_QUANT_PREFERENCE: Readonly<Record<string, number>> = {
  Q8_0: 98,
  Q8_K_XL: 97,
  Q6_K_L: 92,
  Q6_K: 90,
  Q5_K_L: 85,
  Q5_K_M: 84,
  Q5_K_S: 80,
  Q5_0: 78,
  Q4_K_L: 74,
  Q4_K_M: 72,
  Q4_K_S: 68,
  IQ4_NL: 64,
  IQ4_XS: 62,
  Q4_0: 58,
  IQ3_M: 50,
  Q3_K_M: 46,
  Q2_K: 32,
  BF16: 60, // Prefer quantized GGUF over unquantized BF16/F16 when selecting optimal GGUF
  FP16: 60,
  F16: 60,
};

function extractHfRepoIdsFromText(text: string): string[] {
  const regex =
    /https?:\/\/(?:www\.)?huggingface\.co\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi;
  const found: string[] = [];
  for (const match of text.matchAll(regex)) {
    const repo = match[1]?.replace(/\/+$/, "");
    if (
      repo &&
      !repo.startsWith("spaces/") &&
      !repo.startsWith("datasets/") &&
      !repo.startsWith("docs/") &&
      !found.includes(repo)
    ) {
      found.push(repo);
    }
  }
  return found;
}

function extractModelSearchQuery(rawText: string): string {
  // Prefer model-like hyphenated identifiers (e.g. DeepCoder-14B-Preview, Qwen3-32B)
  const modelToken = rawText.match(
    /\b([A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9.]+)+)\b/,
  );
  if (modelToken?.[1]) {
    return modelToken[1];
  }
  return rawText
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[^\w\s.-]/g, " ")
    .trim()
    .split(/\s+/)
    .slice(0, 5)
    .join(" ");
}

function isWeightArtifactPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  // Skip multi-shard continuation parts (keep single files or shard 00001)
  if (/-0000[2-9]-of-\d+\./.test(lower) || /-000[1-9]\d-of-\d+\./.test(lower)) {
    return false;
  }
  return (
    lower.endsWith(".gguf") ||
    lower.endsWith(".safetensors") ||
    lower.endsWith(".pt") ||
    lower.endsWith(".pth") ||
    lower.endsWith(".bin") ||
    lower.endsWith(".ckpt") ||
    lower.endsWith(".pkl")
  );
}

function mapHfSecurityToTag(
  format: "gguf" | "safetensors" | "pickle" | "other",
  secStatus: HuggingFaceFileEntry["securityStatus"],
): { status: SecurityScanStatus; tag: SecurityScanTag } {
  if (secStatus === "unsafe") {
    return { status: "unsafe", tag: "pickle-unsafe" };
  }
  if (secStatus === "warning") {
    return { status: "warning", tag: "scan-warning" };
  }
  if (secStatus === "clean") {
    if (format === "gguf") return { status: "clean", tag: "gguf-verified" };
    if (format === "safetensors")
      return { status: "clean", tag: "safetensors-verified" };
    return { status: "clean", tag: "hf-verified" };
  }
  return { status: "unverified", tag: "unverified" };
}

export class SmartIngestionService implements SmartIngestionServiceContract {
  private readonly activeAborters = new Map<string, AbortController>();
  private readonly candidateCache = new Map<string, readonly QuantizationCandidate[]>();

  constructor(
    private readonly store: LocalSqliteStore,
    private readonly inventoryService: InventoryService,
    private readonly deprecationEngine: DeprecationEngineContract,
    private readonly malwareScanner: MalwareScannerContract,
    private readonly huggingFacePort: HuggingFacePortContract,
    private readonly xSyndicationPort: XSyndicationPortContract,
    private readonly hostProbe: HostProbePortContract,
    private readonly downloadDirectory: string,
    private readonly telemetry: TelemetryEmitterContract,
    private readonly blacklistService: BlacklistService,
  ) {
    fs.mkdirSync(path.resolve(this.downloadDirectory), { recursive: true });
    this.blacklistService.onEntriesAdded(async () => {
      await this.pauseActiveBlacklistedDownloads();
    });
  }

  private async pauseActiveBlacklistedDownloads(): Promise<void> {
    for (const jobId of Array.from(this.activeAborters.keys())) {
      const job = this.store.getIngestionJob(jobId);
      if (!job || job.status !== "downloading") continue;
      const matches = this.blacklistService.checkTargetSync({
        resolvedRepoId: job.resolvedRepoId,
        candidateRepoId: job.selectedCandidate?.repoId ?? null,
        fileName: job.selectedCandidate?.fileName ?? null,
        downloadUrl: job.selectedCandidate?.downloadUrl ?? null,
        sourceInput: job.sourceInput,
      });
      if (matches.length > 0) {
        await this.controlJob(jobId, "pause").catch(() => undefined);
      }
    }
  }

  public async resolveInput(input: string): Promise<LinkResolutionPreview> {
    const startMs = performance.now();
    const trimmed = input.trim();
    if (!trimmed) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        requirementId: "REQ-ING-001",
        message: "Ingestion input cannot be empty",
      });
    }

    const sourceKind: IngestionJob["sourceKind"] =
      /^https?:\/\/(?:www\.)?huggingface\.co\//i.test(trimmed)
        ? "hf_url"
        : /^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(trimmed)
          ? "x_url"
          : "raw_text";

    let searchSpace = trimmed;
    const extractedHfRepos = extractHfRepoIdsFromText(trimmed);

    if (extractedHfRepos.length === 0 && sourceKind === "x_url") {
      try {
        const xPost = await this.xSyndicationPort.fetchPostTextAndUrls(trimmed);
        searchSpace = [xPost.text, ...xPost.expandedUrls].join(" ");
        for (const repo of extractHfRepoIdsFromText(searchSpace)) {
          if (!extractedHfRepos.includes(repo)) {
            extractedHfRepos.push(repo);
          }
        }
      } catch (err) {
        throw new ContractDomainError({
          code: "LINK_RESOLUTION_FAILED",
          requirementId: "REQ-ING-001",
          message: `Failed to resolve X post URL: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    const nowIso = new Date().toISOString();
    const jobId = `ing-${randomUUID().slice(0, 12)}`;

    // REQ-ING-002: Linkless post/text -> search HF Hub and require operator confirmation
    if (extractedHfRepos.length === 0) {
      const query = extractModelSearchQuery(searchSpace);
      const candidateRepos = query
        ? await this.huggingFacePort.searchRepos(query, 5)
        : [];

      if (candidateRepos.length === 0) {
        throw new ContractDomainError({
          code: "LINK_RESOLUTION_FAILED",
          requirementId: "REQ-ING-001",
          message: `No Hugging Face repository found matching "${query || trimmed}"`,
        });
      }

      const job: IngestionJob = {
        id: jobId,
        sourceInput: trimmed,
        sourceKind,
        resolvedRepoId: null,
        candidateRepos,
        selectedCandidate: null,
        targetBackend: "llama_cpp",
        destinationPath: null,
        status: "awaiting_confirmation",
        bytesDownloaded: 0,
        totalBytes: 0,
        resultingModelId: null,
        errorMessage: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.store.upsertIngestionJob(job);
      this.emitJobStateTelemetry(job, startMs);

      const matchMap = new Map<string, BlacklistEntry>();
      for (const repo of candidateRepos) {
        for (const m of this.blacklistService.checkTargetSync({
          resolvedRepoId: repo,
          sourceInput: trimmed,
        })) {
          matchMap.set(m.id, m);
        }
      }

      return {
        job,
        resolvedRepoId: null,
        candidateRepos,
        candidates: [],
        recommendedCandidate: null,
        blacklistMatches: Array.from(matchMap.values()),
      };
    }

    const primaryRepoId = extractedHfRepos[0]!;
    return this.buildRepoPreview({
      jobId,
      sourceInput: trimmed,
      sourceKind,
      repoId: primaryRepoId,
      candidateRepos: extractedHfRepos,
      createdAt: nowIso,
      startMs,
    });
  }

  public async confirmRepositorySelection(
    jobId: string,
    repoId: string,
  ): Promise<LinkResolutionPreview> {
    const startMs = performance.now();
    const existing = await this.getJob(jobId);
    return this.buildRepoPreview({
      jobId: existing.id,
      sourceInput: existing.sourceInput,
      sourceKind: existing.sourceKind,
      repoId,
      candidateRepos: existing.candidateRepos.includes(repoId)
        ? existing.candidateRepos
        : [repoId, ...existing.candidateRepos],
      createdAt: existing.createdAt,
      startMs,
    });
  }

  private async buildRepoPreview(params: {
    readonly jobId: string;
    readonly sourceInput: string;
    readonly sourceKind: IngestionJob["sourceKind"];
    readonly repoId: string;
    readonly candidateRepos: readonly string[];
    readonly createdAt: string;
    readonly startMs: number;
  }): Promise<LinkResolutionPreview> {
    let baseMeta: HuggingFaceRepoMetadata;
    try {
      baseMeta = await this.huggingFacePort.getRepoMetadata(params.repoId);
    } catch (err) {
      throw new ContractDomainError({
        code: "LINK_RESOLUTION_FAILED",
        requirementId: "REQ-ING-001",
        message: `Unable to fetch Hugging Face repository "${params.repoId}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    const inferredModality = classifyModelHeuristic({
      name: baseMeta.repoId,
      family: baseMeta.repoId,
      format: "other",
      tags: baseMeta.tags,
      pipelineTag: baseMeta.pipelineTag,
    });

    const isImageOrVideo =
      inferredModality.category === "image_generation" ||
      inferredModality.category === "video_generation";

    const hasDirectGguf = baseMeta.files.some((f) =>
      f.path.toLowerCase().endsWith(".gguf"),
    );

    let communityRepos: readonly HuggingFaceRepoMetadata[] = [];
    let communityGgufUsed = false;

    // REQ-ING-003: Discover community GGUF conversions when an LLM/VLM repo only has raw BF16/FP16 weights
    if (!isImageOrVideo && !hasDirectGguf) {
      try {
        communityRepos = await this.huggingFacePort.findCommunityGgufRepos(
          baseMeta.repoId,
        );
        if (communityRepos.some((r) => r.files.some((f) => f.path.toLowerCase().endsWith(".gguf")))) {
          communityGgufUsed = true;
        }
      } catch {
        communityRepos = [];
      }
    }

    const snapshot = await this.inventoryService.getInventorySnapshot();
    const allocatableCeiling = snapshot.memoryBudget.allocatableCeilingBytes;
    const targetEnvelope = Math.floor(allocatableCeiling * 0.65);

    const rawCandidates: Array<Omit<QuantizationCandidate, "recommended">> = [];
    const blacklistMatchMap = new Map<string, BlacklistEntry>();

    for (const m of this.blacklistService.checkTargetSync({
      resolvedRepoId: baseMeta.repoId,
      sourceInput: params.sourceInput,
    })) {
      blacklistMatchMap.set(m.id, m);
    }

    const collectFromRepo = (
      repo: HuggingFaceRepoMetadata,
      isCommunity: boolean,
    ): void => {
      for (const file of repo.files) {
        if (!isWeightArtifactPath(file.path)) continue;
        const detected = detectArtifactFormat(file.path, false);
        const format: "gguf" | "safetensors" | "pickle" | "other" =
          detected === "ollama_manifest" ? "other" : detected;
        const quant = extractQuantization(file.path);
        const estRam = estimateRamBytes(file.sizeBytes);
        const sec = mapHfSecurityToTag(format, file.securityStatus);

        let qualityRank = 60;
        if (format === "gguf") {
          qualityRank = quant ? (GGUF_QUANT_PREFERENCE[quant] ?? 65) : 65;
        } else if (format === "safetensors") {
          qualityRank = quant === "FP16" || quant === "BF16" ? 90 : 88;
        } else if (format === "pickle") {
          qualityRank = 40;
        }

        const fitsTargetEnvelope = estRam <= targetEnvelope;
        const fitsAllocatableCeiling = estRam <= allocatableCeiling;
        const downloadUrl = `https://huggingface.co/${repo.repoId}/resolve/main/${file.path}`;
        const fileName = path.basename(file.path);
        const alignmentProfile = detectAlignmentProfile({
          name: file.path,
          repoId: repo.repoId,
          tags: [...baseMeta.tags, ...repo.tags],
        });
        const matchedBlacklist = this.blacklistService.checkTargetSync({
          resolvedRepoId: baseMeta.repoId,
          candidateRepoId: repo.repoId,
          fileName,
          downloadUrl,
          sourceInput: params.sourceInput,
        });
        for (const m of matchedBlacklist) {
          blacklistMatchMap.set(m.id, m);
        }
        const isBlacklisted = matchedBlacklist.length > 0;

        rawCandidates.push({
          id: `${repo.repoId}:${file.path}`,
          repoId: repo.repoId,
          fileName,
          downloadUrl,
          format,
          quantization: quant,
          fileSizeBytes: file.sizeBytes,
          estimatedRuntimeBytes: estRam,
          qualityRank,
          fitsTargetEnvelope,
          fitsAllocatableCeiling,
          communityConversion: isCommunity,
          alignmentProfile,
          securityScanStatus: sec.status,
          securityScanTag: sec.tag,
          sha256: file.sha256,
          blacklisted: isBlacklisted,
          blacklistEntryIds: matchedBlacklist.map((m) => m.id),
          rationale: isBlacklisted
            ? `Blocked by blacklist (${matchedBlacklist.map((m) => `${m.kind}: ${m.target}`).join(", ")})`
            : sec.status === "unsafe"
              ? "Excluded: flagged unsafe by Hugging Face security scan"
              : fitsTargetEnvelope
                ? `Fits <= 65% MemoryBudget envelope (${(estRam / 1024 ** 3).toFixed(1)} GB <= ${(targetEnvelope / 1024 ** 3).toFixed(1)} GB)`
                : fitsAllocatableCeiling
                  ? `Exceeds 65% target envelope (${(estRam / 1024 ** 3).toFixed(1)} GB), fits within total ceiling`
                  : `Exceeds host allocatable MemoryBudget ceiling`,
        });
      }
    };

    collectFromRepo(baseMeta, false);
    for (const cRepo of communityRepos) {
      collectFromRepo(cRepo, true);
    }

    // REQ-ING-003, REQ-ING-004 & REQ-ING-008: Safe, non-blacklisted candidates only for pre-selection
    const safePool = rawCandidates.filter(
      (c) => c.securityScanStatus !== "unsafe" && !c.blacklisted,
    );

    const hasSafeGguf = safePool.some((c) => c.format === "gguf");
    const hasSafeSafetensors = safePool.some((c) => c.format === "safetensors");

    let formatFiltered = safePool;
    if (isImageOrVideo && hasSafeSafetensors) {
      formatFiltered = safePool.filter((c) => c.format === "safetensors");
    } else if (!isImageOrVideo && hasSafeGguf) {
      formatFiltered = safePool.filter((c) => c.format === "gguf");
    } else if (hasSafeSafetensors) {
      // Avoid raw pickle whenever safetensors exists
      formatFiltered = safePool.filter((c) => c.format !== "pickle");
    }

    const fittingEnvelope = formatFiltered
      .filter((c) => c.fitsTargetEnvelope)
      .sort((a, b) => b.qualityRank - a.qualityRank || b.fileSizeBytes - a.fileSizeBytes);

    const fittingCeiling = formatFiltered
      .filter((c) => c.fitsAllocatableCeiling)
      .sort((a, b) => b.qualityRank - a.qualityRank || a.fileSizeBytes - b.fileSizeBytes);

    const winnerId =
      fittingEnvelope[0]?.id ?? fittingCeiling[0]?.id ?? null;

    const candidates: QuantizationCandidate[] = rawCandidates
      .map((c) => ({
        ...c,
        recommended: c.id === winnerId,
      }))
      .sort((a, b) => {
        if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
        if (a.blacklisted !== b.blacklisted) return a.blacklisted ? 1 : -1;
        if ((a.securityScanStatus === "unsafe") !== (b.securityScanStatus === "unsafe")) {
          return a.securityScanStatus === "unsafe" ? 1 : -1;
        }
        if (a.fitsTargetEnvelope !== b.fitsTargetEnvelope) {
          return a.fitsTargetEnvelope ? -1 : 1;
        }
        return b.qualityRank - a.qualityRank;
      });

    const recommendedCandidate =
      candidates.find((c) => c.recommended) ?? null;

    const nowIso = new Date().toISOString();
    const job: IngestionJob = {
      id: params.jobId,
      sourceInput: params.sourceInput,
      sourceKind: params.sourceKind,
      resolvedRepoId: baseMeta.repoId,
      candidateRepos: params.candidateRepos,
      selectedCandidate: recommendedCandidate,
      targetBackend:
        recommendedCandidate?.format === "gguf"
          ? "llama_cpp"
          : "local_directory",
      destinationPath: null,
      status: "resolving",
      bytesDownloaded: 0,
      totalBytes: recommendedCandidate?.fileSizeBytes ?? 0,
      resultingModelId: null,
      errorMessage: null,
      createdAt: params.createdAt,
      updatedAt: nowIso,
    };

    this.store.upsertIngestionJob(job);
    this.candidateCache.set(job.id, candidates);

    this.telemetry.emit({
      event_name: "ingestion.link.resolved",
      capability: "smart_link_ingestion",
      severity: "INFO",
      duration_ms: Math.round(performance.now() - params.startMs),
      attributes: {
        source_kind: params.sourceKind,
        resolved_repo: baseMeta.repoId,
        candidate_count: candidates.length,
        recommended_variant: recommendedCandidate?.fileName ?? "none",
        community_gguf_used: communityGgufUsed,
        estimated_cloud_cost_usd: 0,
      },
    });

    return {
      job,
      resolvedRepoId: baseMeta.repoId,
      candidateRepos: params.candidateRepos,
      candidates,
      recommendedCandidate,
      blacklistMatches: Array.from(blacklistMatchMap.values()),
    };
  }

  public async startDownload(params: {
    readonly jobId: string;
    readonly candidateId?: string;
    readonly targetDirectory?: string;
  }): Promise<IngestionJob> {
    const job = await this.getJob(params.jobId);

    if (job.status === "awaiting_confirmation" || !job.resolvedRepoId) {
      throw new ContractDomainError({
        code: "CONFIRMATION_REQUIRED",
        requirementId: "REQ-ING-002",
        message:
          "Repository confirmation is required before starting download for linkless input.",
      });
    }

    const cachedCandidates = this.candidateCache.get(job.id) ?? [];
    let candidate = params.candidateId
      ? (cachedCandidates.find((c) => c.id === params.candidateId) ??
        (job.selectedCandidate?.id === params.candidateId
          ? job.selectedCandidate
          : null))
      : job.selectedCandidate;

    // Fallback when job.selectedCandidate was null because the repo was blacklisted at resolve time
    if (!candidate && !params.candidateId && cachedCandidates.length > 0) {
      const nonBlacklistedSafe = cachedCandidates
        .filter((c) => {
          if (c.securityScanStatus === "unsafe") return false;
          const liveMatches = this.blacklistService.checkTargetSync({
            resolvedRepoId: job.resolvedRepoId,
            candidateRepoId: c.repoId,
            fileName: c.fileName,
            downloadUrl: c.downloadUrl,
            sourceInput: job.sourceInput,
          });
          return liveMatches.length === 0;
        })
        .sort((a, b) => {
          if (a.fitsTargetEnvelope !== b.fitsTargetEnvelope) {
            return a.fitsTargetEnvelope ? -1 : 1;
          }
          return b.qualityRank - a.qualityRank;
        });
      candidate = nonBlacklistedSafe[0] ?? cachedCandidates[0] ?? null;
    }

    // REQ-ING-008: Live blacklist gate before initiating any byte download
    const blacklistMatches = this.blacklistService.checkTargetSync({
      resolvedRepoId: job.resolvedRepoId,
      candidateRepoId: candidate?.repoId ?? job.resolvedRepoId,
      fileName: candidate?.fileName ?? null,
      downloadUrl: candidate?.downloadUrl ?? null,
      sourceInput: job.sourceInput,
    });
    if (blacklistMatches.length > 0) {
      throw new ContractDomainError({
        code: "BLACKLISTED_ENTITY_BLOCKED",
        requirementId: "REQ-ING-008",
        message: `Download blocked by blacklist (${blacklistMatches.map((m) => `${m.kind} "${m.target}"`).join(", ")}). Remove from the blacklist with explicit acknowledgment before downloading.`,
        metadata: { matchedEntries: blacklistMatches },
      });
    }

    if (!candidate) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        message: `No downloadable QuantizationCandidate selected for job "${job.id}"`,
      });
    }

    const refreshedCandidate: QuantizationCandidate = {
      ...candidate,
      blacklisted: false,
      blacklistEntryIds: [],
    };

    const destDir = path.resolve(
      params.targetDirectory ?? this.downloadDirectory,
    );
    fs.mkdirSync(destDir, { recursive: true });

    // REQ-ING-005: Pre-flight disk capacity check >= (1.1x size + 10 GB)
    const freeBytes = await this.hostProbe.getFreeDiskBytes(destDir);
    const requiredBytes =
      Math.ceil(candidate.fileSizeBytes * 1.1) + TEN_GB_BYTES;

    if (freeBytes < requiredBytes) {
      throw new ContractDomainError({
        code: "INSUFFICIENT_DISK_SPACE",
        requirementId: "REQ-ING-005",
        message: `Insufficient free disk space: ${freeBytes} bytes available, ${requiredBytes} bytes required (1.1x model size + 10 GB reserve).`,
        metadata: { freeBytes, requiredBytes },
      });
    }

    const finalDestPath = path.join(destDir, refreshedCandidate.fileName);
    const updatedJob: IngestionJob = {
      ...job,
      selectedCandidate: refreshedCandidate,
      targetBackend:
        refreshedCandidate.format === "gguf" ? "llama_cpp" : "local_directory",
      destinationPath: finalDestPath,
      status: "downloading",
      bytesDownloaded: 0,
      totalBytes: refreshedCandidate.fileSizeBytes,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertIngestionJob(updatedJob);
    this.emitJobStateTelemetry(updatedJob, performance.now());

    void this.executeDownloadTransfer({
      job: updatedJob,
      resumeFromBytes: 0,
      alreadyEmittedDownloading: true,
    }).catch(() => undefined);

    return updatedJob;
  }

  private async executeDownloadTransfer(params: {
    readonly job: IngestionJob;
    readonly resumeFromBytes: number;
    readonly alreadyEmittedDownloading?: boolean;
  }): Promise<IngestionJob> {
    const startMs = performance.now();
    const { job, resumeFromBytes } = params;
    const candidate = job.selectedCandidate!;
    const finalPath = job.destinationPath!;
    const partPath = `${finalPath}.part`;

    const abortController = new AbortController();
    this.activeAborters.set(job.id, abortController);

    let currentBytes = resumeFromBytes;
    const downloadingJob: IngestionJob = {
      ...job,
      status: "downloading",
      bytesDownloaded: resumeFromBytes,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertIngestionJob(downloadingJob);
    if (!params.alreadyEmittedDownloading) {
      this.emitJobStateTelemetry(downloadingJob, startMs);
    }

    try {
      const transfer = await this.huggingFacePort.downloadFileRange({
        url: candidate.downloadUrl,
        destinationPath: partPath,
        resumeFromBytes,
        signal: abortController.signal,
        onProgress: (downloadedBytes, totalBytes) => {
          currentBytes = downloadedBytes;
          const latest = this.store.getIngestionJob(job.id);
          if (latest && latest.status === "downloading") {
            this.store.upsertIngestionJob({
              ...latest,
              bytesDownloaded: downloadedBytes,
              totalBytes: totalBytes || candidate.fileSizeBytes,
              updatedAt: new Date().toISOString(),
            });
          }
        },
      });

      if (this.activeAborters.get(job.id) === abortController) {
        this.activeAborters.delete(job.id);
      }

      if (abortController.signal.aborted) {
        return this.store.getIngestionJob(job.id) ?? downloadingJob;
      }

      // Check if paused or cancelled concurrently during transfer
      const postState = this.store.getIngestionJob(job.id);
      if (postState && (postState.status === "paused" || postState.status === "cancelled")) {
        return postState;
      }

      const totalTransferredBytes = fs.existsSync(partPath)
        ? fs.statSync(partPath).size
        : resumeFromBytes + transfer.bytesWritten;

      // Transition to verifying (REQ-ING-006)
      const verifyingJob: IngestionJob = {
        ...downloadingJob,
        status: "verifying",
        bytesDownloaded: totalTransferredBytes,
        updatedAt: new Date().toISOString(),
      };
      this.store.upsertIngestionJob(verifyingJob);
      this.emitJobStateTelemetry(verifyingJob, startMs);

      const expectedSize = candidate.fileSizeBytes;
      const sizeMismatch =
        expectedSize > 0 && totalTransferredBytes !== expectedSize;
      const shaMismatch =
        Boolean(candidate.sha256) &&
        candidate.sha256!.toLowerCase() !== transfer.sha256.toLowerCase();

      if (sizeMismatch || shaMismatch) {
        const quarantinePath = `${partPath}.quarantine`;
        if (fs.existsSync(partPath)) {
          await fs.promises.rename(partPath, quarantinePath);
        }
        const failedJob: IngestionJob = {
          ...verifyingJob,
          status: "failed",
          errorMessage: shaMismatch
            ? `SHA-256 checksum mismatch (expected ${candidate.sha256}, got ${transfer.sha256})`
            : `Byte length mismatch (expected ${expectedSize}, got ${transfer.bytesWritten})`,
          updatedAt: new Date().toISOString(),
        };
        this.store.upsertIngestionJob(failedJob);
        this.emitJobStateTelemetry(failedJob, startMs);

        throw new ContractDomainError({
          code: "CHECKSUM_MISMATCH",
          requirementId: "REQ-ING-006",
          message: failedJob.errorMessage!,
          metadata: { quarantinePath },
        });
      }

      // Move verified artifact into place and trigger MalwareScanner + Inventory + DeprecationEngine
      if (fs.existsSync(partPath)) {
        await fs.promises.rename(partPath, finalPath);
      }

      this.inventoryService.trackDownloadedFilePath(finalPath);
      await this.malwareScanner.scanFile(finalPath, 5000);
      const refreshed = await this.inventoryService.refreshInventory();
      const registered = refreshed.models.find(
        (m) => m.filePath && path.resolve(m.filePath) === path.resolve(finalPath),
      );
      if (registered) {
        await this.deprecationEngine.evaluateDeprecations(registered.id);
      }

      const completedJob: IngestionJob = {
        ...verifyingJob,
        status: "completed",
        resultingModelId: registered?.id ?? null,
        updatedAt: new Date().toISOString(),
      };
      this.store.upsertIngestionJob(completedJob);
      this.emitJobStateTelemetry(completedJob, startMs);
      return completedJob;
    } catch (err) {
      if (this.activeAborters.get(job.id) === abortController) {
        this.activeAborters.delete(job.id);
      }
      if (abortController.signal.aborted) {
        return this.store.getIngestionJob(job.id) ?? downloadingJob;
      }
      if (err instanceof ContractDomainError) {
        throw err;
      }

      const latest = this.store.getIngestionJob(job.id);
      if (latest && (latest.status === "paused" || latest.status === "cancelled")) {
        return {
          ...latest,
          bytesDownloaded: Math.max(latest.bytesDownloaded, currentBytes),
        };
      }

      const failedJob: IngestionJob = {
        ...downloadingJob,
        status: "failed",
        bytesDownloaded: currentBytes,
        errorMessage: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString(),
      };
      this.store.upsertIngestionJob(failedJob);
      this.emitJobStateTelemetry(failedJob, startMs);
      throw err;
    }
  }

  public async controlJob(
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<IngestionJob> {
    const startMs = performance.now();
    const job = await this.getJob(jobId);

    if (action === "pause") {
      const aborter = this.activeAborters.get(jobId);
      const partPath = job.destinationPath ? `${job.destinationPath}.part` : null;
      const diskBytes =
        partPath && fs.existsSync(partPath) ? fs.statSync(partPath).size : job.bytesDownloaded;
      const paused: IngestionJob = {
        ...job,
        status: "paused",
        bytesDownloaded: Math.max(job.bytesDownloaded, diskBytes),
        updatedAt: new Date().toISOString(),
      };
      this.store.upsertIngestionJob(paused);
      aborter?.abort();
      this.activeAborters.delete(jobId);
      this.emitJobStateTelemetry(paused, startMs);
      return paused;
    }

    if (action === "cancel") {
      const aborter = this.activeAborters.get(jobId);
      aborter?.abort();
      this.activeAborters.delete(jobId);
      const partPath = job.destinationPath ? `${job.destinationPath}.part` : null;
      if (partPath && fs.existsSync(partPath)) {
        await fs.promises.unlink(partPath).catch(() => undefined);
      }
      const cancelled: IngestionJob = {
        ...job,
        status: "cancelled",
        updatedAt: new Date().toISOString(),
      };
      this.store.upsertIngestionJob(cancelled);
      this.emitJobStateTelemetry(cancelled, startMs);
      return cancelled;
    }

    // Resume via HTTP Range from partial byte offset (REQ-ING-006)
    if (job.status !== "paused" || !job.selectedCandidate || !job.destinationPath) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        requirementId: "REQ-ING-006",
        message: `IngestionJob "${jobId}" is not in a resumable paused state`,
      });
    }

    // REQ-ING-008: Re-check blacklist before resuming download
    const resumeBlacklistMatches = this.blacklistService.checkTargetSync({
      resolvedRepoId: job.resolvedRepoId,
      candidateRepoId: job.selectedCandidate.repoId,
      fileName: job.selectedCandidate.fileName,
      downloadUrl: job.selectedCandidate.downloadUrl,
      sourceInput: job.sourceInput,
    });
    if (resumeBlacklistMatches.length > 0) {
      throw new ContractDomainError({
        code: "BLACKLISTED_ENTITY_BLOCKED",
        requirementId: "REQ-ING-008",
        message: `Resume blocked by blacklist (${resumeBlacklistMatches.map((m) => `${m.kind} "${m.target}"`).join(", ")}). Remove from the blacklist with explicit acknowledgment before downloading.`,
        metadata: { matchedEntries: resumeBlacklistMatches },
      });
    }

    const partPath = `${job.destinationPath}.part`;
    const resumeOffset = fs.existsSync(partPath)
      ? fs.statSync(partPath).size
      : job.bytesDownloaded;

    const resumedJob: IngestionJob = {
      ...job,
      status: "downloading",
      bytesDownloaded: resumeOffset,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertIngestionJob(resumedJob);
    this.emitJobStateTelemetry(resumedJob, startMs);

    void this.executeDownloadTransfer({
      job: resumedJob,
      resumeFromBytes: resumeOffset,
      alreadyEmittedDownloading: true,
    }).catch(() => undefined);

    return resumedJob;
  }

  public async getJob(jobId: string): Promise<IngestionJob> {
    const job = this.store.getIngestionJob(jobId);
    if (!job) {
      throw new ContractDomainError({
        code: "INGESTION_JOB_NOT_FOUND",
        message: `IngestionJob "${jobId}" not found`,
      });
    }
    return job;
  }

  public async listJobs(): Promise<readonly IngestionJob[]> {
    return this.store.listIngestionJobs();
  }

  private emitJobStateTelemetry(job: IngestionJob, startMs: number): void {
    this.telemetry.emit({
      event_name: "ingestion.job.state_changed",
      capability: "smart_link_ingestion",
      severity: job.status === "failed" ? "ERROR" : "INFO",
      duration_ms: Math.round(performance.now() - startMs),
      attributes: {
        job_id: job.id,
        status: job.status,
        bytes_downloaded: job.bytesDownloaded,
        total_bytes: job.totalBytes,
      },
    });
  }
}
