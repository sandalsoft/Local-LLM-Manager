import { randomUUID } from "node:crypto";
import * as path from "node:path";
import {
  BLACKLIST_REMOVAL_ACK_PHRASE,
  ContractDomainError,
  isValidBlacklistRemovalAck,
  type BlacklistAdditionResult,
  type BlacklistEntry,
  type BlacklistServiceContract,
  type BlacklistTargetKind,
  type BlacklistTargetQuery,
  type HuggingFacePortContract,
  type XSyndicationPortContract,
} from "../../../contracts/index.js";
import type { LocalSqliteStore } from "../db/sqlite.js";
import { extractQuantization } from "../utils/model-metadata.js";

const WEIGHT_EXTENSIONS = [
  ".gguf",
  ".safetensors",
  ".pt",
  ".pth",
  ".bin",
  ".ckpt",
  ".pkl",
  ".pickle",
] as const;

const RESERVED_HF_ROOTS = new Set([
  "models",
  "datasets",
  "spaces",
  "docs",
  "settings",
  "login",
  "join",
  "pricing",
  "blog",
  "papers",
  "posts",
  "collections",
  "organizations",
  "api",
  "tasks",
  "languages",
  "licenses",
  "inference-endpoints",
  "enterprise",
]);

export function hasWeightExtension(name: string): boolean {
  const lower = name.toLowerCase();
  return WEIGHT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function stripWeightExtension(name: string): string {
  const lower = name.toLowerCase();
  for (const ext of WEIGHT_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return name.slice(0, name.length - ext.length);
    }
  }
  return name;
}

/**
 * Strips weight extension and trailing quantization markers (e.g. `-Q8_0`, `-Q4_K_M`, `-GGUF`, `-00001-of-00002`)
 * to derive a base model stem for repo lookup and stem matching.
 */
export function extractModelStem(rawName: string): string {
  let stem = path.posix.basename(rawName.replace(/\\/g, "/"));
  stem = stripWeightExtension(stem);
  // Strip shard suffix like -00001-of-00004
  stem = stem.replace(/-\d{4,5}-of-\d{4,5}$/i, "");
  // Strip quantization suffix like -Q4_K_M, .Q8_0, _IQ4_XS, -BF16, -FP16
  stem = stem.replace(
    /[-._](?:IQ[1-4]_(?:NL|XS|S|M)|Q[2-8]_(?:K_XL|K_L|K_M|K_S|K|0|1)|BF16|FP16|F16|FP32|F32|FP8|INT8|INT4)$/i,
    "",
  );
  // Strip trailing -GGUF / -safetensors suffix
  stem = stem.replace(/[-._](?:gguf|safetensors)$/i, "");
  return stem.trim() || rawName.trim();
}

function isSpecificModelFileOrQuant(target: string): boolean {
  if (hasWeightExtension(target)) return true;
  if (target.includes(":")) return true;
  if (extractQuantization(target) !== null) return true;
  return false;
}

function looksLikeModelIdentifier(singleToken: string): boolean {
  if (hasWeightExtension(singleToken)) return true;
  if (singleToken.includes(":")) return true;
  if (extractQuantization(singleToken) !== null) return true;
  // Parameter count marker such as -7B, -14B, -32B, -1.1B, _8b
  if (/(?:^|[-_.])\d+(?:\.\d+)?[bBmM](?:$|[-_.])/.test(singleToken)) return true;
  // Model variant suffixes
  if (
    /[-_.](?:gguf|safetensors|instruct|chat|awq|gptq|exl2|mlx|abliterated|uncensored|preview|base)$/i.test(
      singleToken,
    )
  ) {
    return true;
  }
  return false;
}

export interface ParsedBlacklistInput {
  readonly kind: BlacklistTargetKind;
  readonly target: string;
  readonly repoId: string | null;
  readonly userId: string | null;
}

function extractFirstHfUrl(text: string): string | null {
  const match = text.match(
    /(?:https?:\/\/)?(?:www\.)?huggingface\.co\/[^\s"'<>]+/i,
  );
  return match ? match[0] : null;
}

function parseHfUrlString(
  rawUrl: string,
  requestedKind: "auto" | BlacklistTargetKind,
): ParsedBlacklistInput {
  const withProto = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(withProto);
  } catch {
    throw new ContractDomainError({
      code: "VALIDATION_ERROR",
      requirementId: "REQ-ING-008",
      message: `Invalid Hugging Face URL "${rawUrl}"`,
    });
  }

  const segments = parsedUrl.pathname
    .split("/")
    .filter(Boolean)
    .map((s) => decodeURIComponent(s).trim())
    .filter(Boolean);

  if (segments.length === 0) {
    throw new ContractDomainError({
      code: "VALIDATION_ERROR",
      requirementId: "REQ-ING-008",
      message: "Hugging Face URL must include a user, repository, or model path",
    });
  }

  const user = segments[0]!;
  if (RESERVED_HF_ROOTS.has(user.toLowerCase())) {
    throw new ContractDomainError({
      code: "VALIDATION_ERROR",
      requirementId: "REQ-ING-008",
      message: `"${user}" is a reserved Hugging Face section, not a user, repository, or model`,
    });
  }

  if (segments.length === 1) {
    if (requestedKind === "repo") {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        requirementId: "REQ-ING-008",
        message: `Repository blacklist target "${rawUrl}" must include both user and repo (namespace/repo)`,
      });
    }
    if (requestedKind === "model") {
      return {
        kind: "model",
        target: user,
        repoId: null,
        userId: null,
      };
    }
    return {
      kind: "user",
      target: user,
      repoId: null,
      userId: user,
    };
  }

  const repoName = segments[1]!;
  const repoId = `${user}/${repoName}`;
  const rest = segments.slice(2);

  // Check whether the URL points to a specific file inside the repo (e.g. /blob/main/foo.gguf or /resolve/main/foo.gguf)
  let fileTarget: string | null = null;
  if (rest.length > 0) {
    const verb = rest[0]!.toLowerCase();
    if (verb === "blob" || verb === "resolve" || verb === "raw") {
      if (rest.length >= 3) {
        fileTarget = rest[rest.length - 1]!;
      }
    } else if (verb === "tree") {
      if (rest.length >= 3) {
        const tail = rest[rest.length - 1]!;
        if (hasWeightExtension(tail) || looksLikeModelIdentifier(tail)) {
          fileTarget = tail;
        }
      }
    } else if (
      verb !== "discussions" &&
      verb !== "commits" &&
      verb !== "settings" &&
      verb !== "community"
    ) {
      fileTarget = rest[rest.length - 1]!;
    }
  }

  if (requestedKind === "user") {
    return { kind: "user", target: user, repoId: null, userId: user };
  }

  if (requestedKind === "repo") {
    return { kind: "repo", target: repoId, repoId, userId: user };
  }

  if (fileTarget) {
    return {
      kind: "model",
      target: fileTarget,
      repoId,
      userId: user,
    };
  }

  if (requestedKind === "model") {
    return {
      kind: "model",
      target: repoName,
      repoId,
      userId: user,
    };
  }

  return {
    kind: "repo",
    target: repoId,
    repoId,
    userId: user,
  };
}

export function parseBlacklistInputSync(
  rawInput: string,
  requestedKind: "auto" | BlacklistTargetKind = "auto",
  knownModelCheck?: (token: string) => boolean,
): ParsedBlacklistInput {
  let trimmed = rawInput.trim();
  if (!trimmed) {
    throw new ContractDomainError({
      code: "VALIDATION_ERROR",
      requirementId: "REQ-ING-008",
      message: "Blacklist input cannot be empty",
    });
  }

  let effectiveKind = requestedKind;

  // Support explicit prefix shorthand: user:foo, repo:foo/bar, model:foo, @foo
  if (effectiveKind === "auto") {
    if (/^user:/i.test(trimmed)) {
      effectiveKind = "user";
      trimmed = trimmed.slice(5).trim();
    } else if (/^repo:/i.test(trimmed)) {
      effectiveKind = "repo";
      trimmed = trimmed.slice(5).trim();
    } else if (/^model:/i.test(trimmed)) {
      effectiveKind = "model";
      trimmed = trimmed.slice(6).trim();
    } else if (trimmed.startsWith("@") && !trimmed.includes("/")) {
      effectiveKind = "user";
      trimmed = trimmed.slice(1).trim();
    }
  } else if (trimmed.startsWith("@") && effectiveKind === "user" && !trimmed.includes("/")) {
    trimmed = trimmed.slice(1).trim();
  }

  if (!trimmed) {
    throw new ContractDomainError({
      code: "VALIDATION_ERROR",
      requirementId: "REQ-ING-008",
      message: "Blacklist target cannot be empty",
    });
  }

  const embeddedHfUrl = extractFirstHfUrl(trimmed);
  if (embeddedHfUrl) {
    return parseHfUrlString(embeddedHfUrl, effectiveKind);
  }

  if (/^https?:\/\//i.test(trimmed)) {
    throw new ContractDomainError({
      code: "VALIDATION_ERROR",
      requirementId: "REQ-ING-008",
      message: `Unsupported URL "${trimmed}". Enter a Hugging Face URL, X post URL, or HF user/repo/model name.`,
    });
  }

  // Handle <user>/<repo>:<fileOrTag> (e.g. org/repo:file.gguf or huihui_ai/qwen3-abliterated:32b)
  const colonIdx = trimmed.indexOf(":");
  const slashIdx = trimmed.indexOf("/");
  if (colonIdx > 0 && slashIdx > 0 && slashIdx < colonIdx) {
    const left = trimmed.slice(0, colonIdx);
    const right = trimmed.slice(colonIdx + 1).trim();
    const leftParts = left.split("/").map((p) => p.trim()).filter(Boolean);
    if (leftParts.length >= 2 && right) {
      const user = leftParts[0]!;
      const repoName = leftParts[1]!;
      const repoId = `${user}/${repoName}`;
      if (effectiveKind === "user") {
        return { kind: "user", target: user, repoId: null, userId: user };
      }
      if (effectiveKind === "repo") {
        return { kind: "repo", target: repoId, repoId, userId: user };
      }
      const modelTarget =
        hasWeightExtension(right) || right.includes("/")
          ? path.posix.basename(right)
          : `${repoName}:${right}`;
      return {
        kind: "model",
        target: modelTarget,
        repoId,
        userId: user,
      };
    }
  }

  const parts = trimmed
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0) {
    throw new ContractDomainError({
      code: "VALIDATION_ERROR",
      requirementId: "REQ-ING-008",
      message: "Blacklist target cannot be empty",
    });
  }

  if (parts.length >= 3) {
    const user = parts[0]!;
    const repoId = `${user}/${parts[1]!}`;
    const verb = parts[2]!.toLowerCase();
    const fileParts =
      (verb === "blob" || verb === "resolve" || verb === "raw" || verb === "tree") &&
      parts.length >= 5
        ? parts.slice(4)
        : parts.slice(2);
    const fileName = fileParts[fileParts.length - 1]!;

    if (effectiveKind === "user") {
      return { kind: "user", target: user, repoId: null, userId: user };
    }
    if (effectiveKind === "repo") {
      return { kind: "repo", target: repoId, repoId, userId: user };
    }
    return {
      kind: "model",
      target: fileName,
      repoId,
      userId: user,
    };
  }

  if (parts.length === 2) {
    const [p0, p1] = [parts[0]!, parts[1]!];
    if (hasWeightExtension(p1)) {
      if (effectiveKind === "user") {
        return { kind: "user", target: p0, repoId: null, userId: p0 };
      }
      if (effectiveKind === "repo") {
        throw new ContractDomainError({
          code: "VALIDATION_ERROR",
          requirementId: "REQ-ING-008",
          message: `"${trimmed}" specifies a model weight file rather than a repository`,
        });
      }
      return {
        kind: "model",
        target: p1,
        repoId: null,
        userId: p0,
      };
    }

    const repoId = `${p0}/${p1}`;
    if (effectiveKind === "user") {
      return { kind: "user", target: p0, repoId: null, userId: p0 };
    }
    if (effectiveKind === "model") {
      return {
        kind: "model",
        target: p1,
        repoId,
        userId: p0,
      };
    }
    return {
      kind: "repo",
      target: repoId,
      repoId,
      userId: p0,
    };
  }

  const single = parts[0]!;
  if (effectiveKind === "repo") {
    throw new ContractDomainError({
      code: "VALIDATION_ERROR",
      requirementId: "REQ-ING-008",
      message: `Repository blacklist target "${single}" must be in "namespace/repo" format or a Hugging Face URL`,
    });
  }
  if (effectiveKind === "user") {
    return { kind: "user", target: single, repoId: null, userId: single };
  }
  if (effectiveKind === "model") {
    return { kind: "model", target: single, repoId: null, userId: null };
  }

  const isModel =
    looksLikeModelIdentifier(single) || (knownModelCheck ? knownModelCheck(single) : false);

  if (isModel) {
    return { kind: "model", target: single, repoId: null, userId: null };
  }

  return { kind: "user", target: single, repoId: null, userId: single };
}

function canonicalKeyFor(kind: BlacklistTargetKind, target: string): string {
  return `${kind}:${target.trim().toLowerCase()}`;
}

function parseRepoOwner(repoId: string | null | undefined): string | null {
  if (!repoId) return null;
  const idx = repoId.indexOf("/");
  if (idx <= 0) return null;
  return repoId.slice(0, idx).trim() || null;
}

function parseRepoName(repoId: string | null | undefined): string | null {
  if (!repoId) return null;
  const idx = repoId.indexOf("/");
  if (idx <= 0 || idx === repoId.length - 1) return null;
  return repoId.slice(idx + 1).trim() || null;
}

function extractHfReposFromAnyString(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const found: string[] = [];
  const regex =
    /(?:https?:\/\/)?(?:www\.)?huggingface\.co\/([A-Za-z0-9_.-]+)(?:\/([A-Za-z0-9_.-]+))?/gi;
  for (const m of raw.matchAll(regex)) {
    const owner = m[1];
    const repo = m[2];
    if (!owner || RESERVED_HF_ROOTS.has(owner.toLowerCase())) continue;
    if (repo) {
      found.push(`${owner}/${repo}`);
    } else {
      found.push(`${owner}/`);
    }
  }
  return found;
}

export class BlacklistService implements BlacklistServiceContract {
  private readonly onEntriesAddedListeners: Array<
    (entries: readonly BlacklistEntry[]) => Promise<void> | void
  > = [];

  constructor(
    private readonly store: LocalSqliteStore,
    private readonly huggingFacePort: HuggingFacePortContract,
    private readonly xSyndicationPort: XSyndicationPortContract,
  ) {}

  public onEntriesAdded(
    listener: (entries: readonly BlacklistEntry[]) => Promise<void> | void,
  ): void {
    this.onEntriesAddedListeners.push(listener);
  }

  public async listEntries(): Promise<readonly BlacklistEntry[]> {
    return this.store.listBlacklistEntries();
  }

  public async addEntry(params: {
    readonly input: string;
    readonly kind?: "auto" | BlacklistTargetKind;
    readonly repoId?: string | null;
  }): Promise<BlacklistAdditionResult> {
    const rawTrimmed = params.input.trim();
    if (!rawTrimmed) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        requirementId: "REQ-ING-008",
        message: "Blacklist input cannot be empty",
      });
    }

    const requestedKind = params.kind ?? "auto";
    let resolvedText = rawTrimmed;

    // Resolve X/Twitter URLs if pasted into the blacklist input
    if (
      /^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(rawTrimmed) &&
      !extractFirstHfUrl(rawTrimmed)
    ) {
      try {
        const xPost = await this.xSyndicationPort.fetchPostTextAndUrls(rawTrimmed);
        const combined = [...xPost.expandedUrls, xPost.text].join(" ");
        const hfFromX = extractFirstHfUrl(combined);
        if (hfFromX) {
          resolvedText = hfFromX;
        } else {
          throw new ContractDomainError({
            code: "LINK_RESOLUTION_FAILED",
            requirementId: "REQ-ING-008",
            message: "No Hugging Face URL was found in the provided X post",
          });
        }
      } catch (err) {
        if (err instanceof ContractDomainError) throw err;
        throw new ContractDomainError({
          code: "LINK_RESOLUTION_FAILED",
          requirementId: "REQ-ING-008",
          message: `Failed to resolve X post URL for blacklisting: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    const parsed = parseBlacklistInputSync(resolvedText, requestedKind, (token) =>
      this.isKnownModelToken(token),
    );

    let repoId = parsed.repoId;
    let userId = parsed.userId;

    if (params.repoId && params.repoId.includes("/")) {
      const cleanedExplicitRepo = params.repoId.trim().replace(/^\/+|\/+$/g, "");
      const owner = parseRepoOwner(cleanedExplicitRepo);
      if (owner) {
        repoId = repoId ?? cleanedExplicitRepo;
        userId = userId ?? owner;
      }
    }

    // REQ-ING-008: If a model is blacklisted, its repo and user must also be blacklisted.
    if (parsed.kind === "model" && (!repoId || !userId)) {
      const resolvedContext = await this.resolveRepoAndUserForModel(
        parsed.target,
        userId,
      );
      repoId = repoId ?? resolvedContext.repoId;
      userId = userId ?? resolvedContext.userId ?? parseRepoOwner(repoId);
    }

    if (repoId && !userId) {
      userId = parseRepoOwner(repoId);
    }

    const nowIso = new Date().toISOString();
    const createdOrExisting: BlacklistEntry[] = [];

    const primaryCandidate: BlacklistEntry = {
      id: `blk-${randomUUID().slice(0, 12)}`,
      kind: parsed.kind,
      target: parsed.target,
      sourceInput: rawTrimmed,
      repoId,
      userId,
      autoCascadedFromModel: null,
      createdAt: nowIso,
    };
    const primaryEntry = this.store.upsertBlacklistEntry(
      canonicalKeyFor(primaryCandidate.kind, primaryCandidate.target),
      primaryCandidate,
    );
    createdOrExisting.push(primaryEntry);

    if (parsed.kind === "model") {
      if (repoId) {
        const repoEntryCandidate: BlacklistEntry = {
          id: `blk-${randomUUID().slice(0, 12)}`,
          kind: "repo",
          target: repoId,
          sourceInput: rawTrimmed,
          repoId,
          userId,
          autoCascadedFromModel: parsed.target,
          createdAt: nowIso,
        };
        const repoEntry = this.store.upsertBlacklistEntry(
          canonicalKeyFor("repo", repoId),
          repoEntryCandidate,
        );
        if (!createdOrExisting.some((e) => e.id === repoEntry.id)) {
          createdOrExisting.push(repoEntry);
        }
      }

      if (userId) {
        const userEntryCandidate: BlacklistEntry = {
          id: `blk-${randomUUID().slice(0, 12)}`,
          kind: "user",
          target: userId,
          sourceInput: rawTrimmed,
          repoId: null,
          userId,
          autoCascadedFromModel: parsed.target,
          createdAt: nowIso,
        };
        const userEntry = this.store.upsertBlacklistEntry(
          canonicalKeyFor("user", userId),
          userEntryCandidate,
        );
        if (!createdOrExisting.some((e) => e.id === userEntry.id)) {
          createdOrExisting.push(userEntry);
        }
      }
    }

    for (const listener of this.onEntriesAddedListeners) {
      await listener(createdOrExisting);
    }

    return {
      primaryEntry,
      entries: createdOrExisting,
    };
  }

  public async removeEntries(params: {
    readonly ids: readonly string[];
    readonly acknowledgment: string;
  }): Promise<{ readonly removedIds: readonly string[] }> {
    if (!isValidBlacklistRemovalAck(params.acknowledgment ?? "")) {
      throw new ContractDomainError({
        code: "BLACKLIST_ACK_REQUIRED",
        requirementId: "REQ-ING-008",
        message: `Explicit acknowledgment required: type "${BLACKLIST_REMOVAL_ACK_PHRASE}" to remove items from the blacklist.`,
        metadata: { requiredPhrase: BLACKLIST_REMOVAL_ACK_PHRASE },
      });
    }

    const uniqueIds = Array.from(
      new Set((params.ids ?? []).map((id) => id.trim()).filter(Boolean)),
    );
    if (uniqueIds.length === 0) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        requirementId: "REQ-ING-008",
        message: "At least one blacklist entry ID is required for removal.",
      });
    }

    for (const id of uniqueIds) {
      if (!this.store.getBlacklistEntryById(id)) {
        throw new ContractDomainError({
          code: "BLACKLIST_ENTRY_NOT_FOUND",
          requirementId: "REQ-ING-008",
          message: `Blacklist entry "${id}" was not found.`,
        });
      }
    }

    const removedIds = this.store.deleteBlacklistEntries(uniqueIds);
    return { removedIds };
  }

  public async checkTarget(
    query: BlacklistTargetQuery,
  ): Promise<readonly BlacklistEntry[]> {
    return this.checkTargetSync(query);
  }

  public checkTargetSync(query: BlacklistTargetQuery): BlacklistEntry[] {
    const entries = this.store.listBlacklistEntries();
    if (entries.length === 0) return [];
    return entries.filter((entry) => this.matchesEntry(entry, query));
  }

  private matchesEntry(
    entry: BlacklistEntry,
    query: BlacklistTargetQuery,
  ): boolean {
    const targetLower = entry.target.toLowerCase();

    const repoCandidates: string[] = [];
    if (query.resolvedRepoId) repoCandidates.push(query.resolvedRepoId);
    if (query.candidateRepoId) repoCandidates.push(query.candidateRepoId);
    for (const extracted of extractHfReposFromAnyString(query.downloadUrl)) {
      repoCandidates.push(extracted);
    }
    for (const extracted of extractHfReposFromAnyString(query.sourceInput)) {
      repoCandidates.push(extracted);
    }

    if (entry.kind === "user") {
      for (const r of repoCandidates) {
        const owner = parseRepoOwner(r);
        if (owner && owner.toLowerCase() === targetLower) {
          return true;
        }
        // Also match community GGUF conversion repos named `<converter>/<blockedUser>_<model>-GGUF`
        const repoPart = parseRepoName(r);
        if (repoPart && repoPart.toLowerCase().startsWith(`${targetLower}_`)) {
          return true;
        }
      }
      return false;
    }

    if (entry.kind === "repo") {
      for (const r of repoCandidates) {
        const cleaned = r.replace(/\/+$/, "").toLowerCase();
        if (cleaned === targetLower) {
          return true;
        }
        // Also match community GGUF conversions of a blacklisted base repo, e.g. `bartowski/EvilOrg_BadModel-GGUF` for `EvilOrg/BadModel`
        const blockedOwner = parseRepoOwner(targetLower);
        const blockedRepoName = parseRepoName(targetLower);
        const candRepoName = parseRepoName(cleaned);
        if (blockedOwner && blockedRepoName && candRepoName) {
          const communityPrefix = `${blockedOwner}_${blockedRepoName}`;
          if (
            candRepoName === communityPrefix ||
            candRepoName === `${communityPrefix}-gguf`
          ) {
            return true;
          }
        }
      }
      return false;
    }

    // entry.kind === "model"
    const fileLower = query.fileName
      ? path.posix.basename(query.fileName.replace(/\\/g, "/")).toLowerCase()
      : null;

    let urlFileLower: string | null = null;
    if (query.downloadUrl) {
      try {
        const u = new URL(query.downloadUrl);
        const base = path.posix.basename(u.pathname).toLowerCase();
        if (base) urlFileLower = decodeURIComponent(base);
      } catch {
        // ignore invalid URL
      }
    }

    if (isSpecificModelFileOrQuant(entry.target)) {
      if (fileLower) {
        if (
          fileLower === targetLower ||
          fileLower.endsWith(`_${targetLower}`)
        ) {
          return true;
        }
      }
      if (urlFileLower) {
        if (
          urlFileLower === targetLower ||
          urlFileLower.endsWith(`_${targetLower}`)
        ) {
          return true;
        }
      }
      return false;
    }

    // Stem-level model rule (e.g. "DeepCoder-14B-Preview" or "Qwen3-32B-abliterated")
    const blockedStem = extractModelStem(entry.target).toLowerCase();
    if (!blockedStem) return false;

    const matchesStem = (candidateName: string): boolean => {
      const candStem = extractModelStem(candidateName).toLowerCase();
      if (candStem === blockedStem || candStem.endsWith(`_${blockedStem}`)) {
        return true;
      }
      return false;
    };

    if (fileLower && matchesStem(fileLower)) {
      return true;
    }
    if (urlFileLower && matchesStem(urlFileLower)) {
      return true;
    }
    for (const r of repoCandidates) {
      const repoPart = parseRepoName(r);
      if (repoPart && matchesStem(repoPart)) {
        return true;
      }
    }
    return false;
  }

  private isKnownModelToken(token: string): boolean {
    const lower = token.toLowerCase();
    for (const model of this.store.listModels()) {
      if (
        model.id.toLowerCase() === lower ||
        model.name.toLowerCase() === lower ||
        (model.filePath && path.basename(model.filePath).toLowerCase() === lower)
      ) {
        return true;
      }
    }
    for (const job of this.store.listIngestionJobs()) {
      if (job.selectedCandidate?.fileName.toLowerCase() === lower) {
        return true;
      }
    }
    return false;
  }

  private async resolveRepoAndUserForModel(
    modelTarget: string,
    hintUser: string | null,
  ): Promise<{ repoId: string | null; userId: string | null }> {
    const lowerTarget = modelTarget.toLowerCase();
    const stem = extractModelStem(modelTarget);
    const lowerStem = stem.toLowerCase();

    // 1. Check existing IngestionJobs (including jobs linked to downloaded inventory ModelRecords)
    const models = this.store.listModels();
    const matchedInventoryModel = models.find(
      (m) =>
        m.id.toLowerCase() === lowerTarget ||
        m.name.toLowerCase() === lowerTarget ||
        (m.filePath && path.basename(m.filePath).toLowerCase() === lowerTarget),
    );

    for (const job of this.store.listIngestionJobs()) {
      const cand = job.selectedCandidate;
      const matchesByModelId =
        matchedInventoryModel &&
        (job.resultingModelId === matchedInventoryModel.id ||
          (matchedInventoryModel.filePath &&
            job.destinationPath &&
            path.resolve(job.destinationPath) ===
              path.resolve(matchedInventoryModel.filePath)));

      const matchesByFile =
        cand && cand.fileName.toLowerCase() === lowerTarget;

      const repoPart = parseRepoName(job.resolvedRepoId)?.toLowerCase();
      const matchesByRepoStem =
        repoPart &&
        (repoPart === lowerTarget ||
          repoPart === lowerStem ||
          repoPart === `${lowerStem}-gguf`);

      if (matchesByModelId || matchesByFile || matchesByRepoStem) {
        const bestRepo =
          cand && !cand.communityConversion
            ? cand.repoId
            : (job.resolvedRepoId ?? cand?.repoId ?? null);
        if (bestRepo && (!hintUser || parseRepoOwner(bestRepo)?.toLowerCase() === hintUser.toLowerCase())) {
          return {
            repoId: bestRepo,
            userId: parseRepoOwner(bestRepo),
          };
        }
      }
    }

    // 2. Query Hugging Face Hub search & repo metadata (best-effort, non-fatal if offline)
    const searchQuery = hintUser ? `${hintUser}/${stem}` : stem;
    if (searchQuery) {
      try {
        const candidateRepos = await this.huggingFacePort.searchRepos(
          searchQuery,
          10,
        );
        const filteredRepos = hintUser
          ? candidateRepos.filter(
              (r) => parseRepoOwner(r)?.toLowerCase() === hintUser.toLowerCase(),
            )
          : candidateRepos;

        if (hasWeightExtension(modelTarget)) {
          let communityFallbackRepo: string | null = null;
          for (const candidateRepoId of filteredRepos) {
            try {
              const meta =
                await this.huggingFacePort.getRepoMetadata(candidateRepoId);
              const hasExactFile = meta.files.some(
                (f) =>
                  path.posix.basename(f.path).toLowerCase() === lowerTarget,
              );
              if (hasExactFile) {
                const rName = parseRepoName(candidateRepoId) ?? "";
                if (!rName.includes("_")) {
                  return {
                    repoId: meta.repoId,
                    userId: parseRepoOwner(meta.repoId),
                  };
                }
                communityFallbackRepo = communityFallbackRepo ?? meta.repoId;
              }
            } catch {
              // Ignore metadata error on individual candidate repo
            }
          }
          if (communityFallbackRepo) {
            return {
              repoId: communityFallbackRepo,
              userId: parseRepoOwner(communityFallbackRepo),
            };
          }
        }

        // Match by canonical repository name (preferring direct author repo over community `converter/author_model-GGUF`)
        const directExact = filteredRepos.find((r) => {
          const rName = parseRepoName(r)?.toLowerCase();
          return (
            rName &&
            !rName.includes("_") &&
            (rName === lowerTarget || rName === lowerStem)
          );
        });
        if (directExact) {
          return {
            repoId: directExact,
            userId: parseRepoOwner(directExact),
          };
        }

        const directGguf = filteredRepos.find((r) => {
          const rName = parseRepoName(r)?.toLowerCase();
          return (
            rName &&
            !rName.includes("_") &&
            (rName === `${lowerTarget}-gguf` || rName === `${lowerStem}-gguf`)
          );
        });
        if (directGguf) {
          return {
            repoId: directGguf,
            userId: parseRepoOwner(directGguf),
          };
        }
      } catch {
        // Best-effort Hub lookup; offline blacklisting still succeeds
      }
    }

    return { repoId: null, userId: hintUser };
  }
}
