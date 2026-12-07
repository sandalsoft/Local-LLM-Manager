import * as fs from "node:fs";
import * as path from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import {
  AlignmentProfileSchema,
  ArenaVoteChoiceSchema,
  BLACKLIST_REMOVAL_ACK_PHRASE,
  BlacklistTargetKindSchema,
  ContractDomainError,
  ModelCategorySchema,
  type BlacklistTargetKind,
  type LocalModelSystem,
} from "../../contracts/index.js";
import {
  isAllowedHostHeader,
  isRemoteAddressAllowed,
  parseAllowedCidrs,
  parseAllowedHosts,
} from "./security/client-allowlist.js";

function mapErrorStatus(code: ContractDomainError["code"]): 400 | 403 | 404 | 409 | 429 | 502 {
  switch (code) {
    case "MODEL_NOT_FOUND":
    case "INGESTION_JOB_NOT_FOUND":
    case "ARENA_SESSION_NOT_FOUND":
    case "ARENA_TURN_NOT_FOUND":
    case "EXTERNAL_APP_NOT_FOUND":
    case "BLACKLIST_ENTRY_NOT_FOUND":
      return 404;
    case "UNSAFE_MODEL_BLOCKED":
    case "UNCONFIRMED_WEIGHT_DELETION":
    case "BLACKLISTED_ENTITY_BLOCKED":
    case "BLACKLIST_ACK_REQUIRED":
      return 403;
    case "MEMORY_BUDGET_EXCEEDED":
    case "INSUFFICIENT_DISK_SPACE":
    case "CONFIRMATION_REQUIRED":
      return 409;
    case "CLOUD_BUDGET_EXCEEDED":
      return 429;
    case "VALIDATION_ERROR":
    case "INVALID_ARENA_MODEL_COUNT":
      return 400;
    default:
      return 502;
  }
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export type HttpAppOptions = {
  allowedCidrs?: readonly string[];
  allowedHosts?: readonly string[];
  getRemoteAddress?: (c: Context) => string | undefined;
};

function remoteAddressFromConnInfo(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

export function createHttpApp(
  system: LocalModelSystem,
  staticClientDir = path.resolve("dist/client"),
  options: HttpAppOptions = {},
): Hono {
  const app = new Hono();
  const allowedCidrs = options.allowedCidrs ?? parseAllowedCidrs(process.env["ALLOWED_CIDRS"]);
  const allowedHosts = options.allowedHosts ?? parseAllowedHosts(process.env["ALLOWED_HOSTS"]);
  const getRemoteAddress = options.getRemoteAddress ?? remoteAddressFromConnInfo;

  // CONST-PRIV-001: serve only loopback and allowlisted RFC1918 10.0.0.0/8 clients.
  // Use the real socket address, never X-Forwarded-For.
  app.use("*", async (c, next) => {
    const remote = getRemoteAddress(c);
    if (!isRemoteAddressAllowed(remote, allowedCidrs)) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN_CLIENT",
            message: "Client address is not allowed",
          },
        },
        403,
      );
    }
    if (!isAllowedHostHeader(c.req.header("host"), allowedCidrs, allowedHosts)) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN_HOST",
            message: "Host header is not allowed",
          },
        },
        403,
      );
    }
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof ContractDomainError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            requirementId: err.requirementId ?? null,
            metadata: err.metadata ?? {},
          },
        },
        mapErrorStatus(err.code),
      );
    }
    return c.json(
      {
        error: {
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      },
      500,
    );
  });

  // Inventory & Lifecycle Routes
  app.get("/api/inventory", async (c) => {
    const snapshot = await system.inventory.getInventorySnapshot();
    return c.json(snapshot);
  });

  app.post("/api/inventory/refresh", async (c) => {
    const snapshot = await system.inventory.refreshInventory();
    return c.json(snapshot);
  });

  app.get("/api/models/:id", async (c) => {
    const model = await system.inventory.getModelById(c.req.param("id"));
    return c.json(model);
  });

  app.post("/api/models/:id/lifecycle", async (c) => {
    const body = (await c.req.json()) as {
      action: "load" | "pause" | "resume" | "unload";
      forceMemoryOverride?: boolean;
    };
    const updated = await system.inventory.transitionLifecycle({
      modelId: c.req.param("id"),
      action: body.action,
      forceMemoryOverride: body.forceMemoryOverride,
    });
    return c.json(updated);
  });

  app.post("/api/models/:id/security-override", async (c) => {
    const body = (await c.req.json()) as { confirmedSha256: string };
    const updated = await system.inventory.grantUnsafeTrustOverride({
      modelId: c.req.param("id"),
      confirmedSha256: body.confirmedSha256 ?? "",
    });
    return c.json(updated);
  });

  app.put("/api/models/:id/note", async (c) => {
    const body = (await c.req.json()) as {
      markdown: string;
      tags?: string[];
    };
    const note = await system.inventory.saveModelNote({
      modelId: c.req.param("id"),
      markdown: body.markdown ?? "",
      tags: body.tags ?? [],
    });
    return c.json(note);
  });

  app.put("/api/models/:id/category", async (c) => {
    const body = (await c.req.json()) as { category: string };
    const parsed = ModelCategorySchema.safeParse(body.category);
    if (!parsed.success) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        message: `Invalid category "${body.category}"`,
      });
    }
    const updated = await system.categorization.setManualCategory(
      c.req.param("id"),
      parsed.data,
    );
    return c.json(updated);
  });

  app.put("/api/models/:id/alignment", async (c) => {
    const body = (await c.req.json()) as { alignmentProfile: unknown };
    const parsed = AlignmentProfileSchema.nullable().safeParse(
      body.alignmentProfile,
    );
    if (!parsed.success) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        requirementId: "REQ-INT-008",
        message: `Invalid alignmentProfile "${String(body.alignmentProfile)}"`,
      });
    }
    const updated = await system.categorization.setManualAlignment(
      c.req.param("id"),
      parsed.data,
    );
    return c.json(updated);
  });

  app.delete("/api/models/:id/weights", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      confirmDeleteWeights?: boolean;
      confirmedModelId?: string;
    };
    await system.inventory.deleteModelWeights({
      modelId: c.req.param("id"),
      confirmDeleteWeights: Boolean(body.confirmDeleteWeights),
      confirmedModelId: body.confirmedModelId ?? "",
    });
    return c.json({ deleted: true });
  });

  app.post("/api/models/:id/deprecation-action", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json()) as {
      action: "dismiss" | "unload_and_delete";
      confirmDeleteWeights?: boolean;
      confirmedModelId?: string;
    };
    if (body.action === "dismiss") {
      const updated = await system.deprecation.dismissDeprecation(id);
      return c.json(updated);
    }
    await system.deprecation.confirmDeprecationCleanup({
      modelId: id,
      confirmDeleteWeights: Boolean(body.confirmDeleteWeights),
      confirmedModelId: body.confirmedModelId ?? "",
    });
    return c.json({ deleted: true });
  });

  // Download Blacklist Routes
  app.get("/api/blacklist", async (c) => {
    const entries = await system.blacklist.listEntries();
    return c.json({
      entries,
      requiredAckPhrase: BLACKLIST_REMOVAL_ACK_PHRASE,
    });
  });

  app.post("/api/blacklist", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      input?: string;
      kind?: string;
      repoId?: string | null;
    };
    let parsedKind: "auto" | BlacklistTargetKind = "auto";
    if (body.kind && body.kind !== "auto") {
      const checked = BlacklistTargetKindSchema.safeParse(body.kind);
      if (!checked.success) {
        throw new ContractDomainError({
          code: "VALIDATION_ERROR",
          requirementId: "REQ-ING-008",
          message: `Invalid blacklist kind "${body.kind}"`,
        });
      }
      parsedKind = checked.data;
    }
    const result = await system.blacklist.addEntry({
      input: body.input ?? "",
      kind: parsedKind,
      repoId: body.repoId ?? null,
    });
    return c.json(result);
  });

  app.post("/api/blacklist/remove", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      ids?: string[];
      acknowledgment?: string;
    };
    const result = await system.blacklist.removeEntries({
      ids: Array.isArray(body.ids) ? body.ids : [],
      acknowledgment: body.acknowledgment ?? "",
    });
    return c.json(result);
  });

  app.delete("/api/blacklist/:id", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      acknowledgment?: string;
    };
    const result = await system.blacklist.removeEntries({
      ids: [c.req.param("id")],
      acknowledgment: body.acknowledgment ?? "",
    });
    return c.json(result);
  });

  // Smart Link Ingestion Routes
  app.get("/api/ingestion/jobs", async (c) => {
    const jobs = await system.ingestion.listJobs();
    return c.json({ jobs });
  });

  app.post("/api/ingestion/resolve", async (c) => {
    const body = (await c.req.json()) as { input: string };
    const preview = await system.ingestion.resolveInput(body.input ?? "");
    return c.json(preview);
  });

  app.post("/api/ingestion/jobs/:id/confirm-repo", async (c) => {
    const body = (await c.req.json()) as { repoId: string };
    const preview = await system.ingestion.confirmRepositorySelection(
      c.req.param("id"),
      body.repoId ?? "",
    );
    return c.json(preview);
  });

  app.post("/api/ingestion/jobs/:id/start", async (c) => {
    const jobId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as {
      candidateId?: string;
      background?: boolean;
    };
    if (body.background) {
      void system.ingestion
        .startDownload({ jobId, candidateId: body.candidateId })
        .catch(() => undefined);
      await new Promise((r) => setTimeout(r, 30));
      const job = await system.ingestion.getJob(jobId);
      return c.json(job);
    }
    const completed = await system.ingestion.startDownload({
      jobId,
      candidateId: body.candidateId,
    });
    return c.json(completed);
  });

  app.post("/api/ingestion/jobs/:id/control", async (c) => {
    const jobId = c.req.param("id");
    const body = (await c.req.json()) as {
      action: "pause" | "resume" | "cancel";
      background?: boolean;
    };
    if (body.action === "resume" && body.background) {
      void system.ingestion.controlJob(jobId, "resume").catch(() => undefined);
      await new Promise((r) => setTimeout(r, 30));
      return c.json(await system.ingestion.getJob(jobId));
    }
    const updated = await system.ingestion.controlJob(jobId, body.action);
    return c.json(updated);
  });

  // Chat & Multi-Model Arena Routes
  app.get("/api/arena/sessions", async (c) => {
    const sessions = await system.arena.listSessions();
    return c.json({ sessions });
  });

  app.post("/api/arena/sessions", async (c) => {
    const body = (await c.req.json()) as {
      title?: string;
      modelIds: string[];
    };
    const session = await system.arena.createSession({
      title: body.title,
      modelIds: body.modelIds ?? [],
    });
    return c.json(session);
  });

  app.get("/api/arena/sessions/:id", async (c) => {
    const session = await system.arena.getSession(c.req.param("id"));
    return c.json(session);
  });

  app.delete("/api/arena/sessions/:id", async (c) => {
    await system.arena.deleteSession(c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.post("/api/arena/sessions/:id/turns", async (c) => {
    const sessionId = c.req.param("id");
    const body = (await c.req.json()) as {
      prompt: string;
      imageAttachmentBase64?: string | null;
      stream?: boolean;
    };

    const acceptSse =
      body.stream === true ||
      (c.req.header("accept") ?? "").includes("text/event-stream");

    if (!acceptSse) {
      const turn = await system.arena.executeTurn({
        sessionId,
        prompt: body.prompt ?? "",
        imageAttachmentBase64: body.imageAttachmentBase64 ?? null,
      });
      return c.json(turn);
    }

    return streamSSE(c, async (stream) => {
      try {
        const turn = await system.arena.executeTurn({
          sessionId,
          prompt: body.prompt ?? "",
          imageAttachmentBase64: body.imageAttachmentBase64 ?? null,
          onEvent: (ev) => {
            void stream.writeSSE({
              event: "pane_event",
              data: JSON.stringify(ev),
            });
          },
        });
        await stream.writeSSE({
          event: "turn_complete",
          data: JSON.stringify(turn),
        });
      } catch (err) {
        const payload =
          err instanceof ContractDomainError
            ? {
                code: err.code,
                message: err.message,
                requirementId: err.requirementId ?? null,
                metadata: err.metadata ?? {},
              }
            : {
                code: "INTERNAL_ERROR",
                message: err instanceof Error ? err.message : String(err),
              };
        await stream.writeSSE({
          event: "turn_error",
          data: JSON.stringify(payload),
        });
      }
    });
  });

  app.post("/api/arena/turns/:turnId/vote", async (c) => {
    const body = (await c.req.json()) as { vote: unknown };
    const parsedVote = ArenaVoteChoiceSchema.safeParse(body.vote);
    if (!parsedVote.success) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        message: "Invalid ArenaVoteChoice payload",
      });
    }
    const turn = await system.arena.voteTurn({
      turnId: c.req.param("turnId"),
      vote: parsedVote.data,
    });
    return c.json(turn);
  });

  app.get("/api/arena/sessions/:id/export", async (c) => {
    const format = c.req.query("format") === "json" ? "json" : "markdown";
    const exported = await system.arena.exportSession(
      c.req.param("id"),
      format,
    );
    return new Response(exported, {
      status: 200,
      headers: {
        "Content-Type":
          format === "json"
            ? "application/json; charset=utf-8"
            : "text/markdown; charset=utf-8",
      },
    });
  });

  // Ecosystem Hub Routes
  app.get("/api/ecosystem/links", async (c) => {
    const links = await system.ecosystem.listLinks();
    return c.json({ links });
  });

  app.post("/api/ecosystem/probe", async (c) => {
    const links = await system.ecosystem.probeAllLinks();
    return c.json({ links });
  });

  app.post("/api/ecosystem/links", async (c) => {
    const body = (await c.req.json()) as {
      id?: string;
      name: string;
      slug?: "comfyui" | "openwebui" | "custom";
      url: string;
      healthPath?: string;
      fallbackUrls?: string[];
      launchCommand?: string | null;
    };
    const link = await system.ecosystem.upsertLink(body);
    return c.json(link);
  });

  app.delete("/api/ecosystem/links/:id", async (c) => {
    await system.ecosystem.deleteLink(c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.post("/api/ecosystem/links/:id/launch", async (c) => {
    const link = await system.ecosystem.launchExternalApp(c.req.param("id"));
    return c.json(link);
  });

  app.get("/api/telemetry", (c) => {
    return c.json({ events: system.telemetry.getRecentEvents(100) });
  });

  // Static Frontend Serving (when built)
  app.get("*", async (c) => {
    if (!fs.existsSync(staticClientDir)) {
      return c.text(
        "Local LLM Control Plane API is running. Run `npm run build` or `npm run dev:ui` for UI.",
        200,
      );
    }
    const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
    const safeRel = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, "");
    const candidate = path.join(staticClientDir, safeRel);
    const targetFile =
      fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(staticClientDir, "index.html");

    if (!fs.existsSync(targetFile)) {
      return c.notFound();
    }
    const ext = path.extname(targetFile).toLowerCase();
    const content = await fs.promises.readFile(targetFile);
    return new Response(content, {
      status: 200,
      headers: {
        "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
      },
    });
  });

  return app;
}
