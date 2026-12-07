import {
  BLACKLIST_REMOVAL_ACK_PHRASE,
  isValidBlacklistRemovalAck,
  type AlignmentProfile,
  type ArenaSession,
  type ArenaStreamDeltaEvent,
  type ArenaTurn,
  type ArenaVoteChoice,
  type BlacklistAdditionResult,
  type BlacklistEntry,
  type BlacklistTargetKind,
  type ExternalAppLink,
  type IngestionJob,
  type InventorySnapshot,
  type LinkResolutionPreview,
  type ModelCategory,
  type ModelNote,
  type ModelRecord,
} from "../../contracts/index.js";

export { BLACKLIST_REMOVAL_ACK_PHRASE, isValidBlacklistRemovalAck };

export type {
  AlignmentProfile,
  ArenaSession,
  ArenaStreamDeltaEvent,
  ArenaTurn,
  ArenaVoteChoice,
  BlacklistAdditionResult,
  BlacklistEntry,
  BlacklistTargetKind,
  ExternalAppLink,
  IngestionJob,
  InventorySnapshot,
  LinkResolutionPreview,
  ModelCategory,
  ModelNote,
  ModelRecord,
};

export class ApiClientError extends Error {
  public readonly code: string;
  public readonly metadata: Record<string, unknown>;

  constructor(code: string, message: string, metadata: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.metadata = metadata;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const errObj = (data["error"] ?? {}) as {
      code?: string;
      message?: string;
      metadata?: Record<string, unknown>;
    };
    throw new ApiClientError(
      errObj.code ?? `HTTP_${res.status}`,
      errObj.message ?? `Request failed (${res.status})`,
      errObj.metadata ?? {},
    );
  }
  return data as T;
}

export const api = {
  getInventory: () => requestJson<InventorySnapshot>("/api/inventory"),
  refreshInventory: () =>
    requestJson<InventorySnapshot>("/api/inventory/refresh", { method: "POST" }),
  transitionLifecycle: (params: {
    modelId: string;
    action: "load" | "pause" | "resume" | "unload";
    forceMemoryOverride?: boolean;
  }) =>
    requestJson<ModelRecord>(`/api/models/${encodeURIComponent(params.modelId)}/lifecycle`, {
      method: "POST",
      body: JSON.stringify({
        action: params.action,
        forceMemoryOverride: params.forceMemoryOverride,
      }),
    }),
  grantSecurityOverride: (modelId: string, confirmedSha256: string) =>
    requestJson<ModelRecord>(
      `/api/models/${encodeURIComponent(modelId)}/security-override`,
      {
        method: "POST",
        body: JSON.stringify({ confirmedSha256 }),
      },
    ),
  saveNote: (modelId: string, markdown: string, tags: string[]) =>
    requestJson<ModelNote>(`/api/models/${encodeURIComponent(modelId)}/note`, {
      method: "PUT",
      body: JSON.stringify({ markdown, tags }),
    }),
  setCategory: (modelId: string, category: ModelCategory) =>
    requestJson<ModelRecord>(`/api/models/${encodeURIComponent(modelId)}/category`, {
      method: "PUT",
      body: JSON.stringify({ category }),
    }),
  setAlignment: (modelId: string, alignmentProfile: AlignmentProfile | null) =>
    requestJson<ModelRecord>(`/api/models/${encodeURIComponent(modelId)}/alignment`, {
      method: "PUT",
      body: JSON.stringify({ alignmentProfile }),
    }),
  deleteWeights: (modelId: string) =>
    requestJson<{ deleted: boolean }>(
      `/api/models/${encodeURIComponent(modelId)}/weights`,
      {
        method: "DELETE",
        body: JSON.stringify({
          confirmDeleteWeights: true,
          confirmedModelId: modelId,
        }),
      },
    ),
  deprecationAction: (
    modelId: string,
    action: "dismiss" | "unload_and_delete",
  ) =>
    requestJson<unknown>(
      `/api/models/${encodeURIComponent(modelId)}/deprecation-action`,
      {
        method: "POST",
        body: JSON.stringify({
          action,
          confirmDeleteWeights: action === "unload_and_delete",
          confirmedModelId: modelId,
        }),
      },
    ),

  // Blacklist
  listBlacklist: () =>
    requestJson<{ entries: BlacklistEntry[]; requiredAckPhrase: string }>(
      "/api/blacklist",
    ),
  addBlacklistEntry: (params: {
    input: string;
    kind?: "auto" | BlacklistTargetKind;
    repoId?: string | null;
  }) =>
    requestJson<BlacklistAdditionResult>("/api/blacklist", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  removeBlacklistEntries: (ids: readonly string[], acknowledgment: string) =>
    requestJson<{ removedIds: string[] }>("/api/blacklist/remove", {
      method: "POST",
      body: JSON.stringify({ ids, acknowledgment }),
    }),

  // Ingestion
  listIngestionJobs: () =>
    requestJson<{ jobs: IngestionJob[] }>("/api/ingestion/jobs"),
  resolveIngestion: (input: string) =>
    requestJson<LinkResolutionPreview>("/api/ingestion/resolve", {
      method: "POST",
      body: JSON.stringify({ input }),
    }),
  confirmIngestionRepo: (jobId: string, repoId: string) =>
    requestJson<LinkResolutionPreview>(
      `/api/ingestion/jobs/${encodeURIComponent(jobId)}/confirm-repo`,
      {
        method: "POST",
        body: JSON.stringify({ repoId }),
      },
    ),
  startIngestionDownload: (jobId: string, candidateId?: string) =>
    requestJson<IngestionJob>(
      `/api/ingestion/jobs/${encodeURIComponent(jobId)}/start`,
      {
        method: "POST",
        body: JSON.stringify({ candidateId, background: true }),
      },
    ),
  controlIngestionJob: (
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ) =>
    requestJson<IngestionJob>(
      `/api/ingestion/jobs/${encodeURIComponent(jobId)}/control`,
      {
        method: "POST",
        body: JSON.stringify({ action, background: action === "resume" }),
      },
    ),

  // Arena
  listArenaSessions: () =>
    requestJson<{ sessions: ArenaSession[] }>("/api/arena/sessions"),
  createArenaSession: (modelIds: string[], title?: string) =>
    requestJson<ArenaSession>("/api/arena/sessions", {
      method: "POST",
      body: JSON.stringify({ modelIds, title }),
    }),
  deleteArenaSession: (sessionId: string) =>
    requestJson<{ deleted: boolean }>(
      `/api/arena/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" },
    ),
  voteArenaTurn: (turnId: string, vote: ArenaVoteChoice) =>
    requestJson<ArenaTurn>(
      `/api/arena/turns/${encodeURIComponent(turnId)}/vote`,
      {
        method: "POST",
        body: JSON.stringify({ vote }),
      },
    ),
  streamArenaTurn: async (params: {
    sessionId: string;
    prompt: string;
    onPaneEvent: (ev: ArenaStreamDeltaEvent) => void;
  }): Promise<ArenaTurn> => {
    const res = await fetch(
      `/api/arena/sessions/${encodeURIComponent(params.sessionId)}/turns`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify({ prompt: params.prompt, stream: true }),
      },
    );
    if (!res.ok || !res.body) {
      const errData = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string; metadata?: Record<string, unknown> };
      };
      throw new ApiClientError(
        errData.error?.code ?? `HTTP_${res.status}`,
        errData.error?.message ?? `Arena stream failed (${res.status})`,
        errData.error?.metadata ?? {},
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let completedTurn: ArenaTurn | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";

      for (const block of blocks) {
        const lines = block.split("\n");
        let eventName = "message";
        let dataRaw = "";
        for (const line of lines) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
        }
        if (!dataRaw) continue;
        if (eventName === "pane_event") {
          params.onPaneEvent(JSON.parse(dataRaw) as ArenaStreamDeltaEvent);
        } else if (eventName === "turn_complete") {
          completedTurn = JSON.parse(dataRaw) as ArenaTurn;
        } else if (eventName === "turn_error") {
          const err = JSON.parse(dataRaw) as {
            code: string;
            message: string;
            metadata?: Record<string, unknown>;
          };
          throw new ApiClientError(err.code, err.message, err.metadata ?? {});
        }
      }
    }

    if (!completedTurn) {
      throw new ApiClientError("STREAM_INCOMPLETE", "Arena SSE stream ended before turn completion");
    }
    return completedTurn;
  },

  // Ecosystem Hub
  listEcosystemLinks: () =>
    requestJson<{ links: ExternalAppLink[] }>("/api/ecosystem/links"),
  probeEcosystemLinks: () =>
    requestJson<{ links: ExternalAppLink[] }>("/api/ecosystem/probe", {
      method: "POST",
    }),
  upsertEcosystemLink: (payload: {
    id?: string;
    name: string;
    url: string;
    launchCommand?: string | null;
  }) =>
    requestJson<ExternalAppLink>("/api/ecosystem/links", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  launchEcosystemApp: (id: string) =>
    requestJson<ExternalAppLink>(
      `/api/ecosystem/links/${encodeURIComponent(id)}/launch`,
      { method: "POST" },
    ),
};

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / 1024 ** 2;
  if (mb >= 1) return `${mb.toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}
