/**
 * Capability: inventory_and_lifecycle (REQ-INV-001 .. REQ-INV-008)
 * Spec: specs/03_business_logic/inventory_and_lifecycle.ears.md
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InventoryRefreshCompletedAttrsSchema,
  InventoryStateReadAttrsSchema,
  LifecycleTransitionCompletedAttrsSchema,
  MemoryBudgetSchema,
  ModelRecordSchema,
  SecurityMalwareScanCompletedAttrsSchema,
  type CreateLocalModelSystem,
  type LocalModelSystem,
  type SystemConfig,
} from "../../contracts/index.js";
// @ts-ignore TS2307 until Stage 7: types/system-entry.d.ts declares a relative ambient module name (TS2436), so this import cannot resolve before src/system.ts exists. The binding is re-typed against the contract below.
import { createLocalModelSystem as createLocalModelSystemImpl } from "../../src/system.js";
import {
  ALLOCATABLE_CEILING_BYTES,
  GiB,
  HOST_PHYSICAL_BYTES,
  OS_RESERVE_BYTES,
  approxEqual,
  buildConfig,
  byFile,
  byOllamaName,
  collectNumbers,
  createMockPorts,
  createTempWorkspace,
  expectDomainError,
  findByFile,
  ggufTruncatedBytes,
  ggufValidBytes,
  p95,
  pickleBuiltinsEvalBytes,
  pickleMaliciousBytes,
  pickleSafeBytes,
  pickleStackGlobalMaliciousBytes,
  pickleTorchSafeBytes,
  safetensorsTruncatedBytes,
  safetensorsValidBytes,
  sha256Hex,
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

/* ========================================================================== */

describe("REQ-INV-001 — Multi-backend inventory discovery within 2000ms", () => {
  it("REQ-INV-001: discovers 100% of local_directory GGUF/Safetensors artifacts plus Ollama models within 2000ms", async () => {
    writeModelFile(ws.scanDir, "Llama-3.1-8B-Instruct-Q4_K_M.gguf", ggufValidBytes());
    writeModelFile(ws.scanDir, "nested/sd_xl_base_1.0.safetensors", safetensorsValidBytes());
    ports.ollama.addModel({ name: "qwen2.5-coder:32b", sizeBytes: 19 * GiB, family: "qwen2", parameterSize: "32.8B", quantizationLevel: "Q4_K_M" });
    ports.ollama.addModel({ name: "llama3.1:8b", sizeBytes: 5 * GiB, family: "llama", parameterSize: "8.0B", quantizationLevel: "Q4_K_M" });

    const sys = await boot();
    const started = performance.now();
    const snapshot = await sys.inventory.refreshInventory();
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(2000);
    expect(snapshot.models).toHaveLength(4);
    byFile(snapshot.models, "Llama-3.1-8B-Instruct-Q4_K_M.gguf");
    byFile(snapshot.models, "sd_xl_base_1.0.safetensors");
    expect(byOllamaName(snapshot.models, "qwen2.5-coder:32b").backend).toBe("ollama");
    expect(byOllamaName(snapshot.models, "llama3.1:8b").backend).toBe("ollama");
    for (const model of snapshot.models) expect(ModelRecordSchema.safeParse(model).success).toBe(true);
    expect(MemoryBudgetSchema.safeParse(snapshot.memoryBudget).success).toBe(true);
  });

  it("REQ-INV-001: repeated refreshes do not duplicate previously cataloged fingerprints and keep stable IDs", async () => {
    writeModelFile(ws.scanDir, "Mistral-7B-Instruct-v0.3-Q4_K_M.gguf", ggufValidBytes());
    writeModelFile(ws.scanDir, "flux1-dev.safetensors", safetensorsValidBytes());
    ports.ollama.addModel({ name: "llama3.1:8b", sizeBytes: 5 * GiB });

    const sys = await boot();
    const first = await sys.inventory.refreshInventory();
    const second = await sys.inventory.refreshInventory();
    const third = await sys.inventory.refreshInventory();

    expect(third.models).toHaveLength(3);
    const fingerprints = third.models.map((m) => m.fingerprint);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);
    const ids = (s: typeof first) => s.models.map((m) => m.id).sort();
    expect(ids(second)).toEqual(ids(first));
    expect(ids(third)).toEqual(ids(first));
  });

  it("REQ-INV-001: reconciles managed llama_cpp processes into the inventory with their PID", async () => {
    const ggufPath = writeModelFile(ws.scanDir, "Qwen3-8B-Q8_0.gguf", ggufValidBytes());
    const proc = ports.llamaCpp.addProcess(ggufPath);

    const sys = await boot();
    const snapshot = await sys.inventory.refreshInventory();
    const record = byFile(snapshot.models, "Qwen3-8B-Q8_0.gguf");
    expect(record.processPid).toBe(proc.pid);
    expect(record.runtimeState).toBe("running");
    expect(snapshot.models.filter((m) => m.filePath === record.filePath)).toHaveLength(1);
  });

  it("REQ-INV-001: an unreachable Ollama daemon does not fail the refresh and directory models are still returned", async () => {
    writeModelFile(ws.scanDir, "gemma-2-9b-it-Q6_K.gguf", ggufValidBytes());
    ports.ollama.reachable = false;

    const sys = await boot();
    const snapshot = await sys.inventory.refreshInventory();
    byFile(snapshot.models, "gemma-2-9b-it-Q6_K.gguf");

    const refreshEvents = telemetryEvents(sys, "inventory.refresh.completed");
    expect(refreshEvents.length).toBeGreaterThan(0);
    const attrs = InventoryRefreshCompletedAttrsSchema.parse(refreshEvents.at(-1)?.attributes);
    expect(attrs.ollama_reachable).toBe(false);
  });

  it("REQ-INV-001: emits inventory.refresh.completed telemetry with discovered count and scanned directory count", async () => {
    writeModelFile(ws.scanDir, "a-7B-Q4_K_M.gguf", ggufValidBytes());
    writeModelFile(ws.scanDir, "b.safetensors", safetensorsValidBytes());
    ports.ollama.addModel({ name: "llama3.1:8b", sizeBytes: 5 * GiB });

    const sys = await boot();
    await sys.inventory.refreshInventory();
    const event = telemetryEvents(sys, "inventory.refresh.completed").at(-1);
    expect(event).toBeDefined();
    expect(event?.capability).toBe("inventory_and_lifecycle");
    const attrs = InventoryRefreshCompletedAttrsSchema.parse(event?.attributes);
    expect(attrs.discovered_count).toBe(3);
    expect(attrs.ollama_reachable).toBe(true);
    expect(attrs.scanned_directories_count).toBe(1);
  });
});

/* ========================================================================== */

describe("REQ-INV-002 — Cached dashboard state within 500ms p95", () => {
  it("REQ-INV-002: returns 50 cataloged ModelRecords with RuntimeState, SecurityScanTag and MemoryBudget within 500ms p95", async () => {
    for (let i = 0; i < 50; i += 1) {
      writeModelFile(ws.scanDir, `bulk-${String(i).padStart(2, "0")}-model-7B-Q4_K_M.gguf`, ggufValidBytes());
    }
    const sys = await boot();
    await sys.inventory.refreshInventory();

    const samples: number[] = [];
    let last = await sys.inventory.getInventorySnapshot();
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      last = await sys.inventory.getInventorySnapshot();
      samples.push(performance.now() - t0);
    }
    expect(p95(samples)).toBeLessThan(500);
    expect(last.models).toHaveLength(50);
    for (const m of last.models) {
      expect(m.runtimeState).toBe("downloaded");
      expect(m.securityScanTag).toBe("gguf-verified");
      expect(m.securityScanStatus).toBe("clean");
    }
    expect(last.memoryBudget.totalPhysicalBytes).toBe(HOST_PHYSICAL_BYTES);
  });

  it("REQ-INV-002: cached snapshot does not rescan the filesystem (new files appear only after refreshInventory)", async () => {
    writeModelFile(ws.scanDir, "first-7B-Q4_K_M.gguf", ggufValidBytes());
    const sys = await boot();
    await sys.inventory.refreshInventory();

    writeModelFile(ws.scanDir, "second-7B-Q4_K_M.gguf", ggufValidBytes());
    const cached = await sys.inventory.getInventorySnapshot();
    expect(findByFile(cached.models, "second-7B-Q4_K_M.gguf")).toBeUndefined();

    const refreshed = await sys.inventory.refreshInventory();
    byFile(refreshed.models, "second-7B-Q4_K_M.gguf");
  });

  it("REQ-INV-002: cataloged ModelRecords are served from SQLite after a process restart without a rescan", async () => {
    writeModelFile(ws.scanDir, "persisted-7B-Q4_K_M.gguf", ggufValidBytes());
    const sys = await boot();
    const before = byFile((await sys.inventory.refreshInventory()).models, "persisted-7B-Q4_K_M.gguf");

    const sys2 = await restart();
    const cached = await sys2.inventory.getInventorySnapshot();
    const after = byFile(cached.models, "persisted-7B-Q4_K_M.gguf");
    expect(after.id).toBe(before.id);
    expect(after.securityScanTag).toBe("gguf-verified");
  });

  it("REQ-INV-002: emits inventory.state.read telemetry with model and memory counters", async () => {
    writeModelFile(ws.scanDir, "x-7B-Q4_K_M.gguf", ggufValidBytes());
    const sys = await boot();
    await sys.inventory.refreshInventory();
    await sys.inventory.getInventorySnapshot();
    const event = telemetryEvents(sys, "inventory.state.read").at(-1);
    expect(event).toBeDefined();
    const attrs = InventoryStateReadAttrsSchema.parse(event?.attributes);
    expect(attrs.model_count).toBe(1);
    expect(attrs.allocatable_ceiling_bytes).toBe(ALLOCATABLE_CEILING_BYTES);
  });
});

/* ========================================================================== */

describe("REQ-INV-003 — Static malware scanning & visible SecurityScanTag", () => {
  it("REQ-INV-003: valid GGUF header -> clean / gguf-verified with SHA-256 digest", async () => {
    const bytes = ggufValidBytes();
    const file = writeModelFile(ws.scanDir, "valid.gguf", bytes);
    const sys = await boot();
    const verdict = await sys.malwareScanner.scanFile(file);
    expect(verdict.status).toBe("clean");
    expect(verdict.tag).toBe("gguf-verified");
    expect(verdict.flaggedGlobalsCount).toBe(0);
    expect(verdict.sha256).toBe(sha256Hex(bytes));
  });

  it("REQ-INV-003: valid Safetensors header -> clean / safetensors-verified", async () => {
    const file = writeModelFile(ws.scanDir, "flux1-dev.safetensors", safetensorsValidBytes());
    const sys = await boot();
    const verdict = await sys.malwareScanner.scanFile(file);
    expect(verdict.status).toBe("clean");
    expect(verdict.tag).toBe("safetensors-verified");
  });

  it.each([
    ["model.pt", pickleSafeBytes()],
    ["model.pkl", pickleSafeBytes()],
    ["model.pth", pickleTorchSafeBytes()],
  ])("REQ-INV-003: allowlisted pickle stream in %s -> clean / pickle-clean", async (fileName, bytes) => {
    const file = writeModelFile(ws.scanDir, fileName, bytes);
    const sys = await boot();
    const verdict = await sys.malwareScanner.scanFile(file);
    expect(verdict.status).toBe("clean");
    expect(verdict.tag).toBe("pickle-clean");
    expect(verdict.flaggedGlobalsCount).toBe(0);
  });

  it.each(["model.pt", "model.pkl", "model.pth", "pytorch_model.bin", "v1-5.ckpt"])(
    "REQ-INV-003: os.system GLOBAL opcode in %s -> unsafe / pickle-unsafe with findings",
    async (fileName) => {
      const file = writeModelFile(ws.scanDir, fileName, pickleMaliciousBytes());
      const sys = await boot();
      const verdict = await sys.malwareScanner.scanFile(file);
      expect(verdict.status).toBe("unsafe");
      expect(verdict.tag).toBe("pickle-unsafe");
      expect(verdict.flaggedGlobalsCount).toBeGreaterThanOrEqual(1);
      expect(verdict.findings.join(" ")).toMatch(/os|system/);
    },
  );

  it("REQ-INV-003: builtins.eval is not a safe builtins primitive -> unsafe / pickle-unsafe", async () => {
    const file = writeModelFile(ws.scanDir, "evil.pkl", pickleBuiltinsEvalBytes());
    const sys = await boot();
    const verdict = await sys.malwareScanner.scanFile(file);
    expect(verdict.status).toBe("unsafe");
    expect(verdict.tag).toBe("pickle-unsafe");
  });

  it("REQ-INV-003: protocol-4 STACK_GLOBAL os.system reference -> unsafe / pickle-unsafe", async () => {
    const file = writeModelFile(ws.scanDir, "stack-global.pt", pickleStackGlobalMaliciousBytes());
    const sys = await boot();
    const verdict = await sys.malwareScanner.scanFile(file);
    expect(verdict.status).toBe("unsafe");
    expect(verdict.tag).toBe("pickle-unsafe");
  });

  it("REQ-INV-003: scanning never executes pickle payloads (sentinel file is not created) and finishes within 5000ms", async () => {
    const sentinel = path.join(ws.root, "PWNED-sentinel");
    const file = writeModelFile(ws.scanDir, "payload.pt", pickleMaliciousBytes(`touch ${sentinel}`));
    const sys = await boot();
    const t0 = performance.now();
    const verdict = await sys.malwareScanner.scanFile(file);
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(verdict.status).toBe("unsafe");
    expect(fs.existsSync(sentinel)).toBe(false);
  });

  it("REQ-INV-003: inventory discovery attaches status and tag to each ModelRecord card and emits scan telemetry", async () => {
    writeModelFile(ws.scanDir, "flux1-dev.safetensors", safetensorsValidBytes());
    writeModelFile(ws.scanDir, "trojan.pt", pickleMaliciousBytes());
    writeModelFile(ws.scanDir, "Qwen3-8B-Q4_K_M.gguf", ggufValidBytes());
    writeModelFile(ws.scanDir, "state.pkl", pickleSafeBytes());

    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();
    expect(byFile(models, "flux1-dev.safetensors")).toMatchObject({ securityScanStatus: "clean", securityScanTag: "safetensors-verified" });
    expect(byFile(models, "trojan.pt")).toMatchObject({ securityScanStatus: "unsafe", securityScanTag: "pickle-unsafe", format: "pickle" });
    expect(byFile(models, "Qwen3-8B-Q4_K_M.gguf")).toMatchObject({ securityScanStatus: "clean", securityScanTag: "gguf-verified", format: "gguf" });
    expect(byFile(models, "state.pkl")).toMatchObject({ securityScanStatus: "clean", securityScanTag: "pickle-clean" });
    expect(byFile(models, "trojan.pt").securityScanFindings.length).toBeGreaterThan(0);

    const scanEvents = telemetryEvents(sys, "security.malware_scan.completed");
    const trojanId = byFile(models, "trojan.pt").id;
    const trojanEvent = scanEvents
      .map((e) => SecurityMalwareScanCompletedAttrsSchema.parse(e.attributes))
      .find((a) => a.model_id === trojanId);
    expect(trojanEvent).toMatchObject({ scan_status: "unsafe", scan_tag: "pickle-unsafe" });
    expect(trojanEvent?.flagged_globals_count).toBeGreaterThanOrEqual(1);
  });

  it("REQ-INV-003: a file modified on disk is rescanned and its verdict updated", async () => {
    const file = writeModelFile(ws.scanDir, "mutable.pt", pickleSafeBytes(), new Date("2025-01-01T00:00:00Z"));
    const sys = await boot();
    expect(byFile((await sys.inventory.refreshInventory()).models, "mutable.pt").securityScanStatus).toBe("clean");

    writeModelFile(ws.scanDir, "mutable.pt", pickleMaliciousBytes(), new Date("2025-02-01T00:00:00Z"));
    expect(fs.existsSync(file)).toBe(true);
    const after = byFile((await sys.inventory.refreshInventory()).models, "mutable.pt");
    expect(after.securityScanStatus).toBe("unsafe");
    expect(after.securityScanTag).toBe("pickle-unsafe");
  });
});

/* ========================================================================== */

describe("REQ-INV-004 — Unsafe model execution gate & two-step SHA-256 override", () => {
  it("REQ-INV-004: load of an unsafe model without override is rejected with UNSAFE_MODEL_BLOCKED and nothing is started", async () => {
    writeModelFile(ws.scanDir, "trojan.pt", pickleMaliciousBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "trojan.pt");
    expect(model.trustedSha256Override).toBeNull();

    const err = await expectDomainError(sys.inventory.transitionLifecycle({ modelId: model.id, action: "load" }), "UNSAFE_MODEL_BLOCKED");
    expect(err.message.length).toBeGreaterThan(0);
    expect(ports.llamaCpp.startCalls).toHaveLength(0);
    expect((await sys.inventory.getModelById(model.id)).runtimeState).toBe("downloaded");
  });

  it("REQ-INV-004: resume of an unsafe model without override is rejected with UNSAFE_MODEL_BLOCKED", async () => {
    writeModelFile(ws.scanDir, "trojan.pkl", pickleMaliciousBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "trojan.pkl");
    await expectDomainError(sys.inventory.transitionLifecycle({ modelId: model.id, action: "resume" }), "UNSAFE_MODEL_BLOCKED");
  });

  it("REQ-INV-004: a trust override with a non-matching digest is refused and the model stays blocked", async () => {
    writeModelFile(ws.scanDir, "trojan.pt", pickleMaliciousBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "trojan.pt");

    await expectDomainError(
      sys.inventory.grantUnsafeTrustOverride({ modelId: model.id, confirmedSha256: "0".repeat(64) }),
      ["VALIDATION_ERROR", "CHECKSUM_MISMATCH", "CONFIRMATION_REQUIRED", "UNSAFE_MODEL_BLOCKED"],
    );
    expect((await sys.inventory.getModelById(model.id)).trustedSha256Override).toBeNull();
    await expectDomainError(sys.inventory.transitionLifecycle({ modelId: model.id, action: "load" }), "UNSAFE_MODEL_BLOCKED");
  });

  it("REQ-INV-004: an override with the exact file SHA-256 permits loading for that digest and persists across restart", async () => {
    const bytes = pickleMaliciousBytes();
    writeModelFile(ws.scanDir, "trojan.pt", bytes);
    const digest = sha256Hex(bytes);
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "trojan.pt");

    const trusted = await sys.inventory.grantUnsafeTrustOverride({ modelId: model.id, confirmedSha256: digest });
    expect(trusted.trustedSha256Override).toBe(digest);
    expect(trusted.securityScanStatus).toBe("unsafe");

    const sys2 = await restart();
    await sys2.inventory.refreshInventory();
    expect((await sys2.inventory.getModelById(model.id)).trustedSha256Override).toBe(digest);
    const loaded = await sys2.inventory.transitionLifecycle({ modelId: model.id, action: "load" });
    expect(["loading", "running"]).toContain(loaded.runtimeState);
  });

  it("REQ-INV-004: the override is bound to the exact digest — modifying the file re-blocks loading", async () => {
    const bytes = pickleMaliciousBytes();
    writeModelFile(ws.scanDir, "trojan.pt", bytes, new Date("2025-01-01T00:00:00Z"));
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "trojan.pt");
    await sys.inventory.grantUnsafeTrustOverride({ modelId: model.id, confirmedSha256: sha256Hex(bytes) });

    writeModelFile(ws.scanDir, "trojan.pt", pickleMaliciousBytes("echo worse"), new Date("2025-03-01T00:00:00Z"));
    const rescanned = byFile((await sys.inventory.refreshInventory()).models, "trojan.pt");
    expect(rescanned.securityScanStatus).toBe("unsafe");
    await expectDomainError(sys.inventory.transitionLifecycle({ modelId: rescanned.id, action: "load" }), "UNSAFE_MODEL_BLOCKED");
  });

  it("REQ-INV-004: an unsafe model cannot participate in ArenaSession execution", async () => {
    writeModelFile(ws.scanDir, "trojan.pt", pickleMaliciousBytes());
    ports.ollama.addModel({ name: "llama3.1:8b", sizeBytes: 5 * GiB });
    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();
    const unsafe = byFile(models, "trojan.pt");
    const safe = byOllamaName(models, "llama3.1:8b");

    await expectDomainError(async () => {
      const session = await sys.arena.createSession({ modelIds: [safe.id, unsafe.id] });
      await sys.arena.executeTurn({ sessionId: session.id, prompt: "hi" });
    }, ["UNSAFE_MODEL_BLOCKED", "VALIDATION_ERROR"]);
    expect(ports.ollama.chat.calls).toHaveLength(0);
  });
});

/* ========================================================================== */

describe("REQ-INV-005 — Scan timeout & corrupt header fallback", () => {
  it("REQ-INV-005: truncated GGUF -> warning / scan-warning without crashing the scanner", async () => {
    const file = writeModelFile(ws.scanDir, "truncated.gguf", ggufTruncatedBytes());
    const sys = await boot();
    const verdict = await sys.malwareScanner.scanFile(file);
    expect(verdict.status).toBe("warning");
    expect(verdict.tag).toBe("scan-warning");
  });

  it("REQ-INV-005: truncated Safetensors header -> warning / scan-warning", async () => {
    const file = writeModelFile(ws.scanDir, "truncated.safetensors", safetensorsTruncatedBytes());
    const sys = await boot();
    const verdict = await sys.malwareScanner.scanFile(file);
    expect(verdict.status).toBe("warning");
    expect(verdict.tag).toBe("scan-warning");
  });

  it("REQ-INV-005: a truncated artifact during discovery is flagged while all remaining models finish scanning", async () => {
    writeModelFile(ws.scanDir, "a-truncated.gguf", ggufTruncatedBytes());
    writeModelFile(ws.scanDir, "b-valid-7B-Q4_K_M.gguf", ggufValidBytes());
    writeModelFile(ws.scanDir, "c-valid.safetensors", safetensorsValidBytes());
    writeModelFile(ws.scanDir, "d-evil.pt", pickleMaliciousBytes());

    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();
    expect(models).toHaveLength(4);
    expect(byFile(models, "a-truncated.gguf")).toMatchObject({ securityScanStatus: "warning", securityScanTag: "scan-warning" });
    expect(byFile(models, "b-valid-7B-Q4_K_M.gguf")).toMatchObject({ securityScanStatus: "clean", securityScanTag: "gguf-verified" });
    expect(byFile(models, "c-valid.safetensors")).toMatchObject({ securityScanStatus: "clean", securityScanTag: "safetensors-verified" });
    expect(byFile(models, "d-evil.pt")).toMatchObject({ securityScanStatus: "unsafe", securityScanTag: "pickle-unsafe" });
  });
});

/* ========================================================================== */

describe("REQ-INV-006 — Pause, resume and unload transitions across backends", () => {
  it("REQ-INV-006: llama_cpp running -> paused -> running -> downloaded via SIGSTOP, SIGCONT, SIGTERM", async () => {
    const ggufPath = writeModelFile(ws.scanDir, "Qwen3-8B-Q8_0.gguf", ggufValidBytes());
    const proc = ports.llamaCpp.addProcess(ggufPath);
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-8B-Q8_0.gguf");
    expect(model.runtimeState).toBe("running");

    const paused = await sys.inventory.transitionLifecycle({ modelId: model.id, action: "pause" });
    expect(paused.runtimeState).toBe("paused");
    const resumed = await sys.inventory.transitionLifecycle({ modelId: model.id, action: "resume" });
    expect(resumed.runtimeState).toBe("running");
    const unloaded = await sys.inventory.transitionLifecycle({ modelId: model.id, action: "unload" });
    expect(unloaded.runtimeState).toBe("downloaded");
    expect(unloaded.processPid).toBeNull();

    expect(ports.llamaCpp.signals).toEqual([
      { pid: proc.pid, signal: "SIGSTOP" },
      { pid: proc.pid, signal: "SIGCONT" },
      { pid: proc.pid, signal: "SIGTERM" },
    ]);
    expect(fs.existsSync(ggufPath)).toBe(true);
  });

  it("REQ-INV-006: lifecycle telemetry records running->paused, paused->running and the unload transition", async () => {
    const ggufPath = writeModelFile(ws.scanDir, "Qwen3-8B-Q8_0.gguf", ggufValidBytes());
    ports.llamaCpp.addProcess(ggufPath);
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-8B-Q8_0.gguf");
    await sys.inventory.transitionLifecycle({ modelId: model.id, action: "pause" });
    await sys.inventory.transitionLifecycle({ modelId: model.id, action: "resume" });
    await sys.inventory.transitionLifecycle({ modelId: model.id, action: "unload" });

    const transitions = telemetryEvents(sys, "lifecycle.transition.completed")
      .map((e) => LifecycleTransitionCompletedAttrsSchema.parse(e.attributes))
      .filter((a) => a.model_id === model.id);
    expect(transitions.find((t) => t.action === "pause")).toMatchObject({ from_state: "running", to_state: "paused" });
    expect(transitions.find((t) => t.action === "resume")).toMatchObject({ from_state: "paused", to_state: "running" });
    expect(transitions.some((t) => t.action === "unload" && t.to_state === "downloaded")).toBe(true);
  });

  it("REQ-INV-006: ollama load/pause/resume/unload map to keep_alive -1, 5m, -1, 0", async () => {
    ports.ollama.addModel({ name: "qwen2.5:14b", sizeBytes: 9 * GiB });
    const sys = await boot();
    const model = byOllamaName((await sys.inventory.refreshInventory()).models, "qwen2.5:14b");
    expect(model.runtimeState).toBe("downloaded");

    expect((await sys.inventory.transitionLifecycle({ modelId: model.id, action: "load" })).runtimeState).toBe("running");
    expect((await sys.inventory.transitionLifecycle({ modelId: model.id, action: "pause" })).runtimeState).toBe("paused");
    expect((await sys.inventory.transitionLifecycle({ modelId: model.id, action: "resume" })).runtimeState).toBe("running");
    expect((await sys.inventory.transitionLifecycle({ modelId: model.id, action: "unload" })).runtimeState).toBe("downloaded");

    expect(ports.ollama.keepAliveCalls.map((c) => c.keepAlive)).toEqual(["-1", "5m", "-1", "0"]);
    expect(new Set(ports.ollama.keepAliveCalls.map((c) => c.modelName))).toEqual(new Set(["qwen2.5:14b"]));
    expect(ports.ollama.deleteCalls).toHaveLength(0);
  });

  it("REQ-INV-006: loading a downloaded local GGUF starts a managed llama_cpp server", async () => {
    const ggufPath = writeModelFile(ws.scanDir, "Mistral-7B-Instruct-v0.3-Q4_K_M.gguf", ggufValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Mistral-7B-Instruct-v0.3-Q4_K_M.gguf");
    const loaded = await sys.inventory.transitionLifecycle({ modelId: model.id, action: "load" });
    expect(["loading", "running"]).toContain(loaded.runtimeState);
    expect(ports.llamaCpp.startCalls).toEqual([ggufPath]);
    expect(loaded.processPid).not.toBeNull();
  });

  it("REQ-INV-006: transitions on an unknown model ID fail with MODEL_NOT_FOUND", async () => {
    const sys = await boot();
    await sys.inventory.refreshInventory();
    await expectDomainError(sys.inventory.transitionLifecycle({ modelId: "does-not-exist", action: "pause" }), "MODEL_NOT_FOUND");
    await expectDomainError(sys.inventory.getModelById("does-not-exist"), "MODEL_NOT_FOUND");
  });
});

/* ========================================================================== */

describe("REQ-INV-007 — Apple Silicon MemoryBudget guardrail on single-model load", () => {
  async function bootWith95GiBAllocated() {
    ports.ollama.addModel({ name: "llama3.1:405b-q2", sizeBytes: 80 * GiB, vramBytes: 95 * GiB });
    ports.ollama.setRunning("llama3.1:405b-q2", 95 * GiB);
    ports.ollama.addModel({ name: "qwen2.5:32b", sizeBytes: 20 * GiB }); // ~24 GiB estimated
    const sys = await boot();
    const snapshot = await sys.inventory.refreshInventory();
    return { sys, snapshot };
  }

  it("REQ-INV-007: MemoryBudget reports 128 GiB physical, 16 GiB reserve, 112 GiB ceiling and active allocations", async () => {
    const { snapshot } = await bootWith95GiBAllocated();
    expect(snapshot.memoryBudget).toEqual({
      totalPhysicalBytes: HOST_PHYSICAL_BYTES,
      osSafetyReserveBytes: OS_RESERVE_BYTES,
      allocatableCeilingBytes: ALLOCATABLE_CEILING_BYTES,
      allocatedActiveBytes: 95 * GiB,
      availableHeadroomBytes: 17 * GiB,
    });
    const running = byOllamaName(snapshot.models, "llama3.1:405b-q2");
    expect(running.runtimeState).toBe("running");
    expect(running.estimatedRamBytes).toBe(95 * GiB);
    expect(approxEqual(byOllamaName(snapshot.models, "qwen2.5:32b").estimatedRamBytes, 24 * GiB, 0.05)).toBe(true);
  });

  it("REQ-INV-007: loading a 24 GiB model with 17 GiB headroom is halted with MEMORY_BUDGET_EXCEEDED detailing required vs available bytes", async () => {
    const { sys, snapshot } = await bootWith95GiBAllocated();
    const candidate = byOllamaName(snapshot.models, "qwen2.5:32b");
    const err = await expectDomainError(
      sys.inventory.transitionLifecycle({ modelId: candidate.id, action: "load" }),
      "MEMORY_BUDGET_EXCEEDED",
    );
    const numbers = collectNumbers(err.metadata);
    expect(numbers.some((n) => approxEqual(n, candidate.estimatedRamBytes, 0.001))).toBe(true);
    expect(numbers.some((n) => n === 17 * GiB)).toBe(true);
    expect(ports.ollama.keepAliveCalls.filter((c) => c.modelName === "qwen2.5:32b")).toHaveLength(0);
    expect((await sys.inventory.getModelById(candidate.id)).runtimeState).toBe("downloaded");
  });

  it("REQ-INV-007: forceMemoryOverride=true permits the load and telemetry records memory_override_used", async () => {
    const { sys, snapshot } = await bootWith95GiBAllocated();
    const candidate = byOllamaName(snapshot.models, "qwen2.5:32b");
    const loaded = await sys.inventory.transitionLifecycle({ modelId: candidate.id, action: "load", forceMemoryOverride: true });
    expect(loaded.runtimeState).toBe("running");
    expect(ports.ollama.keepAliveCalls).toContainEqual({ modelName: "qwen2.5:32b", keepAlive: "-1" });
    const event = telemetryEvents(sys, "lifecycle.transition.completed")
      .map((e) => LifecycleTransitionCompletedAttrsSchema.parse(e.attributes))
      .find((a) => a.model_id === candidate.id && a.action === "load");
    expect(event?.memory_override_used).toBe(true);
  });

  it("REQ-INV-007: a load that fits within the remaining headroom is permitted without override", async () => {
    ports.ollama.addModel({ name: "big:running", sizeBytes: 80 * GiB, vramBytes: 88 * GiB });
    ports.ollama.setRunning("big:running", 88 * GiB);
    ports.ollama.addModel({ name: "fits:exactly", sizeBytes: 19 * GiB }); // estimate ~22.8 GiB
    const sys = await boot();
    const snapshot = await sys.inventory.refreshInventory();
    expect(snapshot.memoryBudget.availableHeadroomBytes).toBe(24 * GiB);
    const loaded = await sys.inventory.transitionLifecycle({ modelId: byOllamaName(snapshot.models, "fits:exactly").id, action: "load" });
    expect(loaded.runtimeState).toBe("running");
  });

  it("REQ-INV-007: a configured osSafetyReserveBytes changes the allocatable ceiling", async () => {
    ports.ollama.addModel({ name: "qwen2.5:32b", sizeBytes: 20 * GiB });
    const sys = await boot({ osSafetyReserveBytes: 32 * GiB });
    const { memoryBudget } = await sys.inventory.refreshInventory();
    expect(memoryBudget.osSafetyReserveBytes).toBe(32 * GiB);
    expect(memoryBudget.allocatableCeilingBytes).toBe(96 * GiB);
    expect(memoryBudget.availableHeadroomBytes).toBe(96 * GiB);
  });
});

/* ========================================================================== */

describe("REQ-INV-008 — Persistent ModelNote & confirmed-only weight deletion", () => {
  it("REQ-INV-008: ModelNote markdown and tags survive filesystem rescans and process restarts", async () => {
    writeModelFile(ws.scanDir, "Qwen3-32B-Q4_K_M.gguf", ggufValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Qwen3-32B-Q4_K_M.gguf");

    const note = await sys.inventory.saveModelNote({ modelId: model.id, markdown: "# Great for refactors\n- 32k ctx", tags: ["daily", "coding"] });
    expect(note).toMatchObject({ modelId: model.id, markdown: "# Great for refactors\n- 32k ctx", tags: ["daily", "coding"] });

    await sys.inventory.refreshInventory();
    await sys.inventory.refreshInventory();
    expect((await sys.inventory.getModelById(model.id)).note?.markdown).toBe("# Great for refactors\n- 32k ctx");

    const sys2 = await restart();
    const rescanned = byFile((await sys2.inventory.refreshInventory()).models, "Qwen3-32B-Q4_K_M.gguf");
    expect(rescanned.id).toBe(model.id);
    expect(rescanned.note).toMatchObject({ markdown: "# Great for refactors\n- 32k ctx", tags: ["daily", "coding"] });
  });

  it("REQ-INV-008: saving a note again updates it in place", async () => {
    writeModelFile(ws.scanDir, "m-7B-Q4_K_M.gguf", ggufValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "m-7B-Q4_K_M.gguf");
    await sys.inventory.saveModelNote({ modelId: model.id, markdown: "v1", tags: [] });
    await sys.inventory.saveModelNote({ modelId: model.id, markdown: "v2", tags: ["x"] });
    expect((await sys.inventory.getModelById(model.id)).note).toMatchObject({ markdown: "v2", tags: ["x"] });
  });

  it("REQ-INV-008: unconfirmed deletion is rejected and the weight file stays on disk", async () => {
    const file = writeModelFile(ws.scanDir, "keep-me-7B-Q4_K_M.gguf", ggufValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "keep-me-7B-Q4_K_M.gguf");

    await expectDomainError(
      sys.inventory.deleteModelWeights({ modelId: model.id, confirmDeleteWeights: false, confirmedModelId: model.id }),
      ["UNCONFIRMED_WEIGHT_DELETION", "CONFIRMATION_REQUIRED"],
    );
    expect(fs.existsSync(file)).toBe(true);
  });

  it("REQ-INV-008: deletion confirmed for a different model ID is rejected and the weight file stays on disk", async () => {
    const file = writeModelFile(ws.scanDir, "target-7B-Q4_K_M.gguf", ggufValidBytes());
    writeModelFile(ws.scanDir, "other-7B-Q4_K_M.gguf", ggufValidBytes());
    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();
    const target = byFile(models, "target-7B-Q4_K_M.gguf");
    const other = byFile(models, "other-7B-Q4_K_M.gguf");

    await expectDomainError(
      sys.inventory.deleteModelWeights({ modelId: target.id, confirmDeleteWeights: true, confirmedModelId: other.id }),
      ["UNCONFIRMED_WEIGHT_DELETION", "CONFIRMATION_REQUIRED"],
    );
    expect(fs.existsSync(file)).toBe(true);
  });

  it("REQ-INV-008: explicitly confirmed deletion removes the weight file and the record disappears after rescan", async () => {
    const file = writeModelFile(ws.scanDir, "delete-me-7B-Q4_K_M.gguf", ggufValidBytes());
    const survivor = writeModelFile(ws.scanDir, "survivor-7B-Q4_K_M.gguf", ggufValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "delete-me-7B-Q4_K_M.gguf");

    await sys.inventory.deleteModelWeights({ modelId: model.id, confirmDeleteWeights: true, confirmedModelId: model.id });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(survivor)).toBe(true);
    const after = await sys.inventory.refreshInventory();
    expect(findByFile(after.models, "delete-me-7B-Q4_K_M.gguf")).toBeUndefined();
  });

  it("REQ-INV-008: confirmed deletion of an ollama model delegates to the Ollama daemon", async () => {
    ports.ollama.addModel({ name: "old:7b", sizeBytes: 4 * GiB });
    const sys = await boot();
    const model = byOllamaName((await sys.inventory.refreshInventory()).models, "old:7b");
    await expectDomainError(
      sys.inventory.deleteModelWeights({ modelId: model.id, confirmDeleteWeights: false, confirmedModelId: model.id }),
      ["UNCONFIRMED_WEIGHT_DELETION", "CONFIRMATION_REQUIRED"],
    );
    expect(ports.ollama.deleteCalls).toHaveLength(0);
    await sys.inventory.deleteModelWeights({ modelId: model.id, confirmDeleteWeights: true, confirmedModelId: model.id });
    expect(ports.ollama.deleteCalls).toEqual(["old:7b"]);
  });
});
