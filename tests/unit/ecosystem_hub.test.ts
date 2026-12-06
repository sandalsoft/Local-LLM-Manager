/**
 * Capability: ecosystem_hub (REQ-ECO-001 .. REQ-ECO-004)
 * Spec: specs/03_business_logic/ecosystem_hub.ears.md
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EcosystemProbeCompletedAttrsSchema,
  ExternalAppLinkSchema,
  type CreateLocalModelSystem,
  type ExternalAppLink,
  type ExternalAppStatus,
  type LocalModelSystem,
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
  delay,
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

const origin = (url: string) => new URL(url).origin;

function bySlug(links: readonly ExternalAppLink[], slug: ExternalAppLink["slug"]): ExternalAppLink {
  const found = links.find((l) => l.slug === slug);
  if (!found) throw new Error(`no ${slug} link; have ${links.map((l) => l.slug).join(", ")}`);
  return found;
}

/** ComfyUI on :8188 answers 200; everything else is refused. */
function comfyOnlineOthersRefused(): void {
  ports.hostProbe.healthHandler = async (url) => (new URL(url).port === "8188" ? { online: true, httpStatus: 200 } : { online: false, httpStatus: null });
}

/* ========================================================================== */

describe("REQ-ECO-001 — Pre-seeded & custom ExternalAppLink registry", () => {
  it("REQ-ECO-001: a fresh install seeds ComfyUI (:8188) and OpenWebUI (:3000 with :8080 fallback)", async () => {
    const sys = await boot();
    const links = await sys.ecosystem.listLinks();
    for (const link of links) expect(ExternalAppLinkSchema.safeParse(link).success).toBe(true);

    const comfy = bySlug(links, "comfyui");
    expect(origin(comfy.url)).toBe("http://127.0.0.1:8188");
    expect(comfy.name).toMatch(/comfyui/i);

    const owui = bySlug(links, "openwebui");
    expect(origin(owui.url)).toBe("http://127.0.0.1:3000");
    expect(owui.fallbackUrls.map(origin)).toContain("http://127.0.0.1:8080");
    expect(owui.name).toMatch(/open\s?webui/i);
  });

  it("REQ-ECO-001: seeding happens once — restarting does not duplicate the defaults", async () => {
    await boot();
    const sys2 = await restart();
    const links = await sys2.ecosystem.listLinks();
    expect(links.filter((l) => l.slug === "comfyui")).toHaveLength(1);
    expect(links.filter((l) => l.slug === "openwebui")).toHaveLength(1);
  });

  it("REQ-ECO-001: operator-added custom links persist across restarts", async () => {
    const sys = await boot();
    const custom = await sys.ecosystem.upsertLink({ name: "LM Studio UI", slug: "custom", url: "http://127.0.0.1:1234", healthPath: "/v1/models" });
    expect(custom).toMatchObject({ name: "LM Studio UI", slug: "custom", healthPath: "/v1/models" });
    expect(origin(custom.url)).toBe("http://127.0.0.1:1234");

    const sys2 = await restart();
    const reloaded = (await sys2.ecosystem.listLinks()).find((l) => l.id === custom.id);
    expect(reloaded).toMatchObject({ name: "LM Studio UI", slug: "custom", healthPath: "/v1/models" });
  });

  it("REQ-ECO-001: edits to an existing link (including seeded ones) persist across restarts", async () => {
    const sys = await boot();
    const comfy = bySlug(await sys.ecosystem.listLinks(), "comfyui");
    const edited = await sys.ecosystem.upsertLink({ id: comfy.id, name: "ComfyUI (GPU box)", slug: "comfyui", url: "http://127.0.0.1:8189", launchCommand: "comfyui --port 8189" });
    expect(edited.id).toBe(comfy.id);

    const sys2 = await restart();
    const reloaded = (await sys2.ecosystem.listLinks()).find((l) => l.id === comfy.id);
    expect(reloaded).toMatchObject({ name: "ComfyUI (GPU box)", launchCommand: "comfyui --port 8189" });
    expect(origin(reloaded?.url ?? "http://x")).toBe("http://127.0.0.1:8189");
    expect((await sys2.ecosystem.listLinks()).filter((l) => l.slug === "comfyui")).toHaveLength(1);
  });

  it("REQ-ECO-001: deleted links (custom or seeded) stay deleted after restart", async () => {
    const sys = await boot();
    const custom = await sys.ecosystem.upsertLink({ name: "Scratch", url: "http://127.0.0.1:7860" });
    const owui = bySlug(await sys.ecosystem.listLinks(), "openwebui");
    await sys.ecosystem.deleteLink(custom.id);
    await sys.ecosystem.deleteLink(owui.id);

    const sys2 = await restart();
    const ids = (await sys2.ecosystem.listLinks()).map((l) => l.id);
    expect(ids).not.toContain(custom.id);
    expect(ids).not.toContain(owui.id);
  });

  it("REQ-ECO-001: deleting an unknown link fails with EXTERNAL_APP_NOT_FOUND", async () => {
    const sys = await boot();
    await expectDomainError(sys.ecosystem.deleteLink("ghost-link"), "EXTERNAL_APP_NOT_FOUND");
  });
});

/* ========================================================================== */

describe("REQ-ECO-002 — Non-blocking health probes", () => {
  it("REQ-ECO-002: ComfyUI HTTP 200 -> online, stopped OpenWebUI -> offline; probes use a 1500ms timeout", async () => {
    comfyOnlineOthersRefused();
    const sys = await boot();
    const t0 = performance.now();
    const links = await sys.ecosystem.probeAllLinks();
    expect(performance.now() - t0).toBeLessThan(1500);

    expect(bySlug(links, "comfyui").status).toBe("online");
    expect(bySlug(links, "openwebui").status).toBe("offline");
    for (const link of links) expect(link.lastCheckedAt).not.toBeNull();
    expect(ports.hostProbe.healthCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of ports.hostProbe.healthCalls) expect(call.timeoutMs).toBe(1500);
    for (const call of ports.hostProbe.healthCalls) expect(new URL(call.url).hostname).toBe("127.0.0.1");
  });

  it("REQ-ECO-002: OpenWebUI is reported online when only its :8080 fallback answers", async () => {
    ports.hostProbe.healthHandler = async (url) => (new URL(url).port === "8080" ? { online: true, httpStatus: 200 } : { online: false, httpStatus: null });
    const sys = await boot();
    const links = await sys.ecosystem.probeAllLinks();
    expect(bySlug(links, "openwebui").status).toBe("online");
    expect(ports.hostProbe.healthCalls.some((c) => new URL(c.url).port === "8080")).toBe(true);
  });

  it.each<[number, ExternalAppStatus]>([
    [200, "online"],
    [204, "online"],
    [302, "online"],
    [500, "offline"],
    [404, "offline"],
  ])("REQ-ECO-002: HTTP %i from the health URL maps to %s", async (httpStatus, expected) => {
    ports.hostProbe.healthHandler = async (url) => (new URL(url).port === "8188" ? { online: httpStatus < 400, httpStatus } : { online: false, httpStatus: null });
    const sys = await boot();
    const links = await sys.ecosystem.probeAllLinks();
    expect(bySlug(links, "comfyui").status).toBe(expected);
  });

  it("REQ-ECO-002: a slow (timed-out) probe resolves offline within ~1500ms and does not block inventory endpoints", async () => {
    ports.hostProbe.healthHandler = async (url, timeoutMs) => {
      if (new URL(url).port === "8188") {
        await delay(timeoutMs);
        return { online: false, httpStatus: null };
      }
      return { online: false, httpStatus: null };
    };
    ports.ollama.addModel({ name: "llama3.1:8b", sizeBytes: 5 * GiB });
    const sys = await boot();
    await sys.inventory.refreshInventory();

    const t0 = performance.now();
    const probing = sys.ecosystem.probeAllLinks();
    const snapStart = performance.now();
    const snapshot = await sys.inventory.getInventorySnapshot();
    expect(performance.now() - snapStart).toBeLessThan(500);
    expect(snapshot.models).toHaveLength(1);

    const links = await probing;
    expect(performance.now() - t0).toBeLessThan(2500);
    expect(bySlug(links, "comfyui").status).toBe("offline");
  });

  it("REQ-ECO-002: every probe emits ecosystem.probe.completed telemetry with status and HTTP code", async () => {
    comfyOnlineOthersRefused();
    const sys = await boot();
    const links = await sys.ecosystem.probeAllLinks();
    const attrs = telemetryEvents(sys, "ecosystem.probe.completed").map((e) => EcosystemProbeCompletedAttrsSchema.parse(e.attributes));
    const comfy = bySlug(links, "comfyui");
    expect(attrs.find((a) => a.app_id === comfy.id)).toMatchObject({ status: "online", http_status: 200 });
    expect(attrs.find((a) => a.app_id === bySlug(links, "openwebui").id)?.status).toBe("offline");
  });

  it("REQ-ECO-002: probe results are visible through listLinks after the cycle", async () => {
    comfyOnlineOthersRefused();
    const sys = await boot();
    await sys.ecosystem.probeAllLinks();
    const links = await sys.ecosystem.listLinks();
    expect(bySlug(links, "comfyui").status).toBe("online");
    expect(bySlug(links, "openwebui").status).toBe("offline");
  });
});

/* ========================================================================== */

describe("REQ-ECO-003 — Contextual model-card deep-link actions", () => {
  it("REQ-ECO-003: flux1-dev.safetensors exposes 'Open in ComfyUI' and ollama qwen2.5-coder:32b exposes 'Open in OpenWebUI'", async () => {
    writeModelFile(ws.scanDir, "flux1-dev.safetensors", safetensorsValidBytes());
    ports.ollama.addModel({ name: "qwen2.5-coder:32b", sizeBytes: 19 * GiB, family: "qwen2", parameterSize: "32.8B", quantizationLevel: "Q4_K_M" });
    const sys = await boot();
    const links = await sys.ecosystem.listLinks();
    const comfy = bySlug(links, "comfyui");
    const owui = bySlug(links, "openwebui");
    const { models } = await sys.inventory.refreshInventory();

    const flux = byFile(models, "flux1-dev.safetensors");
    expect(flux.category).toBe("image_generation");
    const fluxTarget = flux.externalLaunchTargets.find((t) => t.label === "Open in ComfyUI");
    expect(fluxTarget).toBeDefined();
    expect(fluxTarget?.appId).toBe(comfy.id);
    expect(origin(fluxTarget?.url ?? "http://x")).toBe(origin(comfy.url));

    const qwen = byOllamaName(models, "qwen2.5-coder:32b");
    const qwenTarget = qwen.externalLaunchTargets.find((t) => t.label === "Open in OpenWebUI");
    expect(qwenTarget).toBeDefined();
    expect(qwenTarget?.appId).toBe(owui.id);
    expect(qwen.externalLaunchTargets.some((t) => t.label === "Open in ComfyUI")).toBe(false);
    expect(flux.externalLaunchTargets.some((t) => t.label === "Open in OpenWebUI")).toBe(false);
  });

  it("REQ-ECO-003: video_generation models also expose 'Open in ComfyUI'", async () => {
    writeModelFile(ws.scanDir, "wan2.1-t2v-14b.safetensors", safetensorsValidBytes());
    const sys = await boot();
    const wan = byFile((await sys.inventory.refreshInventory()).models, "wan2.1-t2v-14b.safetensors");
    expect(wan.category).toBe("video_generation");
    expect(wan.externalLaunchTargets.some((t) => t.label === "Open in ComfyUI")).toBe(true);
  });

  it("REQ-ECO-003: a non-ollama coding GGUF exposes neither ComfyUI nor OpenWebUI targets", async () => {
    writeModelFile(ws.scanDir, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf", ggufValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "Qwen2.5-Coder-32B-Instruct-Q6_K.gguf");
    expect(model.externalLaunchTargets.some((t) => t.label === "Open in ComfyUI" || t.label === "Open in OpenWebUI")).toBe(false);
  });

  it("REQ-ECO-003: a manual category change to image_generation adds the ComfyUI target", async () => {
    writeModelFile(ws.scanDir, "custom-exp-v2.safetensors", safetensorsValidBytes());
    const sys = await boot();
    const model = byFile((await sys.inventory.refreshInventory()).models, "custom-exp-v2.safetensors");
    await sys.categorization.setManualCategory(model.id, "image_generation");
    const refreshed = await sys.inventory.getModelById(model.id);
    expect(refreshed.externalLaunchTargets.some((t) => t.label === "Open in ComfyUI")).toBe(true);
  });
});

/* ========================================================================== */

describe("REQ-ECO-004 — Bounded optional local startup command & diagnostic fallback", () => {
  async function bootWithLaunchableLink(): Promise<{ sys: LocalModelSystem; link: ExternalAppLink }> {
    const sys = await boot();
    const link = await sys.ecosystem.upsertLink({ name: "My Local UI", slug: "custom", url: "http://127.0.0.1:7777", healthPath: "/", launchCommand: "./start-ui.sh --port 7777" });
    return { sys, link };
  }

  it("REQ-ECO-004: a command that exits non-zero transitions offline -> starting -> offline with the last 20 stderr lines", async () => {
    const stderr = Array.from({ length: 25 }, (_, i) => `stderr line ${i + 1}`);
    ports.hostProbe.spawnScript = { exitAfterMs: 200, exitCode: 1, stderrLines: stderr };
    const { sys, link } = await bootWithLaunchableLink();
    await sys.ecosystem.probeAllLinks();
    expect((await sys.ecosystem.listLinks()).find((l) => l.id === link.id)?.status).toBe("offline");

    const observed = new Set<ExternalAppStatus>();
    const launching = sys.ecosystem.launchExternalApp(link.id, 10_000);
    const watcher = (async () => {
      for (let i = 0; i < 40; i += 1) {
        const current = (await sys.ecosystem.listLinks()).find((l) => l.id === link.id);
        if (current) observed.add(current.status);
        await delay(25);
      }
    })();
    const result = await launching;
    await watcher;

    expect(ports.hostProbe.spawnCalls).toEqual(["./start-ui.sh --port 7777"]);
    expect(observed.has("starting")).toBe(true);
    expect(result.status).toBe("offline");
    const lines = (result.lastStderrSnippet ?? "").split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
    expect(lines).toContain("stderr line 25");
    expect(lines).toContain("stderr line 6");
    expect(lines).not.toContain("stderr line 5");
    expect(lines.length).toBeLessThanOrEqual(20);
    expect((await sys.ecosystem.listLinks()).find((l) => l.id === link.id)?.lastStderrSnippet).toContain("stderr line 25");
  });

  it("REQ-ECO-004: a command that becomes healthy transitions starting -> online", async () => {
    ports.hostProbe.spawnScript = { exitAfterMs: null, exitCode: 0, stderrLines: [] };
    ports.hostProbe.healthHandler = async (url) => {
      const spawnedAt = ports.hostProbe.lastSpawnAt;
      const up = new URL(url).port === "7777" && spawnedAt !== null && Date.now() - spawnedAt > 300;
      return up ? { online: true, httpStatus: 200 } : { online: false, httpStatus: null };
    };
    const { sys, link } = await bootWithLaunchableLink();
    const t0 = performance.now();
    const result = await sys.ecosystem.launchExternalApp(link.id, 10_000);
    expect(result.status).toBe("online");
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(ports.hostProbe.spawnCalls).toHaveLength(1);
  });

  it("REQ-ECO-004: a command that never becomes healthy returns to offline once the startup timeout elapses", async () => {
    ports.hostProbe.spawnScript = { exitAfterMs: null, exitCode: 0, stderrLines: ["listening failed: EADDRINUSE"] };
    const { sys, link } = await bootWithLaunchableLink();
    const t0 = performance.now();
    const result = await sys.ecosystem.launchExternalApp(link.id, 1500);
    const elapsed = performance.now() - t0;
    expect(result.status).toBe("offline");
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(4000);
    expect(result.lastStderrSnippet ?? "").toContain("EADDRINUSE");
  });

  it("REQ-ECO-004: launching a link without a configured launch_command fails and spawns nothing", async () => {
    const sys = await boot();
    const link = await sys.ecosystem.upsertLink({ name: "No Command", url: "http://127.0.0.1:6006", launchCommand: null });
    await expectDomainError(sys.ecosystem.launchExternalApp(link.id, 1000), ["EXTERNAL_LAUNCH_FAILED", "VALIDATION_ERROR"]);
    expect(ports.hostProbe.spawnCalls).toHaveLength(0);
  });

  it("REQ-ECO-004: launching an already-online app does not spawn a second process", async () => {
    ports.hostProbe.healthHandler = async (url) => (new URL(url).port === "7777" ? { online: true, httpStatus: 200 } : { online: false, httpStatus: null });
    const { sys, link } = await bootWithLaunchableLink();
    await sys.ecosystem.probeAllLinks();
    const result = await sys.ecosystem.launchExternalApp(link.id, 1000);
    expect(result.status).toBe("online");
    expect(ports.hostProbe.spawnCalls).toHaveLength(0);
  });

  it("REQ-ECO-004: launching an unknown link fails with EXTERNAL_APP_NOT_FOUND", async () => {
    const sys = await boot();
    await expectDomainError(sys.ecosystem.launchExternalApp("ghost", 1000), "EXTERNAL_APP_NOT_FOUND");
  });
});
