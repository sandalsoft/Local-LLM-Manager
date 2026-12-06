/**
 * Capability: intelligence_and_deprecation (REQ-INT-001 .. REQ-INT-006)
 * Spec: specs/03_business_logic/intelligence_and_deprecation.ears.md
 */
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IntelligenceClassifyCompletedAttrsSchema,
  IntelligenceDeprecationEvaluatedAttrsSchema,
  type CreateLocalModelSystem,
  type LocalModelSystem,
  type ModelCategory,
  type SystemConfig,
} from "../../contracts/index.js";
// @ts-ignore TS2307 until Stage 7: types/system-entry.d.ts declares a relative ambient module name (TS2436), so this import cannot resolve before src/system.ts exists. The binding is re-typed against the contract below.
import { createLocalModelSystem as createLocalModelSystemImpl } from "../../src/system.js";
import {
  GiB,
  buildConfig,
  byFile,
  byOllamaName,
  createMockPorts,
  createTempWorkspace,
  expectDomainError,
  findByFile,
  ggufValidBytes,
  safetensorsValidBytes,
  telemetryEvents,
  writeModelFile,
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

async function restart(): Promise<LocalModelSystem> {
  await system?.close();
  system = undefined;
  return boot();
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

function artifact(fileName: string): Buffer {
  return fileName.endsWith(".safetensors") ? safetensorsValidBytes() : ggufValidBytes();
}

const OLD = new Date("2024-01-15T00:00:00Z");
const NEW = new Date("2025-06-15T00:00:00Z");

/* ========================================================================== */

describe("REQ-INT-001 — Deterministic first-pass ModelCategory classification", () => {
  it.each<[string, ModelCategory]>([
    ["Qwen2.5-Coder-32B-Instruct-Q6_K.gguf", "coding"],
    ["flux1-dev.safetensors", "image_generation"],
    ["wan2.1-t2v-14b.safetensors", "video_generation"],
  ])("REQ-INT-001: %s is classified as %s within 50ms with confidence >= 0.80 via heuristic", async (fileName, expected) => {
    writeModelFile(ws.scanDir, fileName, artifact(fileName));
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, fileName);

    await sys.categorization.classifyModel(model.id); // warm-up
    const t0 = performance.now();
    const result = await sys.categorization.classifyModel(model.id);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(50);
    expect(result.category).toBe(expected);
    expect(result.confidence).toBeGreaterThanOrEqual(0.8);
    expect(result.confidence).toBeLessThanOrEqual(1);
    expect(result.source).toBe("heuristic");
    expect(result.estimatedCloudCostUsd).toBe(0);
    expect(ports.llmClassifier.calls).toHaveLength(0);
    expect((await sys.inventory.getModelById(model.id)).category).toBe(expected);
  });

  it("REQ-INT-001: discovery auto-classifies newly found models without an explicit classify call", async () => {
    writeModelFile(ws.scanDir, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf", ggufValidBytes());
    writeModelFile(ws.scanDir, "flux1-dev.safetensors", safetensorsValidBytes());
    writeModelFile(ws.scanDir, "wan2.1-t2v-14b.safetensors", safetensorsValidBytes());
    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();
    expect(byFile(models, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf").category).toBe("coding");
    expect(byFile(models, "flux1-dev.safetensors").category).toBe("image_generation");
    expect(byFile(models, "wan2.1-t2v-14b.safetensors").category).toBe("video_generation");
  });

  it("REQ-INT-001 / METRIC-CAT-001: canonical fixture set is classified with >= 90% accuracy", async () => {
    const fixtures: ReadonlyArray<readonly [string, ModelCategory]> = [
      ["Llama-3.1-8B-Instruct-Q4_K_M.gguf", "general_purpose"],
      ["Mistral-7B-Instruct-v0.3-Q4_K_M.gguf", "general_purpose"],
      ["gemma-2-9b-it-Q6_K.gguf", "general_purpose"],
      ["Qwen2.5-Coder-7B-Instruct-Q8_0.gguf", "coding"],
      ["deepseek-coder-6.7b-instruct.Q5_K_M.gguf", "coding"],
      ["starcoder2-15b-Q4_K_M.gguf", "coding"],
      ["DeepSeek-R1-Distill-Qwen-14B-Q4_K_M.gguf", "reasoning"],
      ["QwQ-32B-Q4_K_M.gguf", "reasoning"],
      ["llava-v1.6-mistral-7b.Q4_K_M.gguf", "vision"],
      ["Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf", "vision"],
      ["sd_xl_base_1.0.safetensors", "image_generation"],
      ["flux1-schnell.safetensors", "image_generation"],
      ["wan2.1-i2v-14b-480p.safetensors", "video_generation"],
      ["hunyuan_video_720_fp8.safetensors", "video_generation"],
      ["ltx-video-2b-v0.9.safetensors", "video_generation"],
      ["whisper-large-v3-turbo.safetensors", "audio"],
      ["bark-tts-small.safetensors", "audio"],
      ["nomic-embed-text-v1.5.Q8_0.gguf", "embedding"],
      ["bge-large-en-v1.5-f16.gguf", "embedding"],
      ["mxbai-embed-large-v1-f16.gguf", "embedding"],
    ];
    for (const [fileName] of fixtures) writeModelFile(ws.scanDir, fileName, artifact(fileName));
    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();

    let correct = 0;
    const misses: string[] = [];
    for (const [fileName, expected] of fixtures) {
      const result = await sys.categorization.classifyModel(byFile(models, fileName).id);
      expect(result.confidence).toBeGreaterThanOrEqual(0);
      expect(result.confidence).toBeLessThanOrEqual(1);
      if (result.category === expected) correct += 1;
      else misses.push(`${fileName}: expected ${expected}, got ${result.category}`);
    }
    expect(correct / fixtures.length, misses.join("\n")).toBeGreaterThanOrEqual(0.9);
  });

  it("REQ-INT-001: ollama models are classified from tag metadata (qwen2.5-coder:32b -> coding)", async () => {
    ports.ollama.addModel({ name: "qwen2.5-coder:32b", sizeBytes: 19 * GiB, family: "qwen2", parameterSize: "32.8B", quantizationLevel: "Q4_K_M" });
    const sys = await boot();
    const model = byOllamaName((await sys.inventory.refreshInventory()).models, "qwen2.5-coder:32b");
    const result = await sys.categorization.classifyModel(model.id);
    expect(result.category).toBe("coding");
    expect(result.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it("REQ-INT-001: classification emits intelligence.classify.completed telemetry", async () => {
    writeModelFile(ws.scanDir, "flux1-dev.safetensors", safetensorsValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "flux1-dev.safetensors");
    await sys.categorization.classifyModel(model.id);
    const attrs = telemetryEvents(sys, "intelligence.classify.completed")
      .map((e) => IntelligenceClassifyCompletedAttrsSchema.parse(e.attributes))
      .filter((a) => a.model_id === model.id)
      .at(-1);
    expect(attrs).toMatchObject({ assigned_category: "image_generation", source: "heuristic", estimated_cloud_cost_usd: 0 });
  });

  it("REQ-INT-001: classifying an unknown model ID fails with MODEL_NOT_FOUND", async () => {
    const sys = await boot();
    await expectDomainError(sys.categorization.classifyModel("missing-model"), "MODEL_NOT_FOUND");
  });
});

/* ========================================================================== */

describe("REQ-INT-002 — Low-confidence LLM fallback within privacy & cost bounds", () => {
  const SECRET_NOTE = "PRIVATE-NOTE-7f3a do not leak my client list";

  async function bootAmbiguous() {
    writeModelFile(ws.scanDir, "custom-exp-v2.gguf", ggufValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "custom-exp-v2.gguf");
    await sys.inventory.saveModelNote({ modelId: model.id, markdown: SECRET_NOTE, tags: ["secret-tag-91"] });
    ports.llmClassifier.calls.length = 0;
    return { sys, model };
  }

  it("REQ-INT-002: unreachable LLM endpoint -> defaults to general_purpose via default_fallback within 3000ms", async () => {
    ports.llmClassifier.mode = { kind: "unreachable" };
    const { sys, model } = await bootAmbiguous();
    const t0 = performance.now();
    const result = await sys.categorization.classifyModel(model.id);
    expect(performance.now() - t0).toBeLessThanOrEqual(3000);
    expect(result).toMatchObject({ category: "general_purpose", source: "default_fallback" });
    expect(result.estimatedCloudCostUsd).toBe(0);
    expect((await sys.inventory.getModelById(model.id)).category).toBe("general_purpose");
  });

  it("REQ-INT-002: a hung LLM endpoint is abandoned after <= 3000ms and defaults to general_purpose", async () => {
    ports.llmClassifier.mode = { kind: "hang" };
    const { sys, model } = await bootAmbiguous();
    const t0 = performance.now();
    const result = await sys.categorization.classifyModel(model.id);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(3500);
    expect(result).toMatchObject({ category: "general_purpose", source: "default_fallback" });
    expect(ports.llmClassifier.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("REQ-INT-002: a responsive local LLM result is adopted for low-confidence models", async () => {
    ports.llmClassifier.mode = { kind: "respond", category: "reasoning", confidence: 0.88, source: "local_llm", estimatedCloudCostUsd: 0 };
    const { sys, model } = await bootAmbiguous();
    const result = await sys.categorization.classifyModel(model.id);
    expect(result).toMatchObject({ category: "reasoning", source: "local_llm" });
    expect((await sys.inventory.getModelById(model.id)).category).toBe("reasoning");
  });

  it("REQ-INT-002: only public metadata is transmitted — zero user notes, note tags or chat transcripts", async () => {
    ports.llmClassifier.mode = { kind: "respond", category: "general_purpose", confidence: 0.9, source: "cloud_fallback", estimatedCloudCostUsd: 0.001 };
    const { sys, model } = await bootAmbiguous();
    await sys.categorization.classifyModel(model.id);
    expect(ports.llmClassifier.calls.length).toBeGreaterThanOrEqual(1);
    for (const call of ports.llmClassifier.calls) {
      expect(Object.keys(call).sort()).toEqual(["family", "format", "name", "tags"]);
      const serialized = JSON.stringify(call);
      expect(serialized).not.toContain("PRIVATE-NOTE-7f3a");
      expect(serialized).not.toContain("secret-tag-91");
    }
  });

  it("REQ-INT-002: cloud fallback cost per action never exceeds $0.02 and is reported", async () => {
    ports.llmClassifier.mode = { kind: "respond", category: "coding", confidence: 0.9, source: "cloud_fallback", estimatedCloudCostUsd: 0.004 };
    const { sys, model } = await bootAmbiguous();
    const result = await sys.categorization.classifyModel(model.id);
    expect(result.source).toBe("cloud_fallback");
    expect(result.estimatedCloudCostUsd).toBeGreaterThan(0);
    expect(result.estimatedCloudCostUsd).toBeLessThanOrEqual(0.02);
  });

  it("REQ-INT-002 / CONST-COST-001: monthly cloud budget circuit breaker caps cumulative cloud spend", async () => {
    ports.llmClassifier.mode = { kind: "respond", category: "coding", confidence: 0.9, source: "cloud_fallback", estimatedCloudCostUsd: 0.02 };
    for (const name of ["exp-alpha.gguf", "exp-beta.gguf", "exp-gamma.gguf", "exp-delta.gguf"]) {
      writeModelFile(ws.scanDir, name, ggufValidBytes());
    }
    const sys = await boot({ monthlyCloudBudgetUsd: 0.03 });
    const { models } = await sys.inventory.refreshInventory();
    let spend = 0;
    for (const name of ["exp-alpha.gguf", "exp-beta.gguf", "exp-gamma.gguf", "exp-delta.gguf"]) {
      const result = await sys.categorization.classifyModel(byFile(models, name).id);
      spend += result.estimatedCloudCostUsd;
      expect(["cloud_fallback", "default_fallback", "local_llm", "heuristic"]).toContain(result.source);
    }
    const telemetrySpend = telemetryEvents(sys, "intelligence.classify.completed")
      .map((e) => IntelligenceClassifyCompletedAttrsSchema.parse(e.attributes))
      .reduce((sum, a) => sum + a.estimated_cloud_cost_usd, 0);
    expect(spend).toBeLessThanOrEqual(0.03 + 1e-9);
    expect(telemetrySpend).toBeLessThanOrEqual(0.03 + 1e-9);
  });

  it("REQ-INT-002: high-confidence heuristic results never invoke the LLM", async () => {
    ports.llmClassifier.mode = { kind: "respond", category: "audio", confidence: 0.99, source: "local_llm", estimatedCloudCostUsd: 0 };
    writeModelFile(ws.scanDir, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf", ggufValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf");
    const result = await sys.categorization.classifyModel(model.id);
    expect(result.category).toBe("coding");
    expect(ports.llmClassifier.calls).toHaveLength(0);
  });
});

/* ========================================================================== */

describe("REQ-INT-003 — Manual ModelCategory override lock", () => {
  it("REQ-INT-003: manual assignment sets categoryLocked and survives rescans, reclassification and restarts", async () => {
    ports.llmClassifier.mode = { kind: "respond", category: "audio", confidence: 0.95, source: "local_llm", estimatedCloudCostUsd: 0 };
    writeModelFile(ws.scanDir, "custom-exp-v2.gguf", ggufValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "custom-exp-v2.gguf");

    const locked = await sys.categorization.setManualCategory(model.id, "reasoning");
    expect(locked).toMatchObject({ category: "reasoning", categoryLocked: true });

    ports.llmClassifier.calls.length = 0;
    await sys.inventory.refreshInventory();
    const reclassified = await sys.categorization.classifyModel(model.id);
    expect(reclassified).toMatchObject({ category: "reasoning", source: "manual_override" });
    expect(ports.llmClassifier.calls).toHaveLength(0);

    const sys2 = await restart();
    const after = byFile((await sys2.inventory.refreshInventory()).models, "custom-exp-v2.gguf");
    expect(after).toMatchObject({ category: "reasoning", categoryLocked: true });
  });

  it("REQ-INT-003: a manual lock overrides a high-confidence heuristic and survives file modification on disk", async () => {
    writeModelFile(ws.scanDir, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf");
    await sys.categorization.setManualCategory(model.id, "general_purpose");

    writeModelFile(ws.scanDir, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf", ggufValidBytes(64), NEW);
    const after = byFile((await sys.inventory.refreshInventory()).models, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf");
    expect(after).toMatchObject({ category: "general_purpose", categoryLocked: true });
  });

  it("REQ-INT-003: setManualCategory on an unknown model fails with MODEL_NOT_FOUND", async () => {
    const sys = await boot();
    await expectDomainError(sys.categorization.setManualCategory("missing", "coding"), "MODEL_NOT_FOUND");
  });
});

/* ========================================================================== */

describe("REQ-INT-004 — Automatic same-family deprecation flagging", () => {
  it("REQ-INT-004: Qwen3.5-32B-Q6_K supersedes Qwen3-32B-Q4_K_M with a DeprecationReview while weights stay on disk", async () => {
    const oldPath = writeModelFile(ws.scanDir, "Qwen3-32B-Q4_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const old = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q4_K_M.gguf");
    expect(old.deprecationState).toBe("active");

    writeModelFile(ws.scanDir, "Qwen3.5-32B-Q6_K.gguf", ggufValidBytes(), NEW);
    const fresh = byFile((await sys.inventory.refreshInventory()).models, "Qwen3.5-32B-Q6_K.gguf");
    await sys.deprecation.evaluateDeprecations(fresh.id);

    const flagged = await sys.inventory.getModelById(old.id);
    expect(flagged.deprecationState).toBe("deprecated");
    expect(flagged.supersededByModelId).toBe(fresh.id);
    expect(flagged.deprecationReview).not.toBeNull();
    expect(flagged.deprecationReview).toMatchObject({
      supersededModelId: old.id,
      supersededByModelId: fresh.id,
      crossFamilyReview: false,
      dismissed: false,
    });
    expect(flagged.deprecationReview?.supersededByName).toContain("Qwen3.5");
    expect(flagged.deprecationReview?.rationale.length).toBeGreaterThan(0);
    expect((await sys.inventory.getModelById(fresh.id)).deprecationState).toBe("active");
    expect(fs.existsSync(oldPath)).toBe(true);
  });

  it("REQ-INT-004: discovery of the newer model triggers deprecation without an explicit evaluate call", async () => {
    writeModelFile(ws.scanDir, "Qwen3-32B-Q4_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const old = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q4_K_M.gguf");
    writeModelFile(ws.scanDir, "Qwen3.5-32B-Q6_K.gguf", ggufValidBytes(), NEW);
    await sys.inventory.refreshInventory();
    expect((await sys.inventory.getModelById(old.id)).deprecationState).toBe("deprecated");
  });

  it("REQ-INT-004: same version with a higher-ranked quantization (Q8_0 over Q4_K_M) deprecates the lower quant", async () => {
    writeModelFile(ws.scanDir, "Qwen3-32B-Q4_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const old = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q4_K_M.gguf");
    writeModelFile(ws.scanDir, "Qwen3-32B-Q8_0.gguf", ggufValidBytes(), NEW);
    const fresh = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q8_0.gguf");
    const changed = await sys.deprecation.evaluateDeprecations(fresh.id);
    expect(changed.map((m) => m.id)).toContain(old.id);
    expect((await sys.inventory.getModelById(old.id))).toMatchObject({ deprecationState: "deprecated", supersededByModelId: fresh.id });
  });

  it("REQ-INT-004: a lower-ranked quantization of the same version does NOT deprecate the existing higher quant", async () => {
    writeModelFile(ws.scanDir, "Qwen3-32B-Q8_0.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const existing = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q8_0.gguf");
    writeModelFile(ws.scanDir, "Qwen3-32B-Q4_K_M.gguf", ggufValidBytes(), NEW);
    const fresh = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q4_K_M.gguf");
    await sys.deprecation.evaluateDeprecations(fresh.id);
    expect((await sys.inventory.getModelById(existing.id)).deprecationState).toBe("active");
  });

  it("REQ-INT-004: a newer version outside the +/-25% parameter tier (8B vs 32B) does NOT deprecate", async () => {
    writeModelFile(ws.scanDir, "Qwen3-32B-Q4_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const existing = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q4_K_M.gguf");
    writeModelFile(ws.scanDir, "Qwen3.5-8B-Q8_0.gguf", ggufValidBytes(), NEW);
    const fresh = byFile((await sys.inventory.refreshInventory()).models, "Qwen3.5-8B-Q8_0.gguf");
    await sys.deprecation.evaluateDeprecations(fresh.id);
    expect((await sys.inventory.getModelById(existing.id))).toMatchObject({ deprecationState: "active", supersededByModelId: null });
  });

  it("REQ-INT-004: a newer same-family model in a different ModelCategory does NOT deprecate", async () => {
    writeModelFile(ws.scanDir, "Qwen3-32B-Q4_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const existing = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q4_K_M.gguf");
    writeModelFile(ws.scanDir, "Qwen3.5-VL-32B-Q6_K.gguf", ggufValidBytes(), NEW);
    const fresh = byFile((await sys.inventory.refreshInventory()).models, "Qwen3.5-VL-32B-Q6_K.gguf");
    expect(fresh.category).toBe("vision");
    await sys.deprecation.evaluateDeprecations(fresh.id);
    expect((await sys.inventory.getModelById(existing.id)).deprecationState).toBe("active");
  });

  it("REQ-INT-004: deprecation evaluation emits intelligence.deprecation.evaluated telemetry", async () => {
    writeModelFile(ws.scanDir, "Qwen3-32B-Q4_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    await sys.inventory.refreshInventory();
    writeModelFile(ws.scanDir, "Qwen3.5-32B-Q6_K.gguf", ggufValidBytes(), NEW);
    const fresh = byFile((await sys.inventory.refreshInventory()).models, "Qwen3.5-32B-Q6_K.gguf");
    await sys.deprecation.evaluateDeprecations(fresh.id);
    const attrs = telemetryEvents(sys, "intelligence.deprecation.evaluated")
      .map((e) => IntelligenceDeprecationEvaluatedAttrsSchema.parse(e.attributes))
      .filter((a) => a.trigger_model_id === fresh.id);
    expect(attrs.length).toBeGreaterThan(0);
    expect(Math.max(...attrs.map((a) => a.deprecated_count))).toBeGreaterThanOrEqual(1);
  });
});

/* ========================================================================== */

describe("REQ-INT-005 — Cross-family same-category & parameter-tier deprecation proposal", () => {
  it("REQ-INT-005: newer Qwen3-Coder-32B-Q6_K flags DeepSeek-Coder-33B-Instruct-Q5_K_M with cross_family_review=true", async () => {
    const oldPath = writeModelFile(ws.scanDir, "DeepSeek-Coder-33B-Instruct-Q5_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const old = byFile((await sys.inventory.refreshInventory()).models, "DeepSeek-Coder-33B-Instruct-Q5_K_M.gguf");
    expect(old.category).toBe("coding");

    writeModelFile(ws.scanDir, "Qwen3-Coder-32B-Q6_K.gguf", ggufValidBytes(), NEW);
    const fresh = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-Coder-32B-Q6_K.gguf");
    expect(fresh.category).toBe("coding");
    expect(fresh.family).not.toBe(old.family);
    await sys.deprecation.evaluateDeprecations(fresh.id);

    const flagged = await sys.inventory.getModelById(old.id);
    expect(flagged.deprecationState).toBe("deprecated");
    expect(flagged.supersededByModelId).toBe(fresh.id);
    expect(flagged.deprecationReview).toMatchObject({ crossFamilyReview: true, supersededByModelId: fresh.id, dismissed: false });
    expect(flagged.deprecationReview?.rationale.length).toBeGreaterThan(0);
    expect(fs.existsSync(oldPath)).toBe(true);

    const attrs = telemetryEvents(sys, "intelligence.deprecation.evaluated")
      .map((e) => IntelligenceDeprecationEvaluatedAttrsSchema.parse(e.attributes))
      .filter((a) => a.trigger_model_id === fresh.id);
    expect(Math.max(...attrs.map((a) => a.cross_family_count))).toBeGreaterThanOrEqual(1);
  });

  it("REQ-INT-005: a cross-family model outside the parameter tier (7B vs 33B) does NOT trigger a proposal", async () => {
    writeModelFile(ws.scanDir, "DeepSeek-Coder-33B-Instruct-Q5_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const old = byFile((await sys.inventory.refreshInventory()).models, "DeepSeek-Coder-33B-Instruct-Q5_K_M.gguf");
    writeModelFile(ws.scanDir, "Qwen3-Coder-7B-Q6_K.gguf", ggufValidBytes(), NEW);
    const fresh = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-Coder-7B-Q6_K.gguf");
    await sys.deprecation.evaluateDeprecations(fresh.id);
    expect((await sys.inventory.getModelById(old.id)).deprecationState).toBe("active");
  });

  it("REQ-INT-005: a cross-family model in a different category (image vs coding) does NOT trigger a proposal", async () => {
    writeModelFile(ws.scanDir, "DeepSeek-Coder-33B-Instruct-Q5_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const old = byFile((await sys.inventory.refreshInventory()).models, "DeepSeek-Coder-33B-Instruct-Q5_K_M.gguf");
    writeModelFile(ws.scanDir, "flux1-dev.safetensors", safetensorsValidBytes(), NEW);
    await sys.inventory.refreshInventory();
    expect((await sys.inventory.getModelById(old.id)).deprecationState).toBe("active");
  });
});

/* ========================================================================== */

describe("REQ-INT-006 — Deprecation dismissal (Keep Both) & confirmed cleanup handoff", () => {
  async function bootFlaggedPair() {
    writeModelFile(ws.scanDir, "DeepSeek-Coder-33B-Instruct-Q5_K_M.gguf", ggufValidBytes(), OLD);
    const sys = await boot();
    const old = byFile((await sys.inventory.refreshInventory()).models, "DeepSeek-Coder-33B-Instruct-Q5_K_M.gguf");
    writeModelFile(ws.scanDir, "Qwen3-Coder-32B-Q6_K.gguf", ggufValidBytes(), NEW);
    const fresh = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-Coder-32B-Q6_K.gguf");
    await sys.deprecation.evaluateDeprecations(fresh.id);
    expect((await sys.inventory.getModelById(old.id)).deprecationState).toBe("deprecated");
    return { sys, old, fresh };
  }

  it("REQ-INT-006: Keep Both restores active and the pair is not re-flagged after rescans or restart", async () => {
    const { sys, old, fresh } = await bootFlaggedPair();
    const dismissed = await sys.deprecation.dismissDeprecation(old.id);
    expect(dismissed.deprecationState).toBe("active");
    expect(dismissed.supersededByModelId).toBeNull();

    await sys.inventory.refreshInventory();
    await sys.deprecation.evaluateDeprecations(fresh.id);
    await sys.deprecation.evaluateDeprecations();
    expect((await sys.inventory.getModelById(old.id)).deprecationState).toBe("active");

    const sys2 = await restart();
    await sys2.inventory.refreshInventory();
    await sys2.deprecation.evaluateDeprecations(fresh.id);
    expect((await sys2.inventory.getModelById(old.id)).deprecationState).toBe("active");
  });

  it("REQ-INT-006: the dismissal lock is pair-level — a different newer replacement can still flag the model", async () => {
    const { sys, old } = await bootFlaggedPair();
    await sys.deprecation.dismissDeprecation(old.id);

    writeModelFile(ws.scanDir, "Qwen3.5-Coder-32B-Q8_0.gguf", ggufValidBytes(), new Date("2025-11-01T00:00:00Z"));
    const third = byFile((await sys.inventory.refreshInventory()).models, "Qwen3.5-Coder-32B-Q8_0.gguf");
    await sys.deprecation.evaluateDeprecations(third.id);
    const reflagged = await sys.inventory.getModelById(old.id);
    expect(reflagged.deprecationState).toBe("deprecated");
    expect(reflagged.supersededByModelId).toBe(third.id);
  });

  it("REQ-INT-006: confirmed cleanup without confirmation is rejected and weights remain on disk", async () => {
    const { sys, old } = await bootFlaggedPair();
    await expectDomainError(
      sys.deprecation.confirmDeprecationCleanup({ modelId: old.id, confirmDeleteWeights: false, confirmedModelId: old.id }),
      ["UNCONFIRMED_WEIGHT_DELETION", "CONFIRMATION_REQUIRED"],
    );
    expect(fs.existsSync(old.filePath ?? "")).toBe(true);
  });

  it("REQ-INT-006: Confirm Unload & Delete Old Weights delegates unload + deletion to InventoryService", async () => {
    const { sys, old, fresh } = await bootFlaggedPair();
    const proc = ports.llamaCpp.addProcess(old.filePath ?? "");
    await sys.inventory.refreshInventory();

    await sys.deprecation.confirmDeprecationCleanup({ modelId: old.id, confirmDeleteWeights: true, confirmedModelId: old.id });
    expect(ports.llamaCpp.signals).toContainEqual({ pid: proc.pid, signal: "SIGTERM" });
    expect(fs.existsSync(old.filePath ?? "")).toBe(false);
    expect(fs.existsSync(fresh.filePath ?? "")).toBe(true);

    const after = await sys.inventory.refreshInventory();
    expect(findByFile(after.models, "DeepSeek-Coder-33B-Instruct-Q5_K_M.gguf")).toBeUndefined();
    const events = telemetryEvents(sys, "lifecycle.transition.completed").map((e) => e.attributes);
    expect(events.some((a) => a["model_id"] === old.id && a["action"] === "delete_weights")).toBe(true);
  });
});
