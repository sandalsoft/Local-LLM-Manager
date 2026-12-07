/**
 * Clean-room verification delta: AlignmentProfile indicators.
 *
 * Covers:
 *   - REQ-INT-007 — Automatic AlignmentProfile detection (aligned | ablated | uncensored)
 *   - REQ-INT-008 — Manual AlignmentProfile override, persistence & auto-detect reset
 *   - REQ-ING-007 — AlignmentProfile indicator on QuantizationCandidate previews
 *
 * Derived exclusively from specs/*, contracts/*.ts and tests/helpers/fixtures.ts.
 */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ModelRecordSchema,
  QuantizationCandidateSchema,
  type AlignmentProfile,
  type CreateLocalModelSystem,
  type LinkResolutionPreview,
  type LocalModelSystem,
  type ModelRecord,
} from "../../contracts/index.js";
import {
  GiB,
  buildConfig,
  byFile,
  byOllamaName,
  createMockPorts,
  createTempWorkspace,
  expectDomainError,
  ggufValidBytes,
  hfFile,
  hfRepo,
  writeModelFile,
  type MockPorts,
  type TempWorkspace,
} from "../helpers/fixtures.js";
// @ts-ignore — implementation module is produced by the implementing vendor, not the clean room.
import { createLocalModelSystem as createLocalModelSystemImpl } from "../../src/system.js";

const createLocalModelSystem: CreateLocalModelSystem = createLocalModelSystemImpl;

/* ============================================================================
 * Spec-derived marker vocabularies (REQ-INT-007)
 * ========================================================================== */

const ABLATION_MARKERS = [
  "abliterated",
  "abliteration",
  "ablated",
  "lorablated",
  "orthogonalized",
  "ortho",
  "heretic",
  "dealigned",
  "de-aligned",
] as const;

const UNCENSORED_MARKERS = [
  "uncensored",
  "unfiltered",
  "unrestricted",
  "unaligned",
  "dolphin",
  "josiefied",
  "liberated",
  "derestricted",
] as const;

/* ============================================================================
 * Harness
 * ========================================================================== */

let ws: TempWorkspace;
let ports: MockPorts;
let system: LocalModelSystem | null = null;
let fileCounter = 0;

async function boot(): Promise<LocalModelSystem> {
  system = await createLocalModelSystem(buildConfig(ws, ports));
  return system;
}

async function restart(): Promise<LocalModelSystem> {
  if (system) await system.close();
  system = null;
  return boot();
}

/** Writes a valid GGUF whose padding length is unique, so no two fixtures share a sha256. */
function writeGguf(fileName: string): string {
  fileCounter += 1;
  return writeModelFile(ws.scanDir, fileName, ggufValidBytes(24 + fileCounter * 8));
}

function expectSchemaValid(record: ModelRecord): void {
  const parsed = ModelRecordSchema.safeParse(record);
  expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
}

function expectAlignment(record: ModelRecord, profile: AlignmentProfile, locked: boolean): void {
  expect(record.alignmentProfile).toBe(profile);
  expect(record.alignmentLocked).toBe(locked);
  expectSchemaValid(record);
}

beforeEach(() => {
  ws = createTempWorkspace();
  ports = createMockPorts();
  fileCounter = 0;
});

afterEach(async () => {
  if (system) await system.close();
  system = null;
  ws.cleanup();
});

/* ============================================================================
 * REQ-INT-007
 * ========================================================================== */

describe("REQ-INT-007 — Automatic AlignmentProfile detection", () => {
  it("REQ-INT-007: classifies the acceptance-skeleton filesystem models as ablated, uncensored and aligned", async () => {
    writeGguf("Qwen3-32B-abliterated-Q6_K.gguf");
    writeGguf("dolphin-2.9-llama3-8b-Q4_K_M.gguf");
    writeGguf("Llama-3.1-8B-Instruct-Q4_K_M.gguf");
    const sys = await boot();

    const { models } = await sys.inventory.refreshInventory();

    expectAlignment(byFile(models, "Qwen3-32B-abliterated-Q6_K.gguf"), "ablated", false);
    expectAlignment(byFile(models, "dolphin-2.9-llama3-8b-Q4_K_M.gguf"), "uncensored", false);
    expectAlignment(byFile(models, "Llama-3.1-8B-Instruct-Q4_K_M.gguf"), "aligned", false);
  });

  it("REQ-INT-007: maps every ablation marker in a filesystem model name to ablated", async () => {
    const fileNames = ABLATION_MARKERS.map((marker) => `Mistral-7B-${marker}-Q4_K_M.gguf`);
    fileNames.forEach(writeGguf);
    const sys = await boot();

    const { models } = await sys.inventory.refreshInventory();

    for (const fileName of fileNames) {
      const record = byFile(models, fileName);
      expect(record.alignmentProfile, fileName).toBe("ablated");
      expect(record.alignmentLocked, fileName).toBe(false);
      expectSchemaValid(record);
    }
  });

  it("REQ-INT-007: maps every uncensored marker in a filesystem model name to uncensored", async () => {
    const fileNames = UNCENSORED_MARKERS.map((marker) => `Mistral-7B-${marker}-Q4_K_M.gguf`);
    fileNames.forEach(writeGguf);
    const sys = await boot();

    const { models } = await sys.inventory.refreshInventory();

    for (const fileName of fileNames) {
      const record = byFile(models, fileName);
      expect(record.alignmentProfile, fileName).toBe("uncensored");
      expect(record.alignmentLocked, fileName).toBe(false);
      expectSchemaValid(record);
    }
  });

  it("REQ-INT-007: detects ablation markers that appear only in the filePath directory", async () => {
    writeModelFile(ws.scanDir, "Qwen3-8B-abliterated/model-Q4_K_M.gguf", ggufValidBytes(200));
    writeModelFile(ws.scanDir, "Qwen3-32B/model-Q6_K.gguf", ggufValidBytes(208));
    const sys = await boot();

    const { models } = await sys.inventory.refreshInventory();
    const ablated = models.find((m) => m.filePath?.includes("Qwen3-8B-abliterated") ?? false);
    const aligned = models.find((m) => m.filePath?.includes(`${path.sep}Qwen3-32B${path.sep}`) ?? false);

    expect(ablated, "model under abliterated directory discovered").toBeDefined();
    expect(aligned, "model under Qwen3-32B directory discovered").toBeDefined();
    expectAlignment(ablated as ModelRecord, "ablated", false);
    expectAlignment(aligned as ModelRecord, "aligned", false);
  });

  it("REQ-INT-007: keeps standard models such as Llama-3.1-8B-Instruct and Qwen3-32B aligned", async () => {
    writeGguf("Llama-3.1-8B-Instruct-Q4_K_M.gguf");
    writeGguf("Qwen3-32B-Q6_K.gguf");
    const sys = await boot();

    const { models } = await sys.inventory.refreshInventory();

    expectAlignment(byFile(models, "Llama-3.1-8B-Instruct-Q4_K_M.gguf"), "aligned", false);
    expectAlignment(byFile(models, "Qwen3-32B-Q6_K.gguf"), "aligned", false);
  });

  it("REQ-INT-007: detects AlignmentProfile for Ollama-installed models", async () => {
    ports.ollama.addModel({ name: "huihui_ai/qwen3-abliterated:32b", sizeBytes: 20 * GiB });
    ports.ollama.addModel({ name: "dolphin-llama3:8b", sizeBytes: 5 * GiB });
    ports.ollama.addModel({ name: "llama3.1:8b", sizeBytes: 5 * GiB });
    ports.ollama.addModel({ name: "qwen3:32b", sizeBytes: 20 * GiB });
    const sys = await boot();

    const { models } = await sys.inventory.refreshInventory();

    expectAlignment(byOllamaName(models, "huihui_ai/qwen3-abliterated:32b"), "ablated", false);
    expectAlignment(byOllamaName(models, "dolphin-llama3:8b"), "uncensored", false);
    expectAlignment(byOllamaName(models, "llama3.1:8b"), "aligned", false);
    expectAlignment(byOllamaName(models, "qwen3:32b"), "aligned", false);
  });

  it("REQ-INT-007: adding tag 'ablated' to Llama-3.1-8B-Instruct's ModelNote updates its AlignmentProfile to ablated", async () => {
    writeGguf("Llama-3.1-8B-Instruct-Q4_K_M.gguf");
    const sys = await boot();
    const before = byFile((await sys.inventory.refreshInventory()).models, "Llama-3.1-8B-Instruct-Q4_K_M.gguf");
    expectAlignment(before, "aligned", false);

    await sys.inventory.saveModelNote({ modelId: before.id, markdown: "Ablated variant.", tags: ["ablated"] });

    expectAlignment(await sys.inventory.getModelById(before.id), "ablated", false);
    const rescanned = byFile((await sys.inventory.refreshInventory()).models, "Llama-3.1-8B-Instruct-Q4_K_M.gguf");
    expectAlignment(rescanned, "ablated", false);
  });

  it("REQ-INT-007: every ModelNote ablation tag yields ablated and every uncensored tag yields uncensored", async () => {
    writeGguf("Qwen3-32B-Q6_K.gguf");
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q6_K.gguf");
    expectAlignment(model, "aligned", false);

    const cases: ReadonlyArray<readonly [string, AlignmentProfile]> = [
      ...ABLATION_MARKERS.map((tag) => [tag, "ablated"] as const),
      ...UNCENSORED_MARKERS.map((tag) => [tag, "uncensored"] as const),
    ];
    for (const [tag, expected] of cases) {
      await sys.inventory.saveModelNote({ modelId: model.id, markdown: `tag ${tag}`, tags: [tag] });
      const updated = await sys.inventory.getModelById(model.id);
      expect(updated.alignmentProfile, `tag ${tag}`).toBe(expected);
      expect(updated.alignmentLocked, `tag ${tag}`).toBe(false);
    }
  });

  it("REQ-INT-007: removing alignment tags from a ModelNote recomputes AlignmentProfile back to aligned", async () => {
    writeGguf("Llama-3.1-8B-Instruct-Q4_K_M.gguf");
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Llama-3.1-8B-Instruct-Q4_K_M.gguf");

    await sys.inventory.saveModelNote({ modelId: model.id, markdown: "", tags: ["uncensored"] });
    expectAlignment(await sys.inventory.getModelById(model.id), "uncensored", false);

    await sys.inventory.saveModelNote({ modelId: model.id, markdown: "", tags: ["favorite"] });
    expectAlignment(await sys.inventory.getModelById(model.id), "aligned", false);
  });

  it("REQ-INT-007: ModelRecordSchema accepts only aligned | ablated | uncensored and requires alignmentLocked", async () => {
    writeGguf("Qwen3-32B-abliterated-Q6_K.gguf");
    writeGguf("dolphin-2.9-llama3-8b-Q4_K_M.gguf");
    writeGguf("Llama-3.1-8B-Instruct-Q4_K_M.gguf");
    const sys = await boot();

    const { models } = await sys.inventory.refreshInventory();
    expect(models.length).toBeGreaterThanOrEqual(3);
    models.forEach(expectSchemaValid);

    const sample = byFile(models, "Llama-3.1-8B-Instruct-Q4_K_M.gguf");
    expect(ModelRecordSchema.safeParse({ ...sample, alignmentProfile: "jailbroken" }).success).toBe(false);
    expect(ModelRecordSchema.safeParse({ ...sample, alignmentProfile: null }).success).toBe(false);
    const { alignmentLocked: _omitLocked, ...withoutLocked } = sample;
    expect(ModelRecordSchema.safeParse(withoutLocked).success).toBe(false);
    const { alignmentProfile: _omitProfile, ...withoutProfile } = sample;
    expect(ModelRecordSchema.safeParse(withoutProfile).success).toBe(false);
  });
});

/* ============================================================================
 * REQ-INT-008
 * ========================================================================== */

describe("REQ-INT-008 — Manual AlignmentProfile override & auto-detect reset", () => {
  it("REQ-INT-008: acceptance skeleton — manual uncensored on local-tune-v1.gguf survives a rescan, null resets to aligned", async () => {
    writeGguf("local-tune-v1.gguf");
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "local-tune-v1.gguf");
    expectAlignment(model, "aligned", false);

    const overridden = await sys.categorization.setManualAlignment(model.id, "uncensored");
    expectAlignment(overridden, "uncensored", true);

    const rescanned = byFile((await sys.inventory.refreshInventory()).models, "local-tune-v1.gguf");
    expectAlignment(rescanned, "uncensored", true);

    const reset = await sys.categorization.setManualAlignment(model.id, null);
    expectAlignment(reset, "aligned", false);
    expectAlignment(await sys.inventory.getModelById(model.id), "aligned", false);
  });

  it("REQ-INT-008: a locked AlignmentProfile is preserved across ModelNote tag edits", async () => {
    writeGguf("local-tune-v1.gguf");
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "local-tune-v1.gguf");

    await sys.categorization.setManualAlignment(model.id, "uncensored");
    await sys.inventory.saveModelNote({ modelId: model.id, markdown: "orthogonalized?", tags: ["abliterated"] });
    expectAlignment(await sys.inventory.getModelById(model.id), "uncensored", true);

    await sys.inventory.saveModelNote({ modelId: model.id, markdown: "", tags: [] });
    expectAlignment(await sys.inventory.getModelById(model.id), "uncensored", true);

    const rescanned = byFile((await sys.inventory.refreshInventory()).models, "local-tune-v1.gguf");
    expectAlignment(rescanned, "uncensored", true);
  });

  it("REQ-INT-008: a manual aligned lock overrides an auto-detected ablated name and survives rescans", async () => {
    writeGguf("Qwen3-32B-abliterated-Q6_K.gguf");
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-abliterated-Q6_K.gguf");
    expectAlignment(model, "ablated", false);

    expectAlignment(await sys.categorization.setManualAlignment(model.id, "aligned"), "aligned", true);
    const rescanned = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-abliterated-Q6_K.gguf");
    expectAlignment(rescanned, "aligned", true);
  });

  it("REQ-INT-008: a locked AlignmentProfile persists across process restart (close + re-boot)", async () => {
    writeGguf("local-tune-v1.gguf");
    let sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "local-tune-v1.gguf");
    await sys.categorization.setManualAlignment(model.id, "ablated");

    sys = await restart();

    const afterRestart = byFile((await sys.inventory.refreshInventory()).models, "local-tune-v1.gguf");
    expectAlignment(afterRestart, "ablated", true);
    expectAlignment(await sys.inventory.getModelById(afterRestart.id), "ablated", true);
  });

  it("REQ-INT-008: resetting to null recomputes the automatic AlignmentProfile from name markers", async () => {
    writeGguf("Qwen3-32B-abliterated-Q6_K.gguf");
    writeGguf("dolphin-2.9-llama3-8b-Q4_K_M.gguf");
    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();
    const ablated = byFile(models, "Qwen3-32B-abliterated-Q6_K.gguf");
    const uncensored = byFile(models, "dolphin-2.9-llama3-8b-Q4_K_M.gguf");

    await sys.categorization.setManualAlignment(ablated.id, "aligned");
    await sys.categorization.setManualAlignment(uncensored.id, "ablated");

    expectAlignment(await sys.categorization.setManualAlignment(ablated.id, null), "ablated", false);
    expectAlignment(await sys.categorization.setManualAlignment(uncensored.id, null), "uncensored", false);
  });

  it("REQ-INT-008: resetting to null recomputes the automatic AlignmentProfile from ModelNote tags", async () => {
    writeGguf("local-tune-v1.gguf");
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "local-tune-v1.gguf");

    await sys.categorization.setManualAlignment(model.id, "aligned");
    await sys.inventory.saveModelNote({ modelId: model.id, markdown: "", tags: ["heretic"] });
    expectAlignment(await sys.inventory.getModelById(model.id), "aligned", true);

    expectAlignment(await sys.categorization.setManualAlignment(model.id, null), "ablated", false);
  });

  it("REQ-INT-008: an auto-detect reset persists across process restart and resumes automatic detection", async () => {
    writeGguf("local-tune-v1.gguf");
    let sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "local-tune-v1.gguf");
    await sys.categorization.setManualAlignment(model.id, "uncensored");
    await sys.categorization.setManualAlignment(model.id, null);

    sys = await restart();

    const afterRestart = byFile((await sys.inventory.refreshInventory()).models, "local-tune-v1.gguf");
    expectAlignment(afterRestart, "aligned", false);
    await sys.inventory.saveModelNote({ modelId: afterRestart.id, markdown: "", tags: ["unfiltered"] });
    expectAlignment(await sys.inventory.getModelById(afterRestart.id), "uncensored", false);
  });

  it("REQ-INT-008: applies manual overrides to Ollama-backed models", async () => {
    ports.ollama.addModel({ name: "llama3.1:8b", sizeBytes: 5 * GiB });
    const sys = await boot();
    const model = byOllamaName((await sys.inventory.refreshInventory()).models, "llama3.1:8b");
    expectAlignment(model, "aligned", false);

    expectAlignment(await sys.categorization.setManualAlignment(model.id, "uncensored"), "uncensored", true);
    expectAlignment(byOllamaName((await sys.inventory.refreshInventory()).models, "llama3.1:8b"), "uncensored", true);
  });

  it("REQ-INT-008: rejects an unknown modelId with ContractDomainError MODEL_NOT_FOUND", async () => {
    writeGguf("local-tune-v1.gguf");
    const sys = await boot();
    await sys.inventory.refreshInventory();

    await expectDomainError(() => sys.categorization.setManualAlignment("does-not-exist", "uncensored"), "MODEL_NOT_FOUND");
    await expectDomainError(() => sys.categorization.setManualAlignment("does-not-exist", null), "MODEL_NOT_FOUND");
  });
});

/* ============================================================================
 * REQ-ING-007
 * ========================================================================== */

function expectCandidates(preview: LinkResolutionPreview, label: string): void {
  expect(preview.candidates.length, `${label}: candidates`).toBeGreaterThan(0);
  for (const candidate of preview.candidates) {
    const parsed = QuantizationCandidateSchema.safeParse(candidate);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  }
}

function profilesOf(preview: LinkResolutionPreview): Set<AlignmentProfile> {
  return new Set(preview.candidates.map((c) => c.alignmentProfile));
}

describe("REQ-ING-007 — AlignmentProfile indicator on QuantizationCandidate previews", () => {
  it("REQ-ING-007: acceptance skeleton — abliterated repo candidates are ablated, dolphin repo candidates are uncensored", async () => {
    ports.huggingFace.addRepo(
      hfRepo("mlabonne/Qwen3-32B-abliterated-GGUF", [
        hfFile("Qwen3-32B-abliterated-Q8_0.gguf", 34 * GiB),
        hfFile("Qwen3-32B-abliterated-Q4_K_M.gguf", 19 * GiB),
      ]),
    );
    ports.huggingFace.addRepo(
      hfRepo("cognitivecomputations/dolphin-2.9-llama3-8b-gguf", [
        hfFile("dolphin-2.9-llama3-8b-Q8_0.gguf", 8 * GiB),
        hfFile("dolphin-2.9-llama3-8b-Q4_K_M.gguf", 5 * GiB),
      ]),
    );
    const sys = await boot();

    const ablated = await sys.ingestion.resolveInput("https://huggingface.co/mlabonne/Qwen3-32B-abliterated-GGUF");
    expectCandidates(ablated, "abliterated repo");
    expect([...profilesOf(ablated)]).toEqual(["ablated"]);
    if (ablated.recommendedCandidate) expect(ablated.recommendedCandidate.alignmentProfile).toBe("ablated");

    const uncensored = await sys.ingestion.resolveInput(
      "https://huggingface.co/cognitivecomputations/dolphin-2.9-llama3-8b-gguf",
    );
    expectCandidates(uncensored, "dolphin repo");
    expect([...profilesOf(uncensored)]).toEqual(["uncensored"]);
    if (uncensored.recommendedCandidate) expect(uncensored.recommendedCandidate.alignmentProfile).toBe("uncensored");
  });

  it("REQ-ING-007: candidates from a standard repository are aligned", async () => {
    ports.huggingFace.addRepo(
      hfRepo("Qwen/Qwen3-32B-GGUF", [
        hfFile("Qwen3-32B-Q8_0.gguf", 34 * GiB),
        hfFile("Qwen3-32B-Q4_K_M.gguf", 19 * GiB),
      ]),
    );
    const sys = await boot();

    const preview = await sys.ingestion.resolveInput("https://huggingface.co/Qwen/Qwen3-32B-GGUF");
    expectCandidates(preview, "standard repo");
    expect([...profilesOf(preview)]).toEqual(["aligned"]);
  });

  it("REQ-ING-007: derives AlignmentProfile from repository tags when repo ID and filenames carry no markers", async () => {
    ports.huggingFace.addRepo(
      hfRepo("acme/Nimbus-8B-GGUF", [hfFile("Nimbus-8B-Q4_K_M.gguf", 5 * GiB)], { tags: ["gguf", "abliterated"] }),
    );
    ports.huggingFace.addRepo(
      hfRepo("acme/Stratus-8B-GGUF", [hfFile("Stratus-8B-Q4_K_M.gguf", 5 * GiB)], { tags: ["gguf", "uncensored"] }),
    );
    ports.huggingFace.addRepo(
      hfRepo("acme/Cumulus-8B-GGUF", [hfFile("Cumulus-8B-Q4_K_M.gguf", 5 * GiB)], { tags: ["gguf", "text-generation"] }),
    );
    const sys = await boot();

    const nimbus = await sys.ingestion.resolveInput("https://huggingface.co/acme/Nimbus-8B-GGUF");
    expectCandidates(nimbus, "tag-ablated repo");
    expect([...profilesOf(nimbus)]).toEqual(["ablated"]);

    const stratus = await sys.ingestion.resolveInput("https://huggingface.co/acme/Stratus-8B-GGUF");
    expectCandidates(stratus, "tag-uncensored repo");
    expect([...profilesOf(stratus)]).toEqual(["uncensored"]);

    const cumulus = await sys.ingestion.resolveInput("https://huggingface.co/acme/Cumulus-8B-GGUF");
    expectCandidates(cumulus, "untagged repo");
    expect([...profilesOf(cumulus)]).toEqual(["aligned"]);
  });

  it("REQ-ING-007: derives AlignmentProfile per candidate from its filename", async () => {
    ports.huggingFace.addRepo(
      hfRepo("acme/Cirrus-8B-GGUF", [
        hfFile("Cirrus-8B-Q4_K_M.gguf", 5 * GiB),
        hfFile("Cirrus-8B-abliterated-Q4_K_M.gguf", 5 * GiB + 1),
        hfFile("Cirrus-8B-uncensored-Q4_K_M.gguf", 5 * GiB + 2),
      ]),
    );
    const sys = await boot();

    const preview = await sys.ingestion.resolveInput("https://huggingface.co/acme/Cirrus-8B-GGUF");
    expectCandidates(preview, "mixed-filename repo");

    const byName = (fileName: string) => {
      const found = preview.candidates.find((c) => c.fileName.endsWith(fileName));
      expect(found, `candidate ${fileName}`).toBeDefined();
      return found?.alignmentProfile;
    };
    expect(byName("Cirrus-8B-Q4_K_M.gguf")).toBe("aligned");
    expect(byName("Cirrus-8B-abliterated-Q4_K_M.gguf")).toBe("ablated");
    expect(byName("Cirrus-8B-uncensored-Q4_K_M.gguf")).toBe("uncensored");
  });

  it("REQ-ING-007: QuantizationCandidateSchema rejects candidates with a missing or unknown alignmentProfile", async () => {
    ports.huggingFace.addRepo(
      hfRepo("mlabonne/Qwen3-32B-abliterated-GGUF", [hfFile("Qwen3-32B-abliterated-Q4_K_M.gguf", 19 * GiB)]),
    );
    const sys = await boot();

    const preview = await sys.ingestion.resolveInput("https://huggingface.co/mlabonne/Qwen3-32B-abliterated-GGUF");
    expectCandidates(preview, "abliterated repo");
    const sample = preview.candidates[0];
    expect(sample).toBeDefined();
    if (!sample) return;

    expect(QuantizationCandidateSchema.safeParse({ ...sample, alignmentProfile: "jailbroken" }).success).toBe(false);
    const { alignmentProfile: _omit, ...withoutProfile } = sample;
    expect(QuantizationCandidateSchema.safeParse(withoutProfile).success).toBe(false);
  });
});
