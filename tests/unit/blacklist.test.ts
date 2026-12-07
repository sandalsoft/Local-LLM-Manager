/**
 * Capability: smart_link_ingestion — Download Blacklist (REQ-ING-008)
 * Covers:
 *  - Blacklisting HF users, repositories, and models via URLs, X links, or identifiers
 *  - Cascading rule: blacklisting a model also blacklists its repository and HF user
 *  - Download & resume blocking + exclusion from automatic recommendation
 *  - Auto-pausing in-flight downloads when newly blacklisted
 *  - Mandatory typed acknowledgment phrase ("i understand i'm downloading a model that I shouldn't") to remove rules
 *  - HTTP API contract enforcement (403 BLACKLISTED_ENTITY_BLOCKED / BLACKLIST_ACK_REQUIRED)
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BLACKLIST_REMOVAL_ACK_PHRASE,
  BlacklistEntrySchema,
  isValidBlacklistRemovalAck,
  QuantizationCandidateSchema,
  type CreateLocalModelSystem,
  type LocalModelSystem,
} from "../../contracts/index.js";
import { createHttpApp } from "../../src/server/app.js";
import { createLocalModelSystem as createLocalModelSystemImpl } from "../../src/system.js";
import {
  GiB,
  buildConfig,
  createMockPorts,
  createTempWorkspace,
  expectDomainError,
  ggufValidBytes,
  hfFile,
  hfRepo,
  sha256Hex,
  waitFor,
  type MockPorts,
  type TempWorkspace,
} from "../helpers/fixtures.js";

const createLocalModelSystem: CreateLocalModelSystem = createLocalModelSystemImpl;

let ws: TempWorkspace;
let ports: MockPorts;
let system: LocalModelSystem | undefined;

async function boot(): Promise<LocalModelSystem> {
  system = await createLocalModelSystem(buildConfig(ws, ports));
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

const TINY_BYTES = ggufValidBytes(32 * 1024);

function seedCatalog(): void {
  ports.huggingFace.addRepo(
    hfRepo("EvilOrg/BadModel-7B-GGUF", [
      hfFile("BadModel-7B-Q4_K_M.gguf", TINY_BYTES.length, {
        sha256: sha256Hex(TINY_BYTES),
      }),
      hfFile("BadModel-7B-Q8_0.gguf", TINY_BYTES.length, {
        sha256: sha256Hex(TINY_BYTES),
      }),
    ]),
  );
  ports.huggingFace.contents.set("BadModel-7B-Q4_K_M.gguf", TINY_BYTES);
  ports.huggingFace.contents.set("BadModel-7B-Q8_0.gguf", TINY_BYTES);

  ports.huggingFace.addRepo(
    hfRepo("EvilOrg/OtherModel-3B-GGUF", [
      hfFile("OtherModel-3B-Q8_0.gguf", TINY_BYTES.length, {
        sha256: sha256Hex(TINY_BYTES),
      }),
    ]),
  );
  ports.huggingFace.contents.set("OtherModel-3B-Q8_0.gguf", TINY_BYTES);

  ports.huggingFace.addRepo(
    hfRepo("GoodOrg/CleanModel-8B-GGUF", [
      hfFile("CleanModel-8B-Q8_0.gguf", TINY_BYTES.length, {
        sha256: sha256Hex(TINY_BYTES),
      }),
    ]),
  );
  ports.huggingFace.contents.set("CleanModel-8B-Q8_0.gguf", TINY_BYTES);

  ports.huggingFace.addRepo(
    hfRepo("MirrorOrg/Mirrors-GGUF", [
      hfFile("BadModel-7B-Q8_0.gguf", TINY_BYTES.length, {
        sha256: sha256Hex(TINY_BYTES),
      }),
      hfFile("SafeSibling-7B-Q8_0.gguf", TINY_BYTES.length, {
        sha256: sha256Hex(TINY_BYTES),
      }),
    ]),
  );
  ports.huggingFace.contents.set("SafeSibling-7B-Q8_0.gguf", TINY_BYTES);
}

describe("REQ-ING-008 — Blacklisting users, repositories, and models with cascading rules", () => {
  it("blacklists an HF user via URL or username and blocks all repositories under that user", async () => {
    seedCatalog();
    const sys = await boot();

    const added = await sys.blacklist.addEntry({
      input: "https://huggingface.co/EvilOrg",
    });
    expect(added.primaryEntry.kind).toBe("user");
    expect(added.primaryEntry.target).toBe("EvilOrg");
    expect(added.entries).toHaveLength(1);
    expect(BlacklistEntrySchema.safeParse(added.primaryEntry).success).toBe(true);

    const preview1 = await sys.ingestion.resolveInput(
      "https://huggingface.co/EvilOrg/BadModel-7B-GGUF",
    );
    expect(preview1.recommendedCandidate).toBeNull();
    expect(preview1.candidates.every((c) => c.blacklisted)).toBe(true);
    await expectDomainError(
      sys.ingestion.startDownload({
        jobId: preview1.job.id,
        candidateId: preview1.candidates[0]!.id,
      }),
      "BLACKLISTED_ENTITY_BLOCKED",
    );

    const preview2 = await sys.ingestion.resolveInput(
      "https://huggingface.co/EvilOrg/OtherModel-3B-GGUF",
    );
    await expectDomainError(
      sys.ingestion.startDownload({ jobId: preview2.job.id }),
      "BLACKLISTED_ENTITY_BLOCKED",
    );
    expect(ports.huggingFace.downloadCalls).toHaveLength(0);

    // Unrelated user remains downloadable
    const cleanPreview = await sys.ingestion.resolveInput(
      "https://huggingface.co/GoodOrg/CleanModel-8B-GGUF",
    );
    expect(cleanPreview.recommendedCandidate?.blacklisted).toBe(false);
  });

  it("blacklists a repository via URL or org/repo without blocking sibling repos by the same user", async () => {
    seedCatalog();
    const sys = await boot();

    const added = await sys.blacklist.addEntry({
      input: "https://huggingface.co/EvilOrg/BadModel-7B-GGUF/tree/main",
    });
    expect(added.primaryEntry.kind).toBe("repo");
    expect(added.primaryEntry.target).toBe("EvilOrg/BadModel-7B-GGUF");
    expect(added.entries).toHaveLength(1);

    const blockedPreview = await sys.ingestion.resolveInput(
      "https://huggingface.co/EvilOrg/BadModel-7B-GGUF",
    );
    await expectDomainError(
      sys.ingestion.startDownload({ jobId: blockedPreview.job.id }),
      "BLACKLISTED_ENTITY_BLOCKED",
    );

    // Sibling repo by EvilOrg is NOT blocked when only the single repo was blacklisted
    const siblingPreview = await sys.ingestion.resolveInput(
      "https://huggingface.co/EvilOrg/OtherModel-3B-GGUF",
    );
    expect(siblingPreview.recommendedCandidate).not.toBeNull();
    expect(siblingPreview.recommendedCandidate?.blacklisted).toBe(false);
  });

  it("blacklisting a model via HF file URL also blacklists its repo and user", async () => {
    seedCatalog();
    const sys = await boot();

    const added = await sys.blacklist.addEntry({
      input:
        "https://huggingface.co/EvilOrg/BadModel-7B-GGUF/blob/main/BadModel-7B-Q8_0.gguf",
    });

    expect(added.primaryEntry.kind).toBe("model");
    expect(added.primaryEntry.target).toBe("BadModel-7B-Q8_0.gguf");
    expect(added.primaryEntry.repoId).toBe("EvilOrg/BadModel-7B-GGUF");
    expect(added.primaryEntry.userId).toBe("EvilOrg");

    const allEntries = await sys.blacklist.listEntries();
    expect(allEntries).toHaveLength(3);
    for (const e of allEntries) {
      expect(BlacklistEntrySchema.safeParse(e).success).toBe(true);
    }

    const kindsAndTargets = allEntries.map((e) => `${e.kind}:${e.target}`);
    expect(kindsAndTargets).toEqual(
      expect.arrayContaining([
        "model:BadModel-7B-Q8_0.gguf",
        "repo:EvilOrg/BadModel-7B-GGUF",
        "user:EvilOrg",
      ]),
    );

    // 1) Blocks the exact model and other quants in EvilOrg/BadModel-7B-GGUF
    const pRepo = await sys.ingestion.resolveInput(
      "https://huggingface.co/EvilOrg/BadModel-7B-GGUF",
    );
    await expectDomainError(
      sys.ingestion.startDownload({
        jobId: pRepo.job.id,
        candidateId: pRepo.candidates.find(
          (c) => c.fileName === "BadModel-7B-Q4_K_M.gguf",
        )!.id,
      }),
      "BLACKLISTED_ENTITY_BLOCKED",
    );

    // 2) Blocks other repositories owned by EvilOrg due to cascaded user blacklist
    const pUserOther = await sys.ingestion.resolveInput(
      "https://huggingface.co/EvilOrg/OtherModel-3B-GGUF",
    );
    await expectDomainError(
      sys.ingestion.startDownload({ jobId: pUserOther.job.id }),
      "BLACKLISTED_ENTITY_BLOCKED",
    );

    // 3) Blocks the same model file even when mirrored in a completely different user's repo,
    // while recommending the clean non-blacklisted sibling in that mirror repo!
    const pMirror = await sys.ingestion.resolveInput(
      "https://huggingface.co/MirrorOrg/Mirrors-GGUF",
    );
    for (const c of pMirror.candidates) {
      expect(QuantizationCandidateSchema.safeParse(c).success).toBe(true);
    }
    const mirroredBad = pMirror.candidates.find(
      (c) => c.fileName === "BadModel-7B-Q8_0.gguf",
    )!;
    const safeSibling = pMirror.candidates.find(
      (c) => c.fileName === "SafeSibling-7B-Q8_0.gguf",
    )!;
    expect(mirroredBad.blacklisted).toBe(true);
    expect(mirroredBad.recommended).toBe(false);
    expect(safeSibling.blacklisted).toBe(false);
    expect(safeSibling.recommended).toBe(true);

    await expectDomainError(
      sys.ingestion.startDownload({
        jobId: pMirror.job.id,
        candidateId: mirroredBad.id,
      }),
      "BLACKLISTED_ENTITY_BLOCKED",
    );
  });

  it("blacklisting a bare model filename or bare model name resolves and blacklists its canonical repo and user", async () => {
    seedCatalog();
    ports.huggingFace.addRepo(
      hfRepo("agentica-org/DeepCoder-14B-Preview", [
        hfFile("model-00001-of-00002.safetensors", 14 * GiB),
      ]),
    );
    ports.huggingFace.addRepo(
      hfRepo("bartowski/agentica-org_DeepCoder-14B-Preview-GGUF", [
        hfFile("agentica-org_DeepCoder-14B-Preview-Q8_0.gguf", 14 * GiB),
      ]),
    );

    const sys = await boot();

    // Bare filename lookup
    const byFileRes = await sys.blacklist.addEntry({
      input: "BadModel-7B-Q4_K_M.gguf",
    });
    expect(byFileRes.entries.map((e) => `${e.kind}:${e.target}`)).toEqual(
      expect.arrayContaining([
        "model:BadModel-7B-Q4_K_M.gguf",
        "repo:EvilOrg/BadModel-7B-GGUF",
        "user:EvilOrg",
      ]),
    );

    // Bare model stem lookup (resolves canonical author agentica-org, NOT community converter bartowski)
    const byStemRes = await sys.blacklist.addEntry({
      input: "DeepCoder-14B-Preview",
    });
    expect(byStemRes.entries.map((e) => `${e.kind}:${e.target}`)).toEqual(
      expect.arrayContaining([
        "model:DeepCoder-14B-Preview",
        "repo:agentica-org/DeepCoder-14B-Preview",
        "user:agentica-org",
      ]),
    );
    expect(
      (await sys.blacklist.listEntries()).some(
        (e) => e.kind === "user" && e.target === "bartowski",
      ),
    ).toBe(false);

    // Even community conversion of DeepCoder-14B-Preview is blocked by the model stem / cascaded repo+user
    const commPreview = await sys.ingestion.resolveInput(
      "https://huggingface.co/bartowski/agentica-org_DeepCoder-14B-Preview-GGUF",
    );
    expect(commPreview.candidates.every((c) => c.blacklisted)).toBe(true);
    await expectDomainError(
      sys.ingestion.startDownload({ jobId: commPreview.job.id }),
      "BLACKLISTED_ENTITY_BLOCKED",
    );
  });

  it("supports X post URLs in blacklist input and persists rules across restarts", async () => {
    seedCatalog();
    const xUrl = "https://x.com/evil_author/status/1900000000000000001";
    ports.xSyndication.posts.set(xUrl, {
      text: "Grab weights here!",
      expandedUrls: [
        "https://huggingface.co/EvilOrg/BadModel-7B-GGUF/resolve/main/BadModel-7B-Q8_0.gguf",
      ],
    });

    let sys = await boot();
    const res = await sys.blacklist.addEntry({ input: xUrl });
    expect(res.entries).toHaveLength(3);

    sys = await restart();
    const persisted = await sys.blacklist.listEntries();
    expect(persisted).toHaveLength(3);

    const preview = await sys.ingestion.resolveInput(
      "https://huggingface.co/EvilOrg/BadModel-7B-GGUF",
    );
    await expectDomainError(
      sys.ingestion.startDownload({ jobId: preview.job.id }),
      "BLACKLISTED_ENTITY_BLOCKED",
    );
  });

  it("pauses an active in-flight download when its target is added to the blacklist and blocks resume", async () => {
    seedCatalog();
    const gate = ports.huggingFace.armGate(TINY_BYTES.length / 2);
    const sys = await boot();

    const preview = await sys.ingestion.resolveInput(
      "https://huggingface.co/EvilOrg/BadModel-7B-GGUF",
    );
    const job = await sys.ingestion.startDownload({ jobId: preview.job.id });
    await gate.reached.promise;

    // Blacklist while downloading
    await sys.blacklist.addEntry({ input: "EvilOrg" });

    const pausedJob = await waitFor(async () => {
      const latest = await sys.ingestion.getJob(job.id);
      return latest.status === "paused" ? latest : undefined;
    });
    expect(pausedJob.status).toBe("paused");

    // Attempting to resume while blacklisted must fail
    await expectDomainError(
      sys.ingestion.controlJob(job.id, "resume"),
      "BLACKLISTED_ENTITY_BLOCKED",
    );
  });
});

describe("REQ-ING-008 — Explicit typed acknowledgment gate for blacklist removal", () => {
  it("validates the required acknowledgment phrase and rejects mis-clicks or wrong text", async () => {
    expect(isValidBlacklistRemovalAck(BLACKLIST_REMOVAL_ACK_PHRASE)).toBe(true);
    expect(
      isValidBlacklistRemovalAck(
        "  I understand I’m downloading a model that I shouldn’t  ",
      ),
    ).toBe(true);
    expect(isValidBlacklistRemovalAck("")).toBe(false);
    expect(isValidBlacklistRemovalAck("yes")).toBe(false);
    expect(isValidBlacklistRemovalAck("i understand")).toBe(false);

    seedCatalog();
    const sys = await boot();
    const added = await sys.blacklist.addEntry({
      input: "EvilOrg/BadModel-7B-GGUF/BadModel-7B-Q8_0.gguf",
    });
    const allIds = added.entries.map((e) => e.id);

    for (const badAck of [
      "",
      "confirm",
      "delete",
      "i understand i'm downloading a model",
    ]) {
      await expectDomainError(
        sys.blacklist.removeEntries({ ids: allIds, acknowledgment: badAck }),
        "BLACKLIST_ACK_REQUIRED",
      );
    }
    expect(await sys.blacklist.listEntries()).toHaveLength(3);

    // Providing the exact phrase removes the entries and allows downloading
    const removed = await sys.blacklist.removeEntries({
      ids: allIds,
      acknowledgment: BLACKLIST_REMOVAL_ACK_PHRASE,
    });
    expect(removed.removedIds).toHaveLength(3);
    expect(await sys.blacklist.listEntries()).toHaveLength(0);

    const preview = await sys.ingestion.resolveInput(
      "https://huggingface.co/EvilOrg/BadModel-7B-GGUF",
    );
    const started = await sys.ingestion.startDownload({ jobId: preview.job.id });
    const completed = await waitFor(async () => {
      const j = await sys.ingestion.getJob(started.id);
      return j.status === "completed" || j.status === "failed" ? j : undefined;
    });
    expect(completed.status).toBe("completed");
  });

  it("enforces blacklist creation, 403 download block, and 403 ack requirement over HTTP endpoints", async () => {
    seedCatalog();
    const sys = await boot();
    const app = createHttpApp(sys, ws.root, {
      getRemoteAddress: () => "127.0.0.1",
    });

    const postJson = (urlPath: string, body: unknown) =>
      app.request(`http://127.0.0.1:4318${urlPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "127.0.0.1:4318",
        },
        body: JSON.stringify(body),
      });

    // 1) Add model via POST /api/blacklist -> cascades to model + repo + user
    const addRes = await postJson("/api/blacklist", {
      input:
        "https://huggingface.co/EvilOrg/BadModel-7B-GGUF/blob/main/BadModel-7B-Q8_0.gguf",
    });
    expect(addRes.status).toBe(200);
    const addData = (await addRes.json()) as {
      entries: Array<{ id: string; kind: string }>;
    };
    expect(addData.entries).toHaveLength(3);

    // 2) Resolve & attempt start -> 403 BLACKLISTED_ENTITY_BLOCKED
    const resolveRes = await postJson("/api/ingestion/resolve", {
      input: "https://huggingface.co/EvilOrg/BadModel-7B-GGUF",
    });
    expect(resolveRes.status).toBe(200);
    const preview = (await resolveRes.json()) as {
      job: { id: string };
      candidates: Array<{ id: string; blacklisted: boolean }>;
    };
    expect(preview.candidates.every((c) => c.blacklisted)).toBe(true);

    const blockedStart = await postJson(
      `/api/ingestion/jobs/${preview.job.id}/start`,
      { candidateId: preview.candidates[0]!.id },
    );
    expect(blockedStart.status).toBe(403);
    const blockedJson = (await blockedStart.json()) as {
      error: { code: string; metadata: { matchedEntries: unknown[] } };
    };
    expect(blockedJson.error.code).toBe("BLACKLISTED_ENTITY_BLOCKED");
    expect(blockedJson.error.metadata.matchedEntries).toHaveLength(3);

    // 3) Attempt removal without exact acknowledgment -> 403 BLACKLIST_ACK_REQUIRED
    const badRemove = await postJson("/api/blacklist/remove", {
      ids: addData.entries.map((e) => e.id),
      acknowledgment: "wrong phrase",
    });
    expect(badRemove.status).toBe(403);
    const badRemoveJson = (await badRemove.json()) as {
      error: { code: string };
    };
    expect(badRemoveJson.error.code).toBe("BLACKLIST_ACK_REQUIRED");

    // 4) Remove with exact acknowledgment phrase -> 200
    const okRemove = await postJson("/api/blacklist/remove", {
      ids: addData.entries.map((e) => e.id),
      acknowledgment: "i understand i'm downloading a model that I shouldn't",
    });
    expect(okRemove.status).toBe(200);

    // 5) Start download now succeeds -> 200
    const okStart = await postJson(
      `/api/ingestion/jobs/${preview.job.id}/start`,
      { candidateId: preview.candidates[0]!.id },
    );
    expect(okStart.status).toBe(200);
  });
});
