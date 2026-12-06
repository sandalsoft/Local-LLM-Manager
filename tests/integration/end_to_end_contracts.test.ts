/**
 * Cross-capability integration: validates every public output against the zod contracts and
 * exercises the full operator journey from specs/01_goal.yaml across all five capabilities.
 */
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ArenaSessionSchema,
  ArenaTurnCompletedAttrsSchema,
  ArenaTurnSchema,
  ContractDomainError,
  ContractErrorCodeSchema,
  EcosystemProbeCompletedAttrsSchema,
  ExternalAppLinkSchema,
  IngestionJobSchema,
  IngestionJobStateChangedAttrsSchema,
  IngestionLinkResolvedAttrsSchema,
  IntelligenceClassifyCompletedAttrsSchema,
  IntelligenceDeprecationEvaluatedAttrsSchema,
  InventoryRefreshCompletedAttrsSchema,
  InventoryStateReadAttrsSchema,
  LifecycleTransitionCompletedAttrsSchema,
  MemoryBudgetSchema,
  ModelNoteSchema,
  ModelRecordSchema,
  QuantizationCandidateSchema,
  SecurityMalwareScanCompletedAttrsSchema,
  TelemetryEnvelopeSchema,
  type CreateLocalModelSystem,
  type LocalModelSystem,
  type ModelRecord,
  type SystemConfig,
  type TelemetryCapability,
  type TelemetryEventName,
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
  ggufValidBytes,
  hfFile,
  hfRepo,
  pickleMaliciousBytes,
  safetensorsValidBytes,
  sha256Hex,
  telemetryEvents,
  waitFor,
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

/* ---------------------------------------------------------------------------
 * Shared world
 * ------------------------------------------------------------------------- */

const SECRET_NOTE = "CONFIDENTIAL-e2e-note-5521 my private eval notes";
const SECRET_PROMPT = "PRIVATE-PROMPT-9134 summarise my medical history";
const TINY_REPO = "test/TinyLlama-1.1B-GGUF";
const TINY_FILE = "TinyLlama-1.1B-Q8_0.gguf";
const TINY_BYTES = ggufValidBytes(32 * 1024);
const POST_URL = "https://x.com/tinyllama/status/1777777777777777777";

function seedWorld(): void {
  writeModelFile(ws.scanDir, "TinyLlama-1.1B-Q4_K_M.gguf", ggufValidBytes(), new Date("2024-01-01T00:00:00Z"));
  writeModelFile(ws.scanDir, "flux1-dev.safetensors", safetensorsValidBytes());
  writeModelFile(ws.scanDir, "trojan.pt", pickleMaliciousBytes());
  ports.ollama.addModel({ name: "llama3.1:8b", sizeBytes: 5 * GiB, family: "llama", parameterSize: "8.0B", quantizationLevel: "Q4_K_M" });
  ports.ollama.addModel({ name: "qwen2.5-coder:32b", sizeBytes: 19 * GiB, family: "qwen2", parameterSize: "32.8B", quantizationLevel: "Q4_K_M" });
  ports.huggingFace.addRepo(hfRepo(TINY_REPO, [hfFile(TINY_FILE, TINY_BYTES.length, { sha256: sha256Hex(TINY_BYTES) })]));
  ports.huggingFace.contents.set(TINY_FILE, TINY_BYTES);
  ports.xSyndication.posts.set(POST_URL, { text: "New TinyLlama quants are up https://t.co/x1", expandedUrls: [`https://huggingface.co/${TINY_REPO}`] });
  ports.hostProbe.healthHandler = async (url) => (new URL(url).port === "8188" ? { online: true, httpStatus: 200 } : { online: false, httpStatus: null });
}

const EVENT_CAPABILITY: Record<TelemetryEventName, TelemetryCapability> = {
  "inventory.state.read": "inventory_and_lifecycle",
  "inventory.refresh.completed": "inventory_and_lifecycle",
  "security.malware_scan.completed": "inventory_and_lifecycle",
  "lifecycle.transition.completed": "inventory_and_lifecycle",
  "intelligence.classify.completed": "intelligence_and_deprecation",
  "intelligence.deprecation.evaluated": "intelligence_and_deprecation",
  "ingestion.link.resolved": "smart_link_ingestion",
  "ingestion.job.state_changed": "smart_link_ingestion",
  "arena.turn.completed": "chat_and_arena",
  "ecosystem.probe.completed": "ecosystem_hub",
};

const EVENT_ATTRS = {
  "inventory.state.read": InventoryStateReadAttrsSchema,
  "inventory.refresh.completed": InventoryRefreshCompletedAttrsSchema,
  "security.malware_scan.completed": SecurityMalwareScanCompletedAttrsSchema,
  "lifecycle.transition.completed": LifecycleTransitionCompletedAttrsSchema,
  "intelligence.classify.completed": IntelligenceClassifyCompletedAttrsSchema,
  "intelligence.deprecation.evaluated": IntelligenceDeprecationEvaluatedAttrsSchema,
  "ingestion.link.resolved": IngestionLinkResolvedAttrsSchema,
  "ingestion.job.state_changed": IngestionJobStateChangedAttrsSchema,
  "arena.turn.completed": ArenaTurnCompletedAttrsSchema,
  "ecosystem.probe.completed": EcosystemProbeCompletedAttrsSchema,
} as const;

interface JourneyResult {
  readonly sys: LocalModelSystem;
  readonly oldTiny: ModelRecord;
  readonly newTinyId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly winnerId: string;
}

async function runJourney(): Promise<JourneyResult> {
  seedWorld();
  const sys = await boot();

  // REQ-INV-001 / REQ-INV-003 / REQ-INT-001
  const snapshot = await sys.inventory.refreshInventory();
  const oldTiny = byFile(snapshot.models, "TinyLlama-1.1B-Q4_K_M.gguf");
  await sys.inventory.saveModelNote({ modelId: oldTiny.id, markdown: SECRET_NOTE, tags: ["private"] });

  // REQ-ING-001 / REQ-ING-006 / REQ-INT-004
  const preview = await sys.ingestion.resolveInput(POST_URL);
  expect(preview.resolvedRepoId).toBe(TINY_REPO);
  const started = await sys.ingestion.startDownload({ jobId: preview.job.id });
  const done = await waitFor(async () => {
    const job = await sys.ingestion.getJob(started.id);
    return job.status === "completed" || job.status === "failed" ? job : undefined;
  });
  expect(done.status, done.errorMessage ?? "").toBe("completed");
  const newTinyId = done.resultingModelId as string;

  // REQ-CHAT-003 / REQ-CHAT-005
  const current = await sys.inventory.getInventorySnapshot();
  const llama = byOllamaName(current.models, "llama3.1:8b");
  const coder = byOllamaName(current.models, "qwen2.5-coder:32b");
  const session = await sys.arena.createSession({ title: "E2E duel", modelIds: [newTinyId, llama.id, coder.id] });
  const turn = await sys.arena.executeTurn({ sessionId: session.id, prompt: SECRET_PROMPT, ttftTimeoutMs: 2000 });
  await sys.arena.voteTurn({ turnId: turn.id, vote: { kind: "model", winnerModelId: llama.id } });

  // REQ-ECO-002
  await sys.ecosystem.probeAllLinks();

  return { sys, oldTiny, newTinyId, sessionId: session.id, turnId: turn.id, winnerId: llama.id };
}

/* ========================================================================== */

describe("REQ-INV-001 REQ-ING-006 REQ-INT-004 REQ-CHAT-003 REQ-ECO-002 — end-to-end operator journey", () => {
  it("REQ-INV-001 / REQ-INV-002: every ModelRecord and the MemoryBudget satisfy the zod contracts", async () => {
    const { sys } = await runJourney();
    const snapshot = await sys.inventory.getInventorySnapshot();
    expect(snapshot.models.length).toBeGreaterThanOrEqual(6);
    for (const model of snapshot.models) {
      const parsed = ModelRecordSchema.safeParse(model);
      expect(parsed.success, `${model.name}: ${parsed.success ? "" : parsed.error.message}`).toBe(true);
    }
    expect(MemoryBudgetSchema.safeParse(snapshot.memoryBudget).success).toBe(true);
    const fingerprints = snapshot.models.map((m) => m.fingerprint);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);
  });

  it("REQ-ING-006 / REQ-INT-004 / REQ-INV-008: ingestion supersedes the older quant without touching its weights or note", async () => {
    const { sys, oldTiny, newTinyId } = await runJourney();
    const old = await sys.inventory.getModelById(oldTiny.id);
    expect(old).toMatchObject({ deprecationState: "deprecated", supersededByModelId: newTinyId });
    expect(fs.existsSync(oldTiny.filePath ?? "")).toBe(true);
    expect(old.note?.markdown).toBe(SECRET_NOTE);
    expect(ModelNoteSchema.safeParse(old.note).success).toBe(true);

    const fresh = await sys.inventory.getModelById(newTinyId);
    expect(fresh).toMatchObject({ deprecationState: "active", securityScanStatus: "clean", securityScanTag: "gguf-verified" });
    const jobs = await sys.ingestion.listJobs();
    for (const job of jobs) expect(IngestionJobSchema.safeParse(job).success).toBe(true);
    for (const c of (await sys.ingestion.resolveInput(`https://huggingface.co/${TINY_REPO}`)).candidates) {
      expect(QuantizationCandidateSchema.safeParse(c).success).toBe(true);
    }
  });

  it("REQ-CHAT-003 / REQ-CHAT-005: arena session, turn and vote satisfy the contracts and export cleanly", async () => {
    const { sys, sessionId, turnId, winnerId } = await runJourney();
    const session = await sys.arena.getSession(sessionId);
    expect(ArenaSessionSchema.safeParse(session).success).toBe(true);
    const turn = session.turns.find((t) => t.id === turnId);
    expect(ArenaTurnSchema.safeParse(turn).success).toBe(true);
    expect(turn?.panes).toHaveLength(3);
    expect(turn?.panes.every((p) => p.status === "completed")).toBe(true);
    expect(turn?.vote).toEqual({ kind: "model", winnerModelId: winnerId });
    expect(await sys.arena.exportSession(sessionId, "markdown")).toContain(SECRET_PROMPT);
    const exported: unknown = JSON.parse(await sys.arena.exportSession(sessionId, "json"));
    expect(JSON.stringify(exported)).toContain(turnId);
  });

  it("REQ-ECO-001 / REQ-ECO-002 / REQ-ECO-003: links satisfy the contract and model cards carry deep-link targets", async () => {
    const { sys } = await runJourney();
    const links = await sys.ecosystem.listLinks();
    for (const link of links) expect(ExternalAppLinkSchema.safeParse(link).success).toBe(true);
    expect(links.find((l) => l.slug === "comfyui")?.status).toBe("online");
    expect(links.find((l) => l.slug === "openwebui")?.status).toBe("offline");
    const snapshot = await sys.inventory.getInventorySnapshot();
    expect(byFile(snapshot.models, "flux1-dev.safetensors").externalLaunchTargets.some((t) => t.label === "Open in ComfyUI")).toBe(true);
    expect(byOllamaName(snapshot.models, "qwen2.5-coder:32b").externalLaunchTargets.some((t) => t.label === "Open in OpenWebUI")).toBe(true);
  });

  it("REQ-INV-004: the unsafe pickle in the journey world stays blocked end-to-end", async () => {
    const { sys } = await runJourney();
    const trojan = byFile((await sys.inventory.getInventorySnapshot()).models, "trojan.pt");
    expect(trojan).toMatchObject({ securityScanStatus: "unsafe", securityScanTag: "pickle-unsafe" });
    const err = await sys.inventory.transitionLifecycle({ modelId: trojan.id, action: "load" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContractDomainError);
    expect((err as ContractDomainError).code).toBe("UNSAFE_MODEL_BLOCKED");
  });

  it("REQ-INV-008 / REQ-INT-006 / REQ-CHAT-005 / REQ-ECO-001: all durable state survives a process restart", async () => {
    const { oldTiny, newTinyId, sessionId, turnId, winnerId } = await runJourney();
    const sys2 = await restart();
    const snapshot = await sys2.inventory.getInventorySnapshot();
    const old = snapshot.models.find((m) => m.id === oldTiny.id);
    expect(old?.note?.markdown).toBe(SECRET_NOTE);
    expect(old?.deprecationState).toBe("deprecated");
    expect(snapshot.models.some((m) => m.id === newTinyId)).toBe(true);
    expect((await sys2.ingestion.listJobs()).some((j) => j.resultingModelId === newTinyId && j.status === "completed")).toBe(true);
    const turn = (await sys2.arena.getSession(sessionId)).turns.find((t) => t.id === turnId);
    expect(turn?.vote).toEqual({ kind: "model", winnerModelId: winnerId });
    const links = await sys2.ecosystem.listLinks();
    expect(links.some((l) => l.slug === "comfyui")).toBe(true);
    expect(links.some((l) => l.slug === "openwebui")).toBe(true);
  });
});

/* ========================================================================== */

describe("REQ-INV-001 REQ-INT-002 REQ-ING-001 REQ-CHAT-003 REQ-ECO-002 — telemetry contract", () => {
  it("REQ-INV-001 / REQ-INT-001 / REQ-ING-001 / REQ-CHAT-003 / REQ-ECO-002: every in-memory telemetry envelope and attribute payload matches its schema", async () => {
    const { sys } = await runJourney();
    const events = sys.telemetry.getRecentEvents(10_000);
    const seen = new Set<TelemetryEventName>();
    for (const event of events) {
      const envelope = TelemetryEnvelopeSchema.safeParse(event);
      expect(envelope.success, envelope.success ? "" : envelope.error.message).toBe(true);
      expect(event.trace_id).toMatch(/^[0-9a-f]{32}$/);
      expect(event.span_id).toMatch(/^[0-9a-f]{16}$/);
      expect(event.capability).toBe(EVENT_CAPABILITY[event.event_name]);
      const attrs = EVENT_ATTRS[event.event_name].safeParse(event.attributes);
      expect(attrs.success, `${event.event_name}: ${attrs.success ? "" : attrs.error.message}`).toBe(true);
      seen.add(event.event_name);
    }
    for (const name of [
      "inventory.refresh.completed",
      "security.malware_scan.completed",
      "intelligence.classify.completed",
      "intelligence.deprecation.evaluated",
      "ingestion.link.resolved",
      "ingestion.job.state_changed",
      "arena.turn.completed",
      "ecosystem.probe.completed",
    ] as const) {
      expect(seen.has(name), `missing telemetry event ${name}`).toBe(true);
    }
  });

  it("REQ-INV-001 / REQ-CHAT-003: getRecentEvents honours its limit and returns a subset of recorded events", async () => {
    const { sys } = await runJourney();
    const all = sys.telemetry.getRecentEvents(10_000);
    const recent = sys.telemetry.getRecentEvents(3);
    expect(all.length).toBeGreaterThan(3);
    expect(recent).toHaveLength(3);
    const allSpans = new Set(all.map((e) => e.span_id));
    for (const e of recent) expect(allSpans.has(e.span_id)).toBe(true);
  });

  it("REQ-INV-001 / REQ-ECO-002: telemetry is persisted as JSONL envelopes at telemetryLogPath", async () => {
    const { sys } = await runJourney();
    await sys.close();
    system = undefined;
    expect(fs.existsSync(ws.telemetryLogPath)).toBe(true);
    const lines = fs.readFileSync(ws.telemetryLogPath, "utf8").split("\n").filter((l) => l.trim().length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const parsed = TelemetryEnvelopeSchema.safeParse(JSON.parse(line));
      expect(parsed.success, line).toBe(true);
    }
  });

  it("REQ-INT-002 / CONST-PRIV-001: private notes and chat prompts never leave the host or leak into telemetry", async () => {
    ports.llmClassifier.mode = { kind: "respond", category: "general_purpose", confidence: 0.9, source: "cloud_fallback", estimatedCloudCostUsd: 0.001 };
    writeModelFile(ws.scanDir, "custom-exp-v2.gguf", ggufValidBytes());
    const { sys } = await runJourney();
    const ambiguous = byFile((await sys.inventory.getInventorySnapshot()).models, "custom-exp-v2.gguf");
    await sys.inventory.saveModelNote({ modelId: ambiguous.id, markdown: SECRET_NOTE, tags: [] });
    await sys.categorization.classifyModel(ambiguous.id);

    const outbound = JSON.stringify({
      classifier: ports.llmClassifier.calls,
      hfSearch: ports.huggingFace.searchCalls,
      hfMeta: ports.huggingFace.metadataCalls,
      x: ports.xSyndication.calls,
    });
    expect(outbound).not.toContain("CONFIDENTIAL-e2e-note-5521");
    expect(outbound).not.toContain("PRIVATE-PROMPT-9134");

    const telemetryDump = JSON.stringify(sys.telemetry.getRecentEvents(10_000));
    expect(telemetryDump).not.toContain("CONFIDENTIAL-e2e-note-5521");
    expect(telemetryDump).not.toContain("PRIVATE-PROMPT-9134");
  });

  it("REQ-INT-002 / CONST-COST-001: with cloud fallback unused, total reported external spend is $0.00", async () => {
    const { sys } = await runJourney();
    const spend = sys.telemetry
      .getRecentEvents(10_000)
      .map((e) => e.attributes["estimated_cloud_cost_usd"])
      .filter((v): v is number => typeof v === "number")
      .reduce((a, b) => a + b, 0);
    expect(spend).toBe(0);
  });
});

/* ========================================================================== */

describe("REQ-INV-004 REQ-INV-008 REQ-CHAT-001 REQ-ING-005 REQ-ECO-001 — domain error contract", () => {
  it("REQ-INV-004 / REQ-INV-008 / REQ-CHAT-001 / REQ-ING-005 / REQ-ECO-001: every rejection is a ContractDomainError with a contract error code", async () => {
    seedWorld();
    ports.hostProbe.freeDiskBytes = 1 * GiB;
    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();
    const trojan = byFile(models, "trojan.pt");
    const tiny = byFile(models, "TinyLlama-1.1B-Q4_K_M.gguf");
    const preview = await sys.ingestion.resolveInput(`https://huggingface.co/${TINY_REPO}`);

    const failures: Array<Promise<unknown>> = [
      sys.inventory.transitionLifecycle({ modelId: trojan.id, action: "load" }),
      sys.inventory.getModelById("missing"),
      sys.inventory.deleteModelWeights({ modelId: tiny.id, confirmDeleteWeights: false, confirmedModelId: tiny.id }),
      sys.arena.createSession({ modelIds: [] }),
      sys.arena.getSession("missing"),
      sys.arena.voteTurn({ turnId: "missing", vote: { kind: "tie" } }),
      sys.ingestion.getJob("missing"),
      sys.ingestion.startDownload({ jobId: preview.job.id }),
      sys.ecosystem.deleteLink("missing"),
      sys.ecosystem.launchExternalApp("missing", 500),
    ];
    for (const failure of failures) {
      const err = await failure.then(
        () => new Error("expected rejection"),
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ContractDomainError);
      const domain = err as ContractDomainError;
      expect(ContractErrorCodeSchema.safeParse(domain.code).success).toBe(true);
      expect(domain.name).toBe("ContractDomainError");
      expect(domain.message.length).toBeGreaterThan(0);
    }
    expect(fs.existsSync(tiny.filePath ?? "")).toBe(true);
    expect(ports.huggingFace.downloadCalls).toHaveLength(0);
  });
});
