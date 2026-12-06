/**
 * Capability: chat_and_arena (REQ-CHAT-001 .. REQ-CHAT-005)
 * Spec: specs/03_business_logic/chat_and_arena.ears.md
 */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ArenaSessionSchema,
  ArenaTurnCompletedAttrsSchema,
  ArenaTurnSchema,
  type ArenaStreamDeltaEvent,
  type CreateLocalModelSystem,
  type LocalModelSystem,
  type ModelRecord,
  type SystemConfig,
} from "../../contracts/index.js";
// @ts-ignore TS2307 until Stage 7: types/system-entry.d.ts declares a relative ambient module name (TS2436), so this import cannot resolve before src/system.ts exists. The binding is re-typed against the contract below.
import { createLocalModelSystem as createLocalModelSystemImpl } from "../../src/system.js";
import {
  GiB,
  approxEqual,
  buildConfig,
  byFile,
  byOllamaName,
  createMockPorts,
  createTempWorkspace,
  expectDomainError,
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

const CHAT_MODELS = ["llama3.1:8b", "qwen2.5:14b", "mistral:7b", "gemma2:9b", "phi4:14b"] as const;

function addChatModels(names: readonly string[], sizeBytes = 5 * GiB): void {
  for (const name of names) ports.ollama.addModel({ name, sizeBytes, family: name.split(":")[0], parameterSize: "8B", quantizationLevel: "Q4_K_M" });
}

async function bootWithModels(names: readonly string[], sizeBytes?: number): Promise<{ sys: LocalModelSystem; models: ModelRecord[] }> {
  addChatModels(names, sizeBytes);
  const sys = await boot();
  const snapshot = await sys.inventory.refreshInventory();
  return { sys, models: names.map((n) => byOllamaName(snapshot.models, n)) };
}

async function attemptTurn(sys: LocalModelSystem, modelIds: readonly string[], prompt = "Compare yourselves") {
  const session = await sys.arena.createSession({ modelIds });
  return sys.arena.executeTurn({ sessionId: session.id, prompt });
}

/* ========================================================================== */

describe("REQ-CHAT-001 — Single-model & 2-to-4 model ArenaSession bounds", () => {
  it("REQ-CHAT-001: starting an ArenaSession with 5 models is rejected (1 <= model_count <= 4)", async () => {
    const { sys, models } = await bootWithModels(CHAT_MODELS);
    await expectDomainError(sys.arena.createSession({ modelIds: models.map((m) => m.id) }), ["INVALID_ARENA_MODEL_COUNT", "VALIDATION_ERROR"]);
    expect(await sys.arena.listSessions()).toHaveLength(0);
  });

  it("REQ-CHAT-001: starting an ArenaSession with 0 models is rejected", async () => {
    const { sys } = await bootWithModels(CHAT_MODELS);
    await expectDomainError(sys.arena.createSession({ modelIds: [] }), ["INVALID_ARENA_MODEL_COUNT", "VALIDATION_ERROR"]);
  });

  it("REQ-CHAT-001: duplicate model selections are rejected (models must be distinct)", async () => {
    const { sys, models } = await bootWithModels(CHAT_MODELS);
    const a = models[0] as ModelRecord;
    await expectDomainError(sys.arena.createSession({ modelIds: [a.id, a.id] }), ["INVALID_ARENA_MODEL_COUNT", "VALIDATION_ERROR"]);
  });

  it.each([1, 2, 3, 4])("REQ-CHAT-001: an ArenaSession with %i distinct runnable model(s) is accepted", async (count) => {
    const { sys, models } = await bootWithModels(CHAT_MODELS);
    const ids = models.slice(0, count).map((m) => m.id);
    const session = await sys.arena.createSession({ title: `arena-${count}`, modelIds: ids });
    expect(ArenaSessionSchema.safeParse(session).success).toBe(true);
    expect(session.modelIds).toEqual(ids);
    expect(session.turns).toHaveLength(0);
    expect((await sys.arena.listSessions()).map((s) => s.id)).toContain(session.id);
    expect((await sys.arena.getSession(session.id)).modelIds).toEqual(ids);
  });

  it("REQ-CHAT-001: non-text/vision models (image_generation, embedding) cannot join an ArenaSession", async () => {
    writeModelFile(ws.scanDir, "flux1-dev.safetensors", safetensorsValidBytes());
    writeModelFile(ws.scanDir, "nomic-embed-text-v1.5.Q8_0.gguf", ggufValidBytes());
    addChatModels(["llama3.1:8b"]);
    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();
    const chat = byOllamaName(models, "llama3.1:8b");
    await expectDomainError(
      sys.arena.createSession({ modelIds: [chat.id, byFile(models, "flux1-dev.safetensors").id] }),
      ["VALIDATION_ERROR", "INVALID_ARENA_MODEL_COUNT"],
    );
    await expectDomainError(
      sys.arena.createSession({ modelIds: [byFile(models, "nomic-embed-text-v1.5.Q8_0.gguf").id] }),
      ["VALIDATION_ERROR", "INVALID_ARENA_MODEL_COUNT"],
    );
  });

  it("REQ-CHAT-001: unknown model IDs fail with MODEL_NOT_FOUND and unknown sessions with ARENA_SESSION_NOT_FOUND", async () => {
    const { sys, models } = await bootWithModels(["llama3.1:8b"]);
    await expectDomainError(sys.arena.createSession({ modelIds: [(models[0] as ModelRecord).id, "ghost-model"] }), "MODEL_NOT_FOUND");
    await expectDomainError(sys.arena.getSession("ghost-session"), "ARENA_SESSION_NOT_FOUND");
    await expectDomainError(sys.arena.executeTurn({ sessionId: "ghost-session", prompt: "hi" }), "ARENA_SESSION_NOT_FOUND");
  });

  it("REQ-CHAT-001: a single-model chat session can be continued across multiple turns and forwards vision attachments", async () => {
    const { sys, models } = await bootWithModels(["llava:13b"]);
    const session = await sys.arena.createSession({ modelIds: [(models[0] as ModelRecord).id] });
    await sys.arena.executeTurn({ sessionId: session.id, prompt: "first" });
    const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const second = await sys.arena.executeTurn({ sessionId: session.id, prompt: "describe this", imageAttachmentBase64: image });
    expect(second.imageAttachmentBase64).toBe(image);
    expect(ports.ollama.chat.calls.at(-1)?.imageAttachmentBase64).toBe(image);
    const reloaded = await sys.arena.getSession(session.id);
    expect(reloaded.turns.map((t) => t.prompt)).toEqual(["first", "describe this"]);
  });
});

/* ========================================================================== */

describe("REQ-CHAT-002 — Strict simultaneous MemoryBudget fit gate (no sequential fallback)", () => {
  const BIG = ["llama3.3:70b", "qwen2.5:72b", "deepseek-r1:70b"] as const;
  const SIZE_FOR_45GIB = 37.5 * GiB; // 1.2 x 37.5 GiB = 45 GiB estimated footprint

  it("REQ-CHAT-002: 3 x 45 GiB (135 GiB > 112 GiB) is rejected upfront with MEMORY_BUDGET_EXCEEDED and nothing is loaded or run", async () => {
    const { sys, models } = await bootWithModels(BIG, SIZE_FOR_45GIB);
    for (const m of models) expect(approxEqual(m.estimatedRamBytes, 45 * GiB, 0.01)).toBe(true);

    const err = await expectDomainError(attemptTurn(sys, models.map((m) => m.id)), "MEMORY_BUDGET_EXCEEDED");
    expect(err.metadata).toBeDefined();
    expect(ports.ollama.chat.calls).toHaveLength(0);
    expect(ports.ollama.keepAliveCalls.filter((c) => c.keepAlive === "-1")).toHaveLength(0);
    expect(ports.ollama.running.size).toBe(0);
    expect(ports.llamaCpp.startCalls).toHaveLength(0);
  });

  it("REQ-CHAT-002: other running models outside the session count toward the ceiling and are listed as remediation", async () => {
    addChatModels(["llama3.1:8b"], 25 * GiB);
    ports.ollama.setRunning("llama3.1:8b", 30 * GiB);
    const { sys, models } = await bootWithModels(BIG.slice(0, 2), SIZE_FOR_45GIB); // 90 GiB + 30 GiB running = 120 GiB
    const err = await expectDomainError(attemptTurn(sys, models.map((m) => m.id)), "MEMORY_BUDGET_EXCEEDED");
    expect(JSON.stringify({ message: err.message, metadata: err.metadata })).toContain("llama3.1:8b");
    expect(ports.ollama.chat.calls).toHaveLength(0);
  });

  it("REQ-CHAT-002: selected models already running are not double-counted (2 x 45 GiB running = 90 GiB fits)", async () => {
    addChatModels(BIG.slice(0, 2), SIZE_FOR_45GIB);
    for (const name of BIG.slice(0, 2)) ports.ollama.setRunning(name, 45 * GiB);
    const sys = await boot();
    const snapshot = await sys.inventory.refreshInventory();
    const ids = BIG.slice(0, 2).map((n) => byOllamaName(snapshot.models, n).id);
    const turn = await attemptTurn(sys, ids);
    expect(turn.panes.every((p) => p.status === "completed")).toBe(true);
  });

  it("REQ-CHAT-002: never falls back to sequential execution — no chat stream starts for any over-budget model", async () => {
    const { sys, models } = await bootWithModels(BIG, SIZE_FOR_45GIB);
    const session = await sys.arena.createSession({ modelIds: models.map((m) => m.id) }).catch(() => null);
    if (session) {
      const events: ArenaStreamDeltaEvent[] = [];
      await expectDomainError(
        sys.arena.executeTurn({ sessionId: session.id, prompt: "hi", onEvent: (e) => events.push(e) }),
        "MEMORY_BUDGET_EXCEEDED",
      );
      expect(events.filter((e) => e.kind === "delta")).toHaveLength(0);
      expect((await sys.arena.getSession(session.id)).turns.every((t) => t.panes.every((p) => p.status !== "completed"))).toBe(true);
    }
    expect(ports.ollama.chat.calls).toHaveLength(0);
  });
});

/* ========================================================================== */

describe("REQ-CHAT-003 — Concurrent streaming & per-model ArenaTurn telemetry", () => {
  const THREE = ["llama3.1:70b-a", "qwen2.5:32b-b", "mistral-small:24b-c"] as const;

  function scriptTokens(): void {
    for (const name of THREE) {
      ports.ollama.chat.behaviors.set(name, { kind: "tokens", tokens: ["The", " answer", " is", ` ${name}`, "."], firstTokenDelayMs: 20, interTokenDelayMs: 15 });
    }
  }

  it("REQ-CHAT-003: 3 models (54 GiB <= 112 GiB) stream concurrently and persist TTFT, tok/s, total tokens and status", async () => {
    scriptTokens();
    const { sys, models } = await bootWithModels(THREE, 15 * GiB); // 18 GiB each
    const session = await sys.arena.createSession({ modelIds: models.map((m) => m.id) });
    const events: ArenaStreamDeltaEvent[] = [];
    const turn = await sys.arena.executeTurn({ sessionId: session.id, prompt: "What is 6 x 7?", onEvent: (e) => events.push(e) });

    expect(ArenaTurnSchema.safeParse(turn).success).toBe(true);
    expect(ports.ollama.chat.maxInFlight).toBe(3);
    expect(turn.panes).toHaveLength(3);
    expect(turn.completedAt).not.toBeNull();
    for (const model of models) {
      const pane = turn.panes.find((p) => p.modelId === model.id);
      expect(pane).toBeDefined();
      expect(pane?.status).toBe("completed");
      expect(pane?.responseText).toBe(`The answer is ${model.name}.`);
      expect(pane?.timeToFirstTokenMs).not.toBeNull();
      expect(pane?.timeToFirstTokenMs ?? -1).toBeGreaterThanOrEqual(0);
      expect(pane?.tokensPerSecond ?? 0).toBeGreaterThan(0);
      expect(pane?.totalTokens ?? 0).toBeGreaterThan(0);
      expect(pane?.errorMessage).toBeNull();
      expect(events.filter((e) => e.modelId === model.id && e.kind === "delta").length).toBeGreaterThanOrEqual(1);
      expect(events.some((e) => e.modelId === model.id && e.kind === "completed")).toBe(true);
      expect(events.every((e) => e.sessionId === session.id && e.turnId === turn.id)).toBe(true);
    }
  });

  it("REQ-CHAT-003: every selected model is in RuntimeState=running after the turn", async () => {
    scriptTokens();
    const { sys, models } = await bootWithModels(THREE, 15 * GiB);
    await attemptTurn(sys, models.map((m) => m.id));
    for (const model of models) expect((await sys.inventory.getModelById(model.id)).runtimeState).toBe("running");
  });

  it("REQ-CHAT-003: turn results are persisted in SQLite and survive a restart", async () => {
    scriptTokens();
    const { sys, models } = await bootWithModels(THREE, 15 * GiB);
    const session = await sys.arena.createSession({ modelIds: models.map((m) => m.id) });
    const turn = await sys.arena.executeTurn({ sessionId: session.id, prompt: "persist me" });

    const sys2 = await restart();
    const reloaded = await sys2.arena.getSession(session.id);
    const persisted = reloaded.turns.find((t) => t.id === turn.id);
    expect(persisted).toBeDefined();
    expect(persisted?.prompt).toBe("persist me");
    for (const pane of turn.panes) {
      const p = persisted?.panes.find((x) => x.modelId === pane.modelId);
      expect(p).toMatchObject({
        status: "completed",
        responseText: pane.responseText,
        timeToFirstTokenMs: pane.timeToFirstTokenMs,
        tokensPerSecond: pane.tokensPerSecond,
        totalTokens: pane.totalTokens,
      });
    }
  });

  it("REQ-CHAT-003: arena.turn.completed telemetry reports model_count, combined RAM and per-pane metrics", async () => {
    scriptTokens();
    const { sys, models } = await bootWithModels(THREE, 15 * GiB);
    const turn = await attemptTurn(sys, models.map((m) => m.id));
    const attrs = telemetryEvents(sys, "arena.turn.completed")
      .map((e) => ArenaTurnCompletedAttrsSchema.parse(e.attributes))
      .find((a) => a.turn_id === turn.id);
    expect(attrs).toBeDefined();
    expect(attrs?.model_count).toBe(3);
    expect(approxEqual(attrs?.combined_ram_bytes ?? 0, 54 * GiB, 0.02)).toBe(true);
    expect(attrs?.pane_metrics).toHaveLength(3);
    for (const m of attrs?.pane_metrics ?? []) expect(m.status).toBe("completed");
  });

  it("REQ-CHAT-003: mixed backends — an unloaded llama_cpp GGUF is started and streams alongside an Ollama model", async () => {
    const ggufPath = writeModelFile(ws.scanDir, "Mistral-7B-Instruct-v0.3-Q4_K_M.gguf", ggufValidBytes());
    ports.llamaCpp.chat.behaviors.set(path.basename(ggufPath), { kind: "tokens", tokens: ["llama", "cpp"] });
    addChatModels(["llama3.1:8b"]);
    const sys = await boot();
    const { models } = await sys.inventory.refreshInventory();
    const gguf = byFile(models, "Mistral-7B-Instruct-v0.3-Q4_K_M.gguf");
    const ollama = byOllamaName(models, "llama3.1:8b");

    const turn = await attemptTurn(sys, [gguf.id, ollama.id]);
    expect(ports.llamaCpp.startCalls).toContain(ggufPath);
    expect(turn.panes.find((p) => p.modelId === gguf.id)).toMatchObject({ status: "completed", responseText: "llamacpp" });
    expect(turn.panes.find((p) => p.modelId === ollama.id)?.status).toBe("completed");
  });
});

/* ========================================================================== */

describe("REQ-CHAT-004 — Per-pane fault & TTFT timeout isolation", () => {
  const ABC = ["model-a:7b", "model-b:7b", "model-c:7b"] as const;

  it("REQ-CHAT-004: a stalled pane times out (ttftTimeoutMs=120) while surviving panes complete and persist", async () => {
    ports.ollama.chat.behaviors.set("model-a:7b", { kind: "tokens", tokens: ["A1", "A2"], firstTokenDelayMs: 10 });
    ports.ollama.chat.behaviors.set("model-b:7b", { kind: "stall" });
    ports.ollama.chat.behaviors.set("model-c:7b", { kind: "tokens", tokens: ["C1", "C2"], firstTokenDelayMs: 10 });
    const { sys, models } = await bootWithModels(ABC);
    const [a, b, c] = models as [ModelRecord, ModelRecord, ModelRecord];
    const session = await sys.arena.createSession({ modelIds: [a.id, b.id, c.id] });
    const events: ArenaStreamDeltaEvent[] = [];

    const t0 = performance.now();
    const turn = await sys.arena.executeTurn({ sessionId: session.id, prompt: "race", ttftTimeoutMs: 120, onEvent: (e) => events.push(e) });
    expect(performance.now() - t0).toBeLessThan(1000);

    const paneB = turn.panes.find((p) => p.modelId === b.id);
    expect(["timeout", "error"]).toContain(paneB?.status);
    expect(paneB?.timeToFirstTokenMs).toBeNull();
    expect(paneB?.errorMessage).toBeTruthy();
    expect(turn.panes.find((p) => p.modelId === a.id)).toMatchObject({ status: "completed", responseText: "A1A2" });
    expect(turn.panes.find((p) => p.modelId === c.id)).toMatchObject({ status: "completed", responseText: "C1C2" });
    expect(events.some((e) => e.modelId === b.id && (e.kind === "timeout" || e.kind === "error"))).toBe(true);

    const persisted = (await sys.arena.getSession(session.id)).turns.find((t) => t.id === turn.id);
    expect(persisted?.panes.find((p) => p.modelId === a.id)?.responseText).toBe("A1A2");
    expect(persisted?.panes.find((p) => p.modelId === c.id)?.responseText).toBe("C1C2");
    expect(["timeout", "error"]).toContain(persisted?.panes.find((p) => p.modelId === b.id)?.status);
  });

  it("REQ-CHAT-004: a pane whose backend crashes mid-stream is errored while the others complete", async () => {
    ports.ollama.chat.behaviors.set("model-b:7b", { kind: "fail", afterTokens: 1, message: "llama runner process has terminated" });
    const { sys, models } = await bootWithModels(ABC);
    const [a, b, c] = models as [ModelRecord, ModelRecord, ModelRecord];
    const turn = await attemptTurn(sys, [a.id, b.id, c.id]);
    const paneB = turn.panes.find((p) => p.modelId === b.id);
    expect(paneB?.status).toBe("error");
    expect(paneB?.errorMessage).toBeTruthy();
    expect(turn.panes.find((p) => p.modelId === a.id)?.status).toBe("completed");
    expect(turn.panes.find((p) => p.modelId === c.id)?.status).toBe("completed");
  });

  it("REQ-CHAT-004: the default TTFT bound (60000ms) does not time out a model whose first token arrives after 300ms", async () => {
    ports.ollama.chat.behaviors.set("model-a:7b", { kind: "tokens", tokens: ["slow", " start"], firstTokenDelayMs: 300 });
    const { sys, models } = await bootWithModels(ABC.slice(0, 2));
    const turn = await attemptTurn(sys, models.map((m) => m.id));
    expect(turn.panes.every((p) => p.status === "completed")).toBe(true);
    expect(turn.panes.find((p) => p.modelId === (models[0] as ModelRecord).id)?.timeToFirstTokenMs ?? 0).toBeGreaterThanOrEqual(250);
  });

  it("REQ-CHAT-004: a timed-out pane can be retried in a subsequent turn once the backend recovers", async () => {
    ports.ollama.chat.behaviors.set("model-b:7b", { kind: "stall" });
    const { sys, models } = await bootWithModels(ABC.slice(0, 2));
    const session = await sys.arena.createSession({ modelIds: models.map((m) => m.id) });
    const first = await sys.arena.executeTurn({ sessionId: session.id, prompt: "try", ttftTimeoutMs: 120 });
    expect(first.panes.some((p) => p.status === "timeout" || p.status === "error")).toBe(true);

    ports.ollama.chat.behaviors.delete("model-b:7b");
    const retry = await sys.arena.executeTurn({ sessionId: session.id, prompt: "try", ttftTimeoutMs: 1000 });
    expect(retry.panes.every((p) => p.status === "completed")).toBe(true);
  });
});

/* ========================================================================== */

describe("REQ-CHAT-005 — Preference voting & transcript export", () => {
  async function completedTwoModelTurn() {
    ports.ollama.chat.behaviors.set("alpha:7b", { kind: "tokens", tokens: ["Alpha", " says", " 42"] });
    ports.ollama.chat.behaviors.set("beta:7b", { kind: "tokens", tokens: ["Beta", " says", " 41"] });
    const { sys, models } = await bootWithModels(["alpha:7b", "beta:7b", "gamma:7b"]);
    const [a, b, c] = models as [ModelRecord, ModelRecord, ModelRecord];
    const session = await sys.arena.createSession({ title: "Answer duel", modelIds: [a.id, b.id] });
    const turn = await sys.arena.executeTurn({ sessionId: session.id, prompt: "What is the answer to everything?" });
    return { sys, a, b, c, session, turn };
  }

  it("REQ-CHAT-005: winner vote is persisted on the ArenaTurn, can be updated, and survives restart", async () => {
    const { sys, a, session, turn } = await completedTwoModelTurn();
    const voted = await sys.arena.voteTurn({ turnId: turn.id, vote: { kind: "model", winnerModelId: a.id } });
    expect(voted.vote).toEqual({ kind: "model", winnerModelId: a.id });

    const tie = await sys.arena.voteTurn({ turnId: turn.id, vote: { kind: "tie" } });
    expect(tie.vote).toEqual({ kind: "tie" });
    const allBad = await sys.arena.voteTurn({ turnId: turn.id, vote: { kind: "all_bad" } });
    expect(allBad.vote).toEqual({ kind: "all_bad" });
    await sys.arena.voteTurn({ turnId: turn.id, vote: { kind: "model", winnerModelId: a.id } });

    const sys2 = await restart();
    const reloaded = (await sys2.arena.getSession(session.id)).turns.find((t) => t.id === turn.id);
    expect(reloaded?.vote).toEqual({ kind: "model", winnerModelId: a.id });
  });

  it("REQ-CHAT-005: a winner that did not participate in the turn is rejected", async () => {
    const { sys, c, turn } = await completedTwoModelTurn();
    await expectDomainError(sys.arena.voteTurn({ turnId: turn.id, vote: { kind: "model", winnerModelId: c.id } }), "VALIDATION_ERROR");
  });

  it("REQ-CHAT-005: voting on an unknown turn fails with ARENA_TURN_NOT_FOUND", async () => {
    const { sys } = await completedTwoModelTurn();
    await expectDomainError(sys.arena.voteTurn({ turnId: "ghost-turn", vote: { kind: "tie" } }), "ARENA_TURN_NOT_FOUND");
  });

  it("REQ-CHAT-005: voting is not available on a single-model chat turn (requires >= 2 responses)", async () => {
    const { sys, a } = await completedTwoModelTurn();
    const solo = await sys.arena.createSession({ modelIds: [a.id] });
    const turn = await sys.arena.executeTurn({ sessionId: solo.id, prompt: "solo" });
    await expectDomainError(sys.arena.voteTurn({ turnId: turn.id, vote: { kind: "model", winnerModelId: a.id } }), "VALIDATION_ERROR");
  });

  it("REQ-CHAT-005: Markdown export contains prompts, responses, TTFT, tok/s and vote metadata", async () => {
    const { sys, a, session, turn } = await completedTwoModelTurn();
    await sys.arena.voteTurn({ turnId: turn.id, vote: { kind: "model", winnerModelId: a.id } });
    const md = await sys.arena.exportSession(session.id, "markdown");
    expect(md).toContain("What is the answer to everything?");
    expect(md).toContain("Alpha says 42");
    expect(md).toContain("Beta says 41");
    expect(md).toContain("alpha:7b");
    expect(md).toContain("beta:7b");
    expect(md).toMatch(/TTFT|time to first token/i);
    expect(md).toMatch(/tok\/s|tokens\/s|tokens per second/i);
    expect(md).toMatch(/vote|winner/i);
  });

  it("REQ-CHAT-005: JSON export is structured and round-trips session, turns, panes and vote", async () => {
    const { sys, a, session, turn } = await completedTwoModelTurn();
    await sys.arena.voteTurn({ turnId: turn.id, vote: { kind: "model", winnerModelId: a.id } });
    const raw = await sys.arena.exportSession(session.id, "json");
    const parsed: unknown = JSON.parse(raw);
    const serialized = JSON.stringify(parsed);
    expect(serialized).toContain(session.id);
    expect(serialized).toContain(turn.id);
    expect(serialized).toContain("What is the answer to everything?");
    expect(serialized).toContain("Alpha says 42");
    expect(serialized).toContain(a.id);
    const asSession = ArenaSessionSchema.safeParse(parsed);
    const wrapped = parsed && typeof parsed === "object" && "session" in parsed ? ArenaSessionSchema.safeParse((parsed as { session: unknown }).session) : null;
    expect(asSession.success || wrapped?.success === true).toBe(true);
  });

  it("REQ-CHAT-005: deleting a session removes it from listings and subsequent reads/exports fail", async () => {
    const { sys, session } = await completedTwoModelTurn();
    await sys.arena.deleteSession(session.id);
    expect((await sys.arena.listSessions()).map((s) => s.id)).not.toContain(session.id);
    await expectDomainError(sys.arena.getSession(session.id), "ARENA_SESSION_NOT_FOUND");
    await expectDomainError(sys.arena.exportSession(session.id, "markdown"), "ARENA_SESSION_NOT_FOUND");
    const sys2 = await restart();
    await expectDomainError(sys2.arena.getSession(session.id), "ARENA_SESSION_NOT_FOUND");
  });
});
