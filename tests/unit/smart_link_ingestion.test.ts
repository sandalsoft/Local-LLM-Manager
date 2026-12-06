/**
 * Capability: smart_link_ingestion (REQ-ING-001 .. REQ-ING-006)
 * Spec: specs/03_business_logic/smart_link_ingestion.ears.md
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IngestionJobSchema,
  IngestionJobStateChangedAttrsSchema,
  IngestionLinkResolvedAttrsSchema,
  QuantizationCandidateSchema,
  type CreateLocalModelSystem,
  type IngestionJobStatus,
  type LinkResolutionPreview,
  type LocalModelSystem,
  type QuantizationCandidate,
  type SystemConfig,
} from "../../contracts/index.js";
// @ts-ignore TS2307 until Stage 7: types/system-entry.d.ts declares a relative ambient module name (TS2436), so this import cannot resolve before src/system.ts exists. The binding is re-typed against the contract below.
import { createLocalModelSystem as createLocalModelSystemImpl } from "../../src/system.js";
import {
  GiB,
  approxEqual,
  buildConfig,
  createMockPorts,
  createTempWorkspace,
  expectDomainError,
  findByFile,
  ggufValidBytes,
  hfFile,
  hfRepo,
  pickleMaliciousBytes,
  sha256Hex,
  telemetryEvents,
  waitFor,
  type MockPorts,
  type TempWorkspace,
} from "../helpers/fixtures.js";

const createLocalModelSystem: CreateLocalModelSystem = createLocalModelSystemImpl;

let ws: TempWorkspace;
let ports: MockPorts;
let system: LocalModelSystem | undefined;

async function boot(overrides: Partial<Omit<SystemConfig, "ports">> = {}): Promise<LocalModelSystem> {
  system = await createLocalModelSystem(buildConfig(ws, ports, overrides));
  return system;
}

beforeEach(() => {
  ws = createTempWorkspace();
  ports = createMockPorts();
});

afterEach(async () => {
  await system?.close();
  system = undefined;
  ws.cleanup();
});

const g = (n: number) => Math.round(n * GiB);

/* ---------------------------------------------------------------------------
 * HF Hub fixture catalog
 * ------------------------------------------------------------------------- */

const QWEN_GGUF = "Qwen/Qwen3-32B-GGUF";
const QWEN_RAW = "Qwen/Qwen3-32B";
const QWEN_COMMUNITY = "bartowski/Qwen_Qwen3-32B-GGUF";

function seedQwenRepos(): void {
  ports.huggingFace.addRepo(
    hfRepo(QWEN_GGUF, [
      hfFile("README.md", 4_000),
      hfFile("Qwen3-32B-Q4_K_M.gguf", g(19.8)),
      hfFile("Qwen3-32B-Q5_K_M.gguf", g(23.2)),
      hfFile("Qwen3-32B-Q6_K.gguf", g(26.9)),
      hfFile("Qwen3-32B-Q8_0.gguf", g(34.8)),
      hfFile("Qwen3-32B-BF16.gguf", g(64)),
    ]),
  );
  ports.huggingFace.addRepo(
    hfRepo(QWEN_RAW, [
      hfFile("config.json", 1_000),
      hfFile("model-00001-of-00004.safetensors", g(16)),
      hfFile("model-00002-of-00004.safetensors", g(16)),
      hfFile("model-00003-of-00004.safetensors", g(16)),
      hfFile("model-00004-of-00004.safetensors", g(16)),
    ], { tags: ["bf16", "text-generation"] }),
  );
  ports.huggingFace.community.set(QWEN_RAW, [
    hfRepo(QWEN_COMMUNITY, [
      hfFile("Qwen_Qwen3-32B-IQ4_XS.gguf", g(17.7)),
      hfFile("Qwen_Qwen3-32B-Q4_K_M.gguf", g(19.8)),
      hfFile("Qwen_Qwen3-32B-Q6_K.gguf", g(26.9)),
      hfFile("Qwen_Qwen3-32B-Q8_0.gguf", g(34)),
    ]),
  ]);
}

function seedDeepCoderRepos(): void {
  ports.huggingFace.addRepo(
    hfRepo("agentica-org/DeepCoder-14B-Preview", [hfFile("model-00001-of-00002.safetensors", g(14)), hfFile("model-00002-of-00002.safetensors", g(14))]),
  );
  ports.huggingFace.addRepo(
    hfRepo("bartowski/agentica-org_DeepCoder-14B-Preview-GGUF", [
      hfFile("agentica-org_DeepCoder-14B-Preview-Q4_K_M.gguf", g(8.4)),
      hfFile("agentica-org_DeepCoder-14B-Preview-Q8_0.gguf", g(14.6)),
    ]),
  );
}

function recommended(preview: LinkResolutionPreview): QuantizationCandidate {
  expect(preview.recommendedCandidate).not.toBeNull();
  const rec = preview.recommendedCandidate as QuantizationCandidate;
  const flagged = preview.candidates.filter((c) => c.recommended);
  expect(flagged).toHaveLength(1);
  expect(flagged[0]?.id).toBe(rec.id);
  return rec;
}

function candidateByFile(preview: LinkResolutionPreview, fileName: string): QuantizationCandidate {
  const found = preview.candidates.find((c) => c.fileName === fileName || path.basename(c.fileName) === fileName);
  if (!found) throw new Error(`candidate ${fileName} missing; have ${preview.candidates.map((c) => c.fileName).join(", ")}`);
  return found;
}

async function waitForStatus(sys: LocalModelSystem, jobId: string, statuses: readonly IngestionJobStatus[], timeoutMs = 5000) {
  return waitFor(async () => {
    const job = await sys.ingestion.getJob(jobId);
    return statuses.includes(job.status) ? job : undefined;
  }, timeoutMs);
}

/* ========================================================================== */

describe("REQ-ING-001 — Hugging Face & X post link resolution within 3000ms", () => {
  it("REQ-ING-001: a direct huggingface.co URL resolves repo metadata and ranked candidates within 3000ms", async () => {
    seedQwenRepos();
    const sys = await boot();
    const t0 = performance.now();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/Qwen/Qwen3-32B-GGUF");
    expect(performance.now() - t0).toBeLessThan(3000);

    expect(preview.resolvedRepoId).toBe(QWEN_GGUF);
    expect(preview.job.sourceKind).toBe("hf_url");
    expect(preview.job.resolvedRepoId).toBe(QWEN_GGUF);
    expect(preview.candidates.length).toBeGreaterThanOrEqual(5);
    expect(preview.candidates.some((c) => c.fileName.endsWith("README.md"))).toBe(false);
    for (const c of preview.candidates) expect(QuantizationCandidateSchema.safeParse(c).success).toBe(true);
    expect(IngestionJobSchema.safeParse(preview.job).success).toBe(true);
    expect(ports.huggingFace.metadataCalls).toContain(QWEN_GGUF);
    expect(ports.xSyndication.calls).toHaveLength(0);
  });

  it.each([
    "https://huggingface.co/Qwen/Qwen3-32B-GGUF/tree/main",
    "https://huggingface.co/Qwen/Qwen3-32B-GGUF/blob/main/Qwen3-32B-Q4_K_M.gguf",
    "https://huggingface.co/Qwen/Qwen3-32B-GGUF?library=gguf",
  ])("REQ-ING-001: URL variant %s is normalised to namespace/repo", async (url) => {
    seedQwenRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(url);
    expect(preview.resolvedRepoId).toBe(QWEN_GGUF);
  });

  it.each(["https://x.com/Alibaba_Qwen/status/1916962087676612998", "https://twitter.com/Alibaba_Qwen/status/1916962087676612998"])(
    "REQ-ING-001: X post URL %s resolves via syndication expanded URLs",
    async (postUrl) => {
      seedQwenRepos();
      ports.xSyndication.posts.set(postUrl, {
        text: "Introducing Qwen3! Weights here: https://t.co/AbCdEf123",
        expandedUrls: ["https://huggingface.co/Qwen/Qwen3-32B-GGUF"],
      });
      const sys = await boot();
      const t0 = performance.now();
      const preview = await sys.ingestion.resolveInput(postUrl);
      expect(performance.now() - t0).toBeLessThan(3000);
      expect(preview.job.sourceKind).toBe("x_url");
      expect(preview.resolvedRepoId).toBe(QWEN_GGUF);
      expect(ports.xSyndication.calls).toEqual([postUrl]);
      expect(preview.recommendedCandidate).not.toBeNull();
    },
  );

  it("REQ-ING-001: raw post text containing a literal HF link resolves without calling X syndication", async () => {
    seedQwenRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("Qwen3 just dropped 🔥 grab it at https://huggingface.co/Qwen/Qwen3-32B-GGUF — runs great on M-series");
    expect(preview.job.sourceKind).toBe("raw_text");
    expect(preview.resolvedRepoId).toBe(QWEN_GGUF);
    expect(ports.xSyndication.calls).toHaveLength(0);
  });

  it("REQ-ING-001: resolution emits ingestion.link.resolved telemetry with $0 cost", async () => {
    seedQwenRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/Qwen/Qwen3-32B-GGUF");
    const attrs = IngestionLinkResolvedAttrsSchema.parse(telemetryEvents(sys, "ingestion.link.resolved").at(-1)?.attributes);
    expect(attrs).toMatchObject({ source_kind: "hf_url", resolved_repo: QWEN_GGUF, candidate_count: preview.candidates.length, estimated_cloud_cost_usd: 0 });
    expect(attrs.recommended_variant).toContain("Q8_0");
  });

  it("REQ-ING-001: resolved jobs are listed and retrievable; unknown job IDs fail with INGESTION_JOB_NOT_FOUND", async () => {
    seedQwenRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/Qwen/Qwen3-32B-GGUF");
    expect((await sys.ingestion.listJobs()).map((j) => j.id)).toContain(preview.job.id);
    expect((await sys.ingestion.getJob(preview.job.id)).sourceInput).toBe("https://huggingface.co/Qwen/Qwen3-32B-GGUF");
    await expectDomainError(sys.ingestion.getJob("no-such-job"), "INGESTION_JOB_NOT_FOUND");
  });
});

/* ========================================================================== */

describe("REQ-ING-002 — Linkless X post model-name search & mandatory confirmation", () => {
  const POST_TEXT = "Just released DeepCoder-14B-Preview, beats everything at coding!";

  it("REQ-ING-002: linkless raw text searches the HF Hub and enters awaiting_confirmation with zero bytes downloaded", async () => {
    seedDeepCoderRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(POST_TEXT);

    expect(ports.huggingFace.searchCalls.some((q) => q.toLowerCase().includes("deepcoder"))).toBe(true);
    expect(preview.job.status).toBe("awaiting_confirmation");
    expect(preview.resolvedRepoId).toBeNull();
    expect(preview.candidateRepos).toEqual(expect.arrayContaining(["agentica-org/DeepCoder-14B-Preview", "bartowski/agentica-org_DeepCoder-14B-Preview-GGUF"]));
    expect(preview.job.candidateRepos).toEqual(expect.arrayContaining([...preview.candidateRepos]));
    expect(preview.job.bytesDownloaded).toBe(0);
    expect(ports.huggingFace.downloadCalls).toHaveLength(0);
  });

  it("REQ-ING-002: linkless X post URL also requires confirmation", async () => {
    seedDeepCoderRepos();
    const postUrl = "https://x.com/agentica/status/1911111111111111111";
    ports.xSyndication.posts.set(postUrl, { text: POST_TEXT, expandedUrls: [] });
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(postUrl);
    expect(preview.job.sourceKind).toBe("x_url");
    expect(preview.job.status).toBe("awaiting_confirmation");
    expect(preview.candidateRepos.length).toBeGreaterThanOrEqual(1);
  });

  it("REQ-ING-002: startDownload before repository confirmation is rejected and nothing is downloaded", async () => {
    seedDeepCoderRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(POST_TEXT);
    await expectDomainError(sys.ingestion.startDownload({ jobId: preview.job.id }), ["CONFIRMATION_REQUIRED", "VALIDATION_ERROR"]);
    expect(ports.huggingFace.downloadCalls).toHaveLength(0);
    expect((await sys.ingestion.getJob(preview.job.id)).status).toBe("awaiting_confirmation");
  });

  it("REQ-ING-002: confirming a repository resolves its ranked candidate preview", async () => {
    seedDeepCoderRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(POST_TEXT);
    const confirmed = await sys.ingestion.confirmRepositorySelection(preview.job.id, "bartowski/agentica-org_DeepCoder-14B-Preview-GGUF");
    expect(confirmed.job.id).toBe(preview.job.id);
    expect(confirmed.resolvedRepoId).toBe("bartowski/agentica-org_DeepCoder-14B-Preview-GGUF");
    expect(confirmed.job.status).not.toBe("awaiting_confirmation");
    expect(confirmed.candidates.length).toBe(2);
    expect(recommended(confirmed).fileName).toContain("Q8_0");
    expect(ports.huggingFace.downloadCalls).toHaveLength(0);
  });
});

/* ========================================================================== */

describe("REQ-ING-003 — Format preference, community GGUF discovery & 65% MemoryBudget fit", () => {
  it("REQ-ING-003: 128 GiB host pre-selects Q8_0 (1.2 x size <= 72.8 GiB) and exposes all other quants", async () => {
    seedQwenRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/Qwen/Qwen3-32B-GGUF");
    const rec = recommended(preview);
    expect(rec.fileName).toBe("Qwen3-32B-Q8_0.gguf");
    expect(rec.format).toBe("gguf");
    expect(rec.fitsTargetEnvelope).toBe(true);
    expect(approxEqual(rec.estimatedRuntimeBytes, 1.2 * g(34.8), 0.001)).toBe(true);

    for (const name of ["Qwen3-32B-Q4_K_M.gguf", "Qwen3-32B-Q5_K_M.gguf", "Qwen3-32B-Q6_K.gguf"]) {
      const c = candidateByFile(preview, name);
      expect(c.recommended).toBe(false);
      expect(c.fitsTargetEnvelope).toBe(true);
    }
    const bf16 = candidateByFile(preview, "Qwen3-32B-BF16.gguf");
    expect(bf16.recommended).toBe(false);
    expect(bf16.fitsTargetEnvelope).toBe(false);
    expect(bf16.fitsAllocatableCeiling).toBe(true);
  });

  it("REQ-ING-003: 64 GiB host (48 GiB ceiling -> 31.2 GiB envelope) pre-selects Q5_K_M instead", async () => {
    seedQwenRepos();
    ports.hostProbe.physicalMemoryBytes = 64 * GiB;
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/Qwen/Qwen3-32B-GGUF");
    expect(recommended(preview).fileName).toBe("Qwen3-32B-Q5_K_M.gguf");
    expect(candidateByFile(preview, "Qwen3-32B-Q6_K.gguf").fitsTargetEnvelope).toBe(false);
    expect(candidateByFile(preview, "Qwen3-32B-Q8_0.gguf")).toMatchObject({ fitsTargetEnvelope: false, fitsAllocatableCeiling: true });
    expect(candidateByFile(preview, "Qwen3-32B-BF16.gguf").fitsAllocatableCeiling).toBe(false);
  });

  it("REQ-ING-003: an unquantized BF16 LLM repo triggers community GGUF discovery and recommends community Q8_0", async () => {
    seedQwenRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/Qwen/Qwen3-32B");
    expect(ports.huggingFace.communityCalls).toContain(QWEN_RAW);
    const rec = recommended(preview);
    expect(rec.fileName).toContain("Q8_0");
    expect(rec.format).toBe("gguf");
    expect(rec.communityConversion).toBe(true);
    expect(rec.repoId).toBe(QWEN_COMMUNITY);
    expect(approxEqual(rec.estimatedRuntimeBytes, 1.2 * g(34), 0.001)).toBe(true);
    for (const quant of ["IQ4_XS", "Q4_K_M", "Q6_K"]) {
      expect(preview.candidates.some((c) => c.fileName.includes(quant) && !c.recommended)).toBe(true);
    }
    const attrs = IngestionLinkResolvedAttrsSchema.parse(telemetryEvents(sys, "ingestion.link.resolved").at(-1)?.attributes);
    expect(attrs.community_gguf_used).toBe(true);
  });

  it("REQ-ING-003: a repo that already ships GGUF does not need community discovery for its recommendation", async () => {
    seedQwenRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/Qwen/Qwen3-32B-GGUF");
    expect(recommended(preview).communityConversion).toBe(false);
  });

  it("REQ-ING-003: text repos prefer GGUF over Safetensors when both exist", async () => {
    ports.huggingFace.addRepo(hfRepo("test/Mixed-8B", [hfFile("model.safetensors", g(16)), hfFile("Mixed-8B-Q8_0.gguf", g(8.5))]));
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/test/Mixed-8B");
    expect(recommended(preview).format).toBe("gguf");
  });

  it("REQ-ING-003: image repos prefer Safetensors and never pre-select pickle (.pt) weights", async () => {
    ports.huggingFace.addRepo(
      hfRepo("black-forest-labs/FLUX.1-dev", [hfFile("flux1-dev.pt", g(22.2)), hfFile("flux1-dev.safetensors", g(22.2))], { pipelineTag: "text-to-image", tags: ["diffusers", "text-to-image"] }),
    );
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/black-forest-labs/FLUX.1-dev");
    const rec = recommended(preview);
    expect(rec.fileName).toBe("flux1-dev.safetensors");
    expect(rec.format).toBe("safetensors");
    expect(preview.candidates.filter((c) => c.format === "pickle").every((c) => !c.recommended)).toBe(true);
  });

  it("REQ-ING-003: every candidate reports estimatedRuntimeBytes = 1.2 x fileSizeBytes", async () => {
    seedQwenRepos();
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/Qwen/Qwen3-32B-GGUF");
    for (const c of preview.candidates) {
      expect(approxEqual(c.estimatedRuntimeBytes, 1.2 * c.fileSizeBytes, 0.001)).toBe(true);
    }
  });
});

/* ========================================================================== */

describe("REQ-ING-004 — Free HF Hub security metadata gate on ingestion preview", () => {
  it("REQ-ING-004: an infected .bin is marked unsafe and never pre-selected; the clean .safetensors sibling is recommended", async () => {
    ports.huggingFace.addRepo(
      hfRepo("acme/Vision-Model-7B", [
        hfFile("pytorch_model.bin", g(14), { securityStatus: "unsafe", securityFindings: ["PickleScan: os.system import detected"] }),
        hfFile("model.safetensors", g(14), { securityStatus: "clean" }),
      ], { pipelineTag: "image-text-to-text" }),
    );
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/acme/Vision-Model-7B");
    const bin = candidateByFile(preview, "pytorch_model.bin");
    expect(bin.securityScanStatus).toBe("unsafe");
    expect(bin.recommended).toBe(false);
    const rec = recommended(preview);
    expect(rec.fileName).toBe("model.safetensors");
    expect(rec.securityScanStatus).toBe("clean");
  });

  it("REQ-ING-004: an unsafe-flagged Q8_0 is skipped and the next best clean quant (Q6_K) is recommended", async () => {
    ports.huggingFace.addRepo(
      hfRepo("test/Unsafe-Q8-14B-GGUF", [
        hfFile("Model-14B-Q8_0.gguf", g(15), { securityStatus: "unsafe", securityFindings: ["ProtectAI: suspicious payload"] }),
        hfFile("Model-14B-Q6_K.gguf", g(12)),
        hfFile("Model-14B-Q4_K_M.gguf", g(9)),
      ]),
    );
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/test/Unsafe-Q8-14B-GGUF");
    expect(candidateByFile(preview, "Model-14B-Q8_0.gguf")).toMatchObject({ securityScanStatus: "unsafe", recommended: false });
    expect(recommended(preview).fileName).toBe("Model-14B-Q6_K.gguf");
  });
});

/* ========================================================================== */

describe("REQ-ING-005 — Pre-flight free disk space enforcement", () => {
  function seedDiskRepo(): void {
    ports.huggingFace.addRepo(hfRepo("test/Disk-20G-GGUF", [hfFile("Disk-Model-14B-Q4_K_M.gguf", 20 * GiB)]));
  }

  it("REQ-ING-005: 25 GiB free < 1.1 x 20 GiB + 10 GiB (32 GiB) rejects the download upfront with INSUFFICIENT_DISK_SPACE", async () => {
    seedDiskRepo();
    ports.hostProbe.freeDiskBytes = 25 * GiB;
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/test/Disk-20G-GGUF");
    const candidate = candidateByFile(preview, "Disk-Model-14B-Q4_K_M.gguf");
    await expectDomainError(sys.ingestion.startDownload({ jobId: preview.job.id, candidateId: candidate.id }), "INSUFFICIENT_DISK_SPACE");
    expect(ports.huggingFace.downloadCalls).toHaveLength(0);
    expect(ports.hostProbe.diskCalls.length).toBeGreaterThanOrEqual(1);
    expect(["downloading", "verifying", "completed"]).not.toContain((await sys.ingestion.getJob(preview.job.id)).status);
  });

  it("REQ-ING-005: just under the threshold (32 GiB - 1 MiB) is rejected", async () => {
    seedDiskRepo();
    ports.hostProbe.freeDiskBytes = 32 * GiB - 1024 * 1024;
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/test/Disk-20G-GGUF");
    await expectDomainError(
      sys.ingestion.startDownload({ jobId: preview.job.id, candidateId: candidateByFile(preview, "Disk-Model-14B-Q4_K_M.gguf").id }),
      "INSUFFICIENT_DISK_SPACE",
    );
  });

  it("REQ-ING-005: just over the threshold (32 GiB + 1 MiB) starts the download, which can then be cancelled", async () => {
    seedDiskRepo();
    ports.hostProbe.freeDiskBytes = 32 * GiB + 1024 * 1024;
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/test/Disk-20G-GGUF");
    const job = await sys.ingestion.startDownload({ jobId: preview.job.id, candidateId: candidateByFile(preview, "Disk-Model-14B-Q4_K_M.gguf").id });
    expect(job.status).toBe("downloading");
    expect(job.totalBytes).toBe(20 * GiB);
    await waitFor(() => ports.huggingFace.downloadCalls.length > 0);
    const cancelled = await sys.ingestion.controlJob(job.id, "cancel");
    expect(cancelled.status).toBe("cancelled");
  });
});

/* ========================================================================== */

describe("REQ-ING-006 — Resumable HTTP Range downloads, verification & handoff", () => {
  const TINY_REPO = "test/TinyLlama-1.1B-GGUF";
  const TINY_FILE = "TinyLlama-1.1B-Q8_0.gguf";
  const TINY_BYTES = ggufValidBytes(64 * 1024);

  function seedTinyRepo(sha256: string | null = sha256Hex(TINY_BYTES), sizeBytes = TINY_BYTES.length): void {
    ports.huggingFace.addRepo(hfRepo(TINY_REPO, [hfFile(TINY_FILE, sizeBytes, { sha256 })]));
    ports.huggingFace.contents.set(TINY_FILE, TINY_BYTES);
  }

  it("REQ-ING-006: pause at 50% then resume continues from the partial offset without re-downloading, verifies and completes", async () => {
    seedTinyRepo();
    const half = TINY_BYTES.length / 2;
    const gate = ports.huggingFace.armGate(half);
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(`https://huggingface.co/${TINY_REPO}`);
    expect(recommended(preview).fileName).toBe(TINY_FILE);

    const started = await sys.ingestion.startDownload({ jobId: preview.job.id });
    expect(started.status).toBe("downloading");
    await gate.reached.promise;

    const paused = await sys.ingestion.controlJob(started.id, "pause");
    expect(paused.status).toBe("paused");
    const pausedJob = await waitFor(async () => {
      const j = await sys.ingestion.getJob(started.id);
      return j.bytesDownloaded === half ? j : undefined;
    });
    expect(pausedJob.status).toBe("paused");

    const resumed = await sys.ingestion.controlJob(started.id, "resume");
    expect(["downloading", "verifying", "completed"]).toContain(resumed.status);
    const done = await waitForStatus(sys, started.id, ["completed", "failed"]);
    expect(done.status, done.errorMessage ?? "").toBe("completed");

    expect(ports.huggingFace.downloadCalls).toHaveLength(2);
    expect(ports.huggingFace.downloadCalls[0]?.resumeFromBytes).toBe(0);
    expect(ports.huggingFace.downloadCalls[1]?.resumeFromBytes).toBe(half);
    expect(ports.huggingFace.bytesServed).toBe(TINY_BYTES.length);

    expect(done.bytesDownloaded).toBe(TINY_BYTES.length);
    expect(done.totalBytes).toBe(TINY_BYTES.length);
    expect(done.destinationPath).not.toBeNull();
    const finalPath = done.destinationPath as string;
    expect(fs.existsSync(finalPath)).toBe(true);
    expect(sha256Hex(fs.readFileSync(finalPath))).toBe(sha256Hex(TINY_BYTES));

    expect(done.resultingModelId).not.toBeNull();
    const model = await sys.inventory.getModelById(done.resultingModelId as string);
    expect(path.basename(model.filePath ?? "")).toBe(TINY_FILE);
    expect(model).toMatchObject({ securityScanStatus: "clean", securityScanTag: "gguf-verified", sha256: sha256Hex(TINY_BYTES) });
  });

  it("REQ-ING-006: job state telemetry traverses downloading -> paused -> downloading -> verifying -> completed", async () => {
    seedTinyRepo();
    const gate = ports.huggingFace.armGate(TINY_BYTES.length / 2);
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(`https://huggingface.co/${TINY_REPO}`);
    const job = await sys.ingestion.startDownload({ jobId: preview.job.id });
    await gate.reached.promise;
    await sys.ingestion.controlJob(job.id, "pause");
    await sys.ingestion.controlJob(job.id, "resume");
    await waitForStatus(sys, job.id, ["completed", "failed"]);

    const statuses = telemetryEvents(sys, "ingestion.job.state_changed")
      .map((e) => IngestionJobStateChangedAttrsSchema.parse(e.attributes))
      .filter((a) => a.job_id === job.id)
      .map((a) => a.status);
    const expectedOrder: IngestionJobStatus[] = ["downloading", "paused", "downloading", "verifying", "completed"];
    let cursor = 0;
    for (const s of statuses) if (s === expectedOrder[cursor]) cursor += 1;
    expect(cursor, `observed: ${statuses.join(" -> ")}`).toBe(expectedOrder.length);
  });

  it("REQ-ING-006: SHA-256 mismatch fails the job, quarantines the temp file and registers no ModelRecord", async () => {
    seedTinyRepo("f".repeat(64));
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(`https://huggingface.co/${TINY_REPO}`);
    const job = await sys.ingestion.startDownload({ jobId: preview.job.id });
    const done = await waitForStatus(sys, job.id, ["completed", "failed"]);
    expect(done.status).toBe("failed");
    expect(done.resultingModelId).toBeNull();
    expect(done.errorMessage).toMatch(/checksum|sha|digest|mismatch/i);
    const snapshot = await sys.inventory.refreshInventory();
    expect(findByFile(snapshot.models, TINY_FILE)).toBeUndefined();
  });

  it("REQ-ING-006: byte-length mismatch against the expected size fails verification", async () => {
    seedTinyRepo(null, TINY_BYTES.length + 4096);
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(`https://huggingface.co/${TINY_REPO}`);
    const job = await sys.ingestion.startDownload({ jobId: preview.job.id });
    const done = await waitForStatus(sys, job.id, ["completed", "failed"]);
    expect(done.status).toBe("failed");
    expect(done.resultingModelId).toBeNull();
  });

  it("REQ-ING-006: completed downloads are scanned locally — a pickle the Hub missed is registered as unsafe", async () => {
    const evil = pickleMaliciousBytes();
    ports.huggingFace.addRepo(hfRepo("test/Evil-Pickle", [hfFile("model.pt", evil.length, { sha256: sha256Hex(evil), securityStatus: "clean" })]));
    ports.huggingFace.contents.set("model.pt", evil);
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput("https://huggingface.co/test/Evil-Pickle");
    const candidate = candidateByFile(preview, "model.pt");
    const job = await sys.ingestion.startDownload({ jobId: preview.job.id, candidateId: candidate.id });
    const done = await waitForStatus(sys, job.id, ["completed", "failed"]);
    expect(done.status).toBe("completed");
    const model = await sys.inventory.getModelById(done.resultingModelId as string);
    expect(model).toMatchObject({ securityScanStatus: "unsafe", securityScanTag: "pickle-unsafe" });
    await expectDomainError(sys.inventory.transitionLifecycle({ modelId: model.id, action: "load" }), "UNSAFE_MODEL_BLOCKED");
  });

  it("REQ-ING-006: cancelling an in-flight download moves the job to cancelled and registers nothing", async () => {
    seedTinyRepo();
    const gate = ports.huggingFace.armGate(TINY_BYTES.length / 2);
    const sys = await boot();
    const preview = await sys.ingestion.resolveInput(`https://huggingface.co/${TINY_REPO}`);
    const job = await sys.ingestion.startDownload({ jobId: preview.job.id });
    await gate.reached.promise;
    const cancelled = await sys.ingestion.controlJob(job.id, "cancel");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.resultingModelId).toBeNull();
    const after = await sys.ingestion.getJob(job.id);
    expect(after.status).toBe("cancelled");
  });

  it("REQ-ING-006: ingestion runs the DeprecationEngine — an older same-family lower quant is flagged", async () => {
    seedTinyRepo();
    const oldPath = path.join(ws.scanDir, "TinyLlama-1.1B-Q4_K_M.gguf");
    fs.writeFileSync(oldPath, ggufValidBytes());
    fs.utimesSync(oldPath, new Date("2024-01-01T00:00:00Z"), new Date("2024-01-01T00:00:00Z"));
    const sys = await boot();
    const old = findByFile((await sys.inventory.refreshInventory()).models, "TinyLlama-1.1B-Q4_K_M.gguf");
    expect(old).toBeDefined();

    const preview = await sys.ingestion.resolveInput(`https://huggingface.co/${TINY_REPO}`);
    const job = await sys.ingestion.startDownload({ jobId: preview.job.id });
    const done = await waitForStatus(sys, job.id, ["completed", "failed"]);
    expect(done.status).toBe("completed");
    const flagged = await sys.inventory.getModelById(old?.id as string);
    expect(flagged.deprecationState).toBe("deprecated");
    expect(flagged.supersededByModelId).toBe(done.resultingModelId);
    expect(fs.existsSync(oldPath)).toBe(true);
  });
});
