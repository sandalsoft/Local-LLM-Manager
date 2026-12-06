import { randomUUID } from "node:crypto";
import {
  ContractDomainError,
  type ArenaOrchestratorContract,
  type ArenaPaneResult,
  type ArenaSession,
  type ArenaStreamDeltaEvent,
  type ArenaTurn,
  type ArenaVoteChoice,
  type LlamaCppPortContract,
  type ModelRecord,
  type OllamaPortContract,
  type TelemetryEmitterContract,
} from "../../../contracts/index.js";
import type { LocalSqliteStore } from "../db/sqlite.js";
import type { InventoryService } from "./inventory-service.js";

const DEFAULT_TTFT_TIMEOUT_MS = 60000;

export class ArenaService implements ArenaOrchestratorContract {
  constructor(
    private readonly store: LocalSqliteStore,
    private readonly inventoryService: InventoryService,
    private readonly ollamaPort: OllamaPortContract,
    private readonly llamaCppPort: LlamaCppPortContract,
    private readonly telemetry: TelemetryEmitterContract,
  ) {}

  public async createSession(params: {
    readonly title?: string;
    readonly modelIds: readonly string[];
  }): Promise<ArenaSession> {
    // REQ-CHAT-001: 1 to 4 distinct runnable models
    if (params.modelIds.length < 1 || params.modelIds.length > 4) {
      throw new ContractDomainError({
        code: "INVALID_ARENA_MODEL_COUNT",
        requirementId: "REQ-CHAT-001",
        message: `ArenaSession requires between 1 and 4 models (received ${params.modelIds.length}).`,
      });
    }

    const uniqueIds = new Set(params.modelIds);
    if (uniqueIds.size !== params.modelIds.length) {
      throw new ContractDomainError({
        code: "INVALID_ARENA_MODEL_COUNT",
        requirementId: "REQ-CHAT-001",
        message: "ArenaSession modelIds must be distinct.",
      });
    }

    const CHAT_CAPABLE_CATEGORIES = new Set([
      "general_purpose",
      "coding",
      "reasoning",
      "vision",
    ]);

    const models: ModelRecord[] = [];
    for (const id of params.modelIds) {
      const m = await this.inventoryService.getModelById(id);
      if (!CHAT_CAPABLE_CATEGORIES.has(m.category)) {
        throw new ContractDomainError({
          code: "VALIDATION_ERROR",
          requirementId: "REQ-CHAT-001",
          message: `Model "${m.name}" has category "${m.category}" and is not a runnable text/vision Arena model.`,
        });
      }
      models.push(m);
    }

    const nowIso = new Date().toISOString();
    const id = `arena-${randomUUID().slice(0, 12)}`;
    const defaultTitle =
      models.length === 1
        ? `Chat: ${models[0]!.name}`
        : `Arena (${models.map((m) => m.name).join(" vs ")})`;

    this.store.upsertArenaSessionMeta({
      id,
      title: params.title?.trim() || defaultTitle,
      modelIds: [...params.modelIds],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    return (await this.getSession(id))!;
  }

  public async getSession(sessionId: string): Promise<ArenaSession> {
    const session = this.store.getArenaSession(sessionId);
    if (!session) {
      throw new ContractDomainError({
        code: "ARENA_SESSION_NOT_FOUND",
        message: `ArenaSession "${sessionId}" not found`,
      });
    }
    return session;
  }

  public async listSessions(): Promise<readonly ArenaSession[]> {
    return this.store.listArenaSessions();
  }

  public async executeTurn(params: {
    readonly sessionId: string;
    readonly prompt: string;
    readonly imageAttachmentBase64?: string | null;
    readonly ttftTimeoutMs?: number;
    readonly onEvent?: (event: ArenaStreamDeltaEvent) => void;
  }): Promise<ArenaTurn> {
    const turnStartMs = performance.now();
    const session = await this.getSession(params.sessionId);
    if (!params.prompt.trim()) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        message: "ArenaTurn prompt cannot be empty",
      });
    }

    const snapshot = await this.inventoryService.getInventorySnapshot();
    const selectedSet = new Set(session.modelIds);

    const selectedModels: ModelRecord[] = [];
    for (const modelId of session.modelIds) {
      const m = await this.inventoryService.getModelById(modelId);
      selectedModels.push(m);
    }

    // REQ-CHAT-002: Strict Simultaneous MemoryBudget Fit Gate (NO sequential fallback!)
    const nonSessionActiveBytes = snapshot.models
      .filter(
        (m) =>
          !selectedSet.has(m.id) &&
          (m.runtimeState === "running" ||
            m.runtimeState === "paused" ||
            m.runtimeState === "loading"),
      )
      .reduce((sum, m) => sum + m.estimatedRamBytes, 0);

    const sessionCombinedBytes = selectedModels.reduce(
      (sum, m) => sum + m.estimatedRamBytes,
      0,
    );
    const totalSimultaneousBytes = nonSessionActiveBytes + sessionCombinedBytes;
    const ceilingBytes = snapshot.memoryBudget.allocatableCeilingBytes;

    if (totalSimultaneousBytes > ceilingBytes) {
      const idleLoadedModels = snapshot.models
        .filter(
          (m) =>
            !selectedSet.has(m.id) &&
            (m.runtimeState === "running" || m.runtimeState === "paused"),
        )
        .map((m) => m.id);

      const smallerAlternatives = snapshot.models
        .filter(
          (m) =>
            !selectedSet.has(m.id) &&
            m.securityScanStatus !== "unsafe" &&
            (m.backend === "ollama" || m.backend === "llama_cpp") &&
            m.estimatedRamBytes <
              Math.max(...selectedModels.map((sm) => sm.estimatedRamBytes)),
        )
        .slice(0, 5)
        .map((m) => ({
          id: m.id,
          name: m.name,
          estimatedRamBytes: m.estimatedRamBytes,
        }));

      throw new ContractDomainError({
        code: "MEMORY_BUDGET_EXCEEDED",
        requirementId: "REQ-CHAT-002",
        message: `Simultaneous Arena memory requirement (${totalSimultaneousBytes} bytes) exceeds MemoryBudget allocatable ceiling (${ceilingBytes} bytes). Unload idle models or choose smaller quantizations; sequential fallback is disabled.`,
        metadata: {
          combinedRequiredBytes: totalSimultaneousBytes,
          sessionCombinedBytes,
          nonSessionActiveBytes,
          allocatableCeilingBytes: ceilingBytes,
          idleLoadedModelIds: idleLoadedModels,
          smallerQuantAlternatives: smallerAlternatives,
        },
      });
    }

    // Ensure all selected models pass security check and transition to running simultaneously
    const runningModels: ModelRecord[] = [];
    for (const m of selectedModels) {
      if (m.runtimeState === "running") {
        runningModels.push(m);
      } else if (m.runtimeState === "paused") {
        runningModels.push(
          await this.inventoryService.transitionLifecycle({
            modelId: m.id,
            action: "resume",
          }),
        );
      } else {
        runningModels.push(
          await this.inventoryService.transitionLifecycle({
            modelId: m.id,
            action: "load",
          }),
        );
      }
    }

    const turnId = `turn-${randomUUID().slice(0, 12)}`;
    const createdAt = new Date().toISOString();
    const ttftTimeoutMs = params.ttftTimeoutMs ?? DEFAULT_TTFT_TIMEOUT_MS;

    // REQ-CHAT-003 & REQ-CHAT-004: Concurrent parallel streaming + per-pane TTFT/error isolation
    const panePromises = runningModels.map((model) =>
      this.streamSinglePane({
        sessionId: session.id,
        turnId,
        model,
        prompt: params.prompt,
        imageAttachmentBase64: params.imageAttachmentBase64 ?? null,
        ttftTimeoutMs,
        onEvent: params.onEvent,
      }),
    );

    const panes = await Promise.all(panePromises);
    const completedAt = new Date().toISOString();

    const turn: ArenaTurn = {
      id: turnId,
      sessionId: session.id,
      prompt: params.prompt,
      imageAttachmentBase64: params.imageAttachmentBase64 ?? null,
      panes,
      vote: null,
      createdAt,
      completedAt,
    };

    this.store.upsertArenaTurn(turn);

    this.telemetry.emit({
      event_name: "arena.turn.completed",
      capability: "chat_and_arena",
      severity: panes.some((p) => p.status === "error" || p.status === "timeout")
        ? "WARN"
        : "INFO",
      duration_ms: Math.round(performance.now() - turnStartMs),
      attributes: {
        session_id: session.id,
        turn_id: turn.id,
        model_count: panes.length,
        combined_ram_bytes: sessionCombinedBytes,
        pane_metrics: panes.map((p) => ({
          model_id: p.modelId,
          ttft_ms: p.timeToFirstTokenMs,
          tokens_per_sec: p.tokensPerSecond,
          status: p.status,
        })),
      },
    });

    return turn;
  }

  private async streamSinglePane(params: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly model: ModelRecord;
    readonly prompt: string;
    readonly imageAttachmentBase64: string | null;
    readonly ttftTimeoutMs: number;
    readonly onEvent?: (event: ArenaStreamDeltaEvent) => void;
  }): Promise<ArenaPaneResult> {
    const paneStartMs = performance.now();
    const abortController = new AbortController();
    let timedOutBeforeFirstToken = false;
    let firstTokenMs: number | null = null;
    let responseText = "";
    let tokenCount = 0;

    const ttftTimer = setTimeout(() => {
      if (firstTokenMs === null) {
        timedOutBeforeFirstToken = true;
        abortController.abort(new Error("TTFT_TIMEOUT"));
      }
    }, params.ttftTimeoutMs);
    ttftTimer.unref?.();

    const raceTimeoutPromise = new Promise<"TTFT_TIMEOUT">((resolve) => {
      abortController.signal.addEventListener(
        "abort",
        () => {
          if (timedOutBeforeFirstToken) resolve("TTFT_TIMEOUT");
        },
        { once: true },
      );
    });

    const consumeStream = async (): Promise<"COMPLETED"> => {
      const iterable =
        params.model.backend === "ollama"
          ? this.ollamaPort.streamChat({
              modelName: params.model.name,
              prompt: params.prompt,
              imageAttachmentBase64: params.imageAttachmentBase64,
              signal: abortController.signal,
            })
          : this.llamaCppPort.streamChat({
              pid: params.model.processPid ?? 0,
              modelPath: params.model.filePath ?? "",
              prompt: params.prompt,
              imageAttachmentBase64: params.imageAttachmentBase64,
              signal: abortController.signal,
            });

      for await (const chunk of iterable) {
        if (timedOutBeforeFirstToken) break;
        if (chunk.tokenDelta.length > 0) {
          if (firstTokenMs === null) {
            firstTokenMs = Math.round(performance.now() - paneStartMs);
            clearTimeout(ttftTimer);
          }
          responseText += chunk.tokenDelta;
          tokenCount += Math.max(
            1,
            chunk.tokenDelta.trim().split(/\s+/).filter(Boolean).length,
          );
          params.onEvent?.({
            sessionId: params.sessionId,
            turnId: params.turnId,
            modelId: params.model.id,
            kind: "delta",
            tokenDelta: chunk.tokenDelta,
          });
        }
        if (chunk.done) break;
      }
      return "COMPLETED";
    };

    try {
      const outcome = await Promise.race([consumeStream(), raceTimeoutPromise]);
      clearTimeout(ttftTimer);

      if (outcome === "TTFT_TIMEOUT" || timedOutBeforeFirstToken) {
        const timeoutPane: ArenaPaneResult = {
          modelId: params.model.id,
          modelName: params.model.name,
          status: "timeout",
          responseText,
          timeToFirstTokenMs: null,
          tokensPerSecond: 0,
          totalTokens: tokenCount,
          estimatedRamBytes: params.model.estimatedRamBytes,
          errorMessage: `No first token received within ${params.ttftTimeoutMs}ms`,
        };
        params.onEvent?.({
          sessionId: params.sessionId,
          turnId: params.turnId,
          modelId: params.model.id,
          kind: "timeout",
          paneResult: timeoutPane,
        });
        return timeoutPane;
      }

      const elapsedSec = Math.max(0.001, (performance.now() - paneStartMs) / 1000);
      const tokensPerSecond =
        tokenCount > 0 ? Number((tokenCount / elapsedSec).toFixed(2)) : 0;

      const completedPane: ArenaPaneResult = {
        modelId: params.model.id,
        modelName: params.model.name,
        status: "completed",
        responseText,
        timeToFirstTokenMs: firstTokenMs ?? Math.round(performance.now() - paneStartMs),
        tokensPerSecond,
        totalTokens: tokenCount,
        estimatedRamBytes: params.model.estimatedRamBytes,
        errorMessage: null,
      };
      params.onEvent?.({
        sessionId: params.sessionId,
        turnId: params.turnId,
        modelId: params.model.id,
        kind: "completed",
        paneResult: completedPane,
      });
      return completedPane;
    } catch (err) {
      clearTimeout(ttftTimer);
      if (timedOutBeforeFirstToken) {
        const timeoutPane: ArenaPaneResult = {
          modelId: params.model.id,
          modelName: params.model.name,
          status: "timeout",
          responseText,
          timeToFirstTokenMs: null,
          tokensPerSecond: 0,
          totalTokens: tokenCount,
          estimatedRamBytes: params.model.estimatedRamBytes,
          errorMessage: `No first token received within ${params.ttftTimeoutMs}ms`,
        };
        params.onEvent?.({
          sessionId: params.sessionId,
          turnId: params.turnId,
          modelId: params.model.id,
          kind: "timeout",
          paneResult: timeoutPane,
        });
        return timeoutPane;
      }

      const errorPane: ArenaPaneResult = {
        modelId: params.model.id,
        modelName: params.model.name,
        status: "error",
        responseText,
        timeToFirstTokenMs: firstTokenMs,
        tokensPerSecond: 0,
        totalTokens: tokenCount,
        estimatedRamBytes: params.model.estimatedRamBytes,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
      params.onEvent?.({
        sessionId: params.sessionId,
        turnId: params.turnId,
        modelId: params.model.id,
        kind: "error",
        paneResult: errorPane,
      });
      return errorPane;
    }
  }

  public async voteTurn(params: {
    readonly turnId: string;
    readonly vote: ArenaVoteChoice;
  }): Promise<ArenaTurn> {
    const turn = this.store.getArenaTurn(params.turnId);
    if (!turn) {
      throw new ContractDomainError({
        code: "ARENA_TURN_NOT_FOUND",
        message: `ArenaTurn "${params.turnId}" not found`,
      });
    }

    if (turn.panes.length < 2) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        requirementId: "REQ-CHAT-005",
        message: "Preference voting requires an ArenaTurn with at least 2 models.",
      });
    }

    if (params.vote.kind === "model") {
      const winnerModelId = params.vote.winnerModelId;
      const inTurn = turn.panes.some((p) => p.modelId === winnerModelId);
      if (!inTurn) {
        throw new ContractDomainError({
          code: "VALIDATION_ERROR",
          requirementId: "REQ-CHAT-005",
          message: `Winner model "${params.vote.winnerModelId}" did not participate in turn "${turn.id}"`,
        });
      }
    }

    const updated: ArenaTurn = {
      ...turn,
      vote: params.vote,
    };
    this.store.upsertArenaTurn(updated);
    return updated;
  }

  public async exportSession(
    sessionId: string,
    format: "json" | "markdown",
  ): Promise<string> {
    const session = await this.getSession(sessionId);
    if (format === "json") {
      return JSON.stringify(session, null, 2);
    }

    const lines: string[] = [
      `# ${session.title}`,
      ``,
      `- **Session ID:** \`${session.id}\``,
      `- **Models:** ${session.modelIds.map((id) => `\`${id}\``).join(", ")}`,
      `- **Created:** ${session.createdAt}`,
      ``,
    ];

    for (const [idx, turn] of session.turns.entries()) {
      lines.push(`## Turn ${idx + 1}`);
      lines.push(`**Prompt:** ${turn.prompt}`);
      if (turn.vote) {
        const voteDesc =
          turn.vote.kind === "model"
            ? `Winner: \`${turn.vote.winnerModelId}\``
            : turn.vote.kind === "tie"
              ? "Tie"
              : "All Bad";
        lines.push(`**Vote:** ${voteDesc}`);
      }
      lines.push(``);
      for (const pane of turn.panes) {
        lines.push(
          `### ${pane.modelName} (\`${pane.modelId}\`) — ${pane.status}`,
        );
        lines.push(
          `- TTFT: ${pane.timeToFirstTokenMs !== null ? `${pane.timeToFirstTokenMs}ms` : "N/A"} | Throughput: ${pane.tokensPerSecond} tok/s | Tokens: ${pane.totalTokens}`,
        );
        lines.push(``);
        lines.push(pane.responseText || `*(Error: ${pane.errorMessage ?? "none"})*`);
        lines.push(``);
      }
    }

    return lines.join("\n");
  }

  public async deleteSession(sessionId: string): Promise<void> {
    await this.getSession(sessionId);
    this.store.deleteArenaSession(sessionId);
  }
}
