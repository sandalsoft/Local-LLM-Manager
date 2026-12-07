import { z } from "zod";

export const RuntimeBackendSchema = z.enum([
  "ollama",
  "llama_cpp",
  "local_directory",
]);
export type RuntimeBackend = z.infer<typeof RuntimeBackendSchema>;

export const RuntimeStateSchema = z.enum([
  "downloading",
  "downloaded",
  "loading",
  "running",
  "paused",
  "stopping",
  "error",
]);
export type RuntimeState = z.infer<typeof RuntimeStateSchema>;

export const ModelCategorySchema = z.enum([
  "general_purpose",
  "coding",
  "reasoning",
  "vision",
  "image_generation",
  "video_generation",
  "audio",
  "embedding",
]);
export type ModelCategory = z.infer<typeof ModelCategorySchema>;

export const AlignmentProfileSchema = z.enum([
  "aligned",
  "ablated",
  "uncensored",
]);
export type AlignmentProfile = z.infer<typeof AlignmentProfileSchema>;

export const DeprecationStateSchema = z.enum(["active", "deprecated"]);
export type DeprecationState = z.infer<typeof DeprecationStateSchema>;

export const SecurityScanStatusSchema = z.enum([
  "pending",
  "scanning",
  "clean",
  "warning",
  "unsafe",
  "unverified",
]);
export type SecurityScanStatus = z.infer<typeof SecurityScanStatusSchema>;

export const SecurityScanTagSchema = z.enum([
  "gguf-verified",
  "safetensors-verified",
  "pickle-clean",
  "pickle-unsafe",
  "hf-verified",
  "scan-warning",
  "unverified",
]);
export type SecurityScanTag = z.infer<typeof SecurityScanTagSchema>;

export const ModelNoteSchema = z
  .object({
    modelId: z.string().min(1),
    markdown: z.string(),
    tags: z.array(z.string()).readonly(),
    updatedAt: z.string().datetime(),
  })
  .readonly();
export type ModelNote = z.infer<typeof ModelNoteSchema>;

export const DeprecationReviewSchema = z
  .object({
    supersededModelId: z.string().min(1),
    supersededByModelId: z.string().min(1),
    supersededByName: z.string().min(1),
    crossFamilyReview: z.boolean(),
    rationale: z.string().min(1),
    createdAt: z.string().datetime(),
    dismissed: z.boolean(),
  })
  .readonly();
export type DeprecationReview = z.infer<typeof DeprecationReviewSchema>;

export const ExternalLaunchTargetSchema = z
  .object({
    appId: z.string().min(1),
    label: z.string().min(1),
    url: z.string().url(),
  })
  .readonly();
export type ExternalLaunchTarget = z.infer<typeof ExternalLaunchTargetSchema>;

export const ModelRecordSchema = z
  .object({
    id: z.string().min(1),
    fingerprint: z.string().min(1),
    name: z.string().min(1),
    family: z.string().min(1),
    familyVersion: z.string(),
    parameterCountBillions: z.number().nullable(),
    quantization: z.string().nullable(),
    format: z.enum(["gguf", "safetensors", "pickle", "ollama_manifest", "other"]),
    filePath: z.string().nullable(),
    fileSizeBytes: z.number().int().nonnegative(),
    estimatedRamBytes: z.number().int().nonnegative(),
    sha256: z.string().nullable(),
    backend: RuntimeBackendSchema,
    runtimeState: RuntimeStateSchema,
    processPid: z.number().int().positive().nullable(),
    category: ModelCategorySchema,
    categoryConfidence: z.number().min(0).max(1),
    categoryLocked: z.boolean(),
    alignmentProfile: AlignmentProfileSchema,
    alignmentLocked: z.boolean(),
    deprecationState: DeprecationStateSchema,
    supersededByModelId: z.string().nullable(),
    deprecationReview: DeprecationReviewSchema.nullable(),
    securityScanStatus: SecurityScanStatusSchema,
    securityScanTag: SecurityScanTagSchema,
    securityScanFindings: z.array(z.string()).readonly(),
    trustedSha256Override: z.string().nullable(),
    note: ModelNoteSchema.nullable(),
    externalLaunchTargets: z.array(ExternalLaunchTargetSchema).readonly(),
    releaseTimestamp: z.string().datetime().nullable(),
    qualityRank: z.number(),
    discoveredAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .readonly();
export type ModelRecord = z.infer<typeof ModelRecordSchema>;

export const MemoryBudgetSchema = z
  .object({
    totalPhysicalBytes: z.number().int().positive(),
    osSafetyReserveBytes: z.number().int().nonnegative(),
    allocatableCeilingBytes: z.number().int().nonnegative(),
    allocatedActiveBytes: z.number().int().nonnegative(),
    availableHeadroomBytes: z.number().int(),
  })
  .readonly();
export type MemoryBudget = z.infer<typeof MemoryBudgetSchema>;

export const QuantizationCandidateSchema = z
  .object({
    id: z.string().min(1),
    repoId: z.string().min(1),
    fileName: z.string().min(1),
    downloadUrl: z.string().url(),
    format: z.enum(["gguf", "safetensors", "pickle", "ollama_tag", "other"]),
    quantization: z.string().nullable(),
    fileSizeBytes: z.number().int().nonnegative(),
    estimatedRuntimeBytes: z.number().int().nonnegative(),
    qualityRank: z.number(),
    fitsTargetEnvelope: z.boolean(),
    fitsAllocatableCeiling: z.boolean(),
    recommended: z.boolean(),
    communityConversion: z.boolean(),
    alignmentProfile: AlignmentProfileSchema,
    securityScanStatus: SecurityScanStatusSchema,
    securityScanTag: SecurityScanTagSchema,
    sha256: z.string().nullable(),
    blacklisted: z.boolean(),
    blacklistEntryIds: z.array(z.string()).readonly(),
    rationale: z.string(),
  })
  .readonly();
export type QuantizationCandidate = z.infer<typeof QuantizationCandidateSchema>;

export const BLACKLIST_REMOVAL_ACK_PHRASE =
  "i understand i'm downloading a model that I shouldn't";

export function isValidBlacklistRemovalAck(input: string): boolean {
  const normalized = input
    .trim()
    .replace(/[\u2018\u2019\u201B`]/g, "'")
    .replace(/\s+/g, " ")
    .toLowerCase();
  return normalized === BLACKLIST_REMOVAL_ACK_PHRASE.toLowerCase();
}

export const BlacklistTargetKindSchema = z.enum(["user", "repo", "model"]);
export type BlacklistTargetKind = z.infer<typeof BlacklistTargetKindSchema>;

export const BlacklistEntrySchema = z
  .object({
    id: z.string().min(1),
    kind: BlacklistTargetKindSchema,
    target: z.string().min(1),
    sourceInput: z.string().min(1),
    repoId: z.string().nullable(),
    userId: z.string().nullable(),
    autoCascadedFromModel: z.string().nullable(),
    createdAt: z.string().datetime(),
  })
  .readonly();
export type BlacklistEntry = z.infer<typeof BlacklistEntrySchema>;

export const IngestionJobStatusSchema = z.enum([
  "resolving",
  "awaiting_confirmation",
  "downloading",
  "paused",
  "verifying",
  "completed",
  "failed",
  "cancelled",
]);
export type IngestionJobStatus = z.infer<typeof IngestionJobStatusSchema>;

export const IngestionJobSchema = z
  .object({
    id: z.string().min(1),
    sourceInput: z.string().min(1),
    sourceKind: z.enum(["hf_url", "x_url", "raw_text"]),
    resolvedRepoId: z.string().nullable(),
    candidateRepos: z.array(z.string()).readonly(),
    selectedCandidate: QuantizationCandidateSchema.nullable(),
    targetBackend: RuntimeBackendSchema,
    destinationPath: z.string().nullable(),
    status: IngestionJobStatusSchema,
    bytesDownloaded: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    resultingModelId: z.string().nullable(),
    errorMessage: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .readonly();
export type IngestionJob = z.infer<typeof IngestionJobSchema>;

export const ArenaVoteChoiceSchema = z.union([
  z.object({ kind: z.literal("model"), winnerModelId: z.string().min(1) }).readonly(),
  z.object({ kind: z.literal("tie") }).readonly(),
  z.object({ kind: z.literal("all_bad") }).readonly(),
]);
export type ArenaVoteChoice = z.infer<typeof ArenaVoteChoiceSchema>;

export const ArenaPaneResultSchema = z
  .object({
    modelId: z.string().min(1),
    modelName: z.string().min(1),
    status: z.enum(["streaming", "completed", "error", "timeout"]),
    responseText: z.string(),
    timeToFirstTokenMs: z.number().nonnegative().nullable(),
    tokensPerSecond: z.number().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    estimatedRamBytes: z.number().int().nonnegative(),
    errorMessage: z.string().nullable(),
  })
  .readonly();
export type ArenaPaneResult = z.infer<typeof ArenaPaneResultSchema>;

export const ArenaTurnSchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    prompt: z.string().min(1),
    imageAttachmentBase64: z.string().nullable(),
    panes: z.array(ArenaPaneResultSchema).readonly(),
    vote: ArenaVoteChoiceSchema.nullable(),
    createdAt: z.string().datetime(),
    completedAt: z.string().datetime().nullable(),
  })
  .readonly();
export type ArenaTurn = z.infer<typeof ArenaTurnSchema>;

export const ArenaSessionSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    modelIds: z.array(z.string().min(1)).min(1).max(4).readonly(),
    turns: z.array(ArenaTurnSchema).readonly(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .readonly();
export type ArenaSession = z.infer<typeof ArenaSessionSchema>;

export const ExternalAppStatusSchema = z.enum(["online", "offline", "starting"]);
export type ExternalAppStatus = z.infer<typeof ExternalAppStatusSchema>;

export const ExternalAppLinkSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    slug: z.enum(["comfyui", "openwebui", "custom"]),
    url: z.string().url(),
    healthPath: z.string(),
    fallbackUrls: z.array(z.string().url()).readonly(),
    status: ExternalAppStatusSchema,
    launchCommand: z.string().nullable(),
    lastCheckedAt: z.string().datetime().nullable(),
    lastStderrSnippet: z.string().nullable(),
  })
  .readonly();
export type ExternalAppLink = z.infer<typeof ExternalAppLinkSchema>;
