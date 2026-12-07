/**
 * Capability: inventory_and_lifecycle — Live FSEvents Directory Watcher & Partial Downloads (REQ-INV-009)
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ModelRecordSchema,
  type CreateLocalModelSystem,
  type LocalModelSystem,
  type SystemConfig,
} from "../../contracts/index.js";
import { createLocalModelSystem as createLocalModelSystemImpl } from "../../src/system.js";
import {
  buildConfig,
  createMockPorts,
  createTempWorkspace,
  expectDomainError,
  findByFile,
  ggufValidBytes,
  safetensorsValidBytes,
  sha256Hex,
  waitFor,
  writeModelFile,
  type MockPorts,
  type TempWorkspace,
} from "../helpers/fixtures.js";

const createLocalModelSystem: CreateLocalModelSystem = createLocalModelSystemImpl;

let ws: TempWorkspace;
let ports: MockPorts;
let system: LocalModelSystem | undefined;

async function boot(
  overrides: Partial<Omit<SystemConfig, "ports">> = {},
): Promise<LocalModelSystem> {
  system = await createLocalModelSystem(buildConfig(ws, ports, overrides));
  return system;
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

describe("REQ-INV-009 — Partial download suffixes & downloading RuntimeState", () => {
  it("detects .part, .incomplete, .crdownload, .aria2 sidecars, and Safari .download bundles as downloading while ignoring .quarantine", async () => {
    writeModelFile(ws.scanDir, "Qwen3-14B-Q8_0.gguf.part", Buffer.alloc(1024, 1));
    writeModelFile(
      ws.scanDir,
      "flux1-dev.safetensors.incomplete",
      Buffer.alloc(2048, 2),
    );
    writeModelFile(
      ws.scanDir,
      "Mistral-7B-Q4_K_M.gguf.crdownload",
      Buffer.alloc(512, 3),
    );
    writeModelFile(
      ws.scanDir,
      "SafariModel-8B-Q6_K.gguf.download/SafariModel-8B-Q6_K.gguf",
      Buffer.alloc(768, 4),
    );
    writeModelFile(ws.scanDir, "AriaModel-7B-Q4_K_M.gguf", ggufValidBytes(128));
    writeModelFile(
      ws.scanDir,
      "AriaModel-7B-Q4_K_M.gguf.aria2",
      Buffer.from("aria2-ctrl"),
    );
    // Quarantined corrupt file must remain excluded
    writeModelFile(
      ws.scanDir,
      "Corrupt-7B-Q4_K_M.gguf.part.quarantine",
      Buffer.alloc(512, 9),
    );

    const sys = await boot();
    const snapshot = await sys.inventory.refreshInventory();

    expect(snapshot.models).toHaveLength(5);
    for (const model of snapshot.models) {
      expect(ModelRecordSchema.safeParse(model).success).toBe(true);
      expect(model.runtimeState).toBe("downloading");
      expect(model.securityScanStatus).toBe("pending");
      expect(model.securityScanTag).toBe("unverified");
      expect(model.sha256).toBeNull();
    }

    const qwen = snapshot.models.find((m) => m.name === "Qwen3-14B-Q8_0.gguf")!;
    expect(qwen).toBeDefined();
    expect(qwen.fileSizeBytes).toBe(1024);

    // Loading a partial/downloading model is rejected
    await expectDomainError(
      sys.inventory.transitionLifecycle({ modelId: qwen.id, action: "load" }),
      "VALIDATION_ERROR",
    );
  });

  it("defers deprecation of older models while a higher-quant .part download is still in progress", async () => {
    const oldPath = writeModelFile(
      ws.scanDir,
      "TinyLlama-1.1B-Q4_K_M.gguf",
      ggufValidBytes(64),
      new Date("2024-01-01T00:00:00Z"),
    );
    expect(fs.existsSync(oldPath)).toBe(true);

    const partPath = writeModelFile(
      ws.scanDir,
      "TinyLlama-1.1B-Q8_0.gguf.part",
      Buffer.alloc(128, 0xaa),
    );

    const sys = await boot();
    const duringDownload = await sys.inventory.refreshInventory();
    const oldDuring = duringDownload.models.find(
      (m) => m.name === "TinyLlama-1.1B-Q4_K_M.gguf",
    )!;
    const partialNew = duringDownload.models.find(
      (m) => m.name === "TinyLlama-1.1B-Q8_0.gguf",
    )!;

    expect(partialNew.runtimeState).toBe("downloading");
    expect(oldDuring.deprecationState).toBe("active");

    // Save a note while downloading — must survive final rename under the same canonical ID
    await sys.inventory.saveModelNote({
      modelId: partialNew.id,
      markdown: "External download via CLI",
      tags: ["cli"],
    });

    // Finalize download
    const finalBytes = ggufValidBytes(256);
    const finalPath = path.join(ws.scanDir, "TinyLlama-1.1B-Q8_0.gguf");
    fs.writeFileSync(partPath, finalBytes);
    fs.renameSync(partPath, finalPath);

    const afterComplete = await sys.inventory.refreshInventory();
    const completedNew = afterComplete.models.find(
      (m) => m.name === "TinyLlama-1.1B-Q8_0.gguf",
    )!;
    const oldAfter = afterComplete.models.find(
      (m) => m.name === "TinyLlama-1.1B-Q4_K_M.gguf",
    )!;

    expect(completedNew.id).toBe(partialNew.id);
    expect(completedNew.runtimeState).toBe("downloaded");
    expect(completedNew.securityScanStatus).toBe("clean");
    expect(completedNew.securityScanTag).toBe("gguf-verified");
    expect(completedNew.sha256).toBe(sha256Hex(finalBytes));
    expect(completedNew.note?.markdown).toBe("External download via CLI");
    expect(oldAfter.deprecationState).toBe("deprecated");
    expect(oldAfter.supersededByModelId).toBe(completedNew.id);
  });
});

describe("REQ-INV-009 — Live FSEvents directory watcher without manual rescans", () => {
  it("automatically detects external .part creation, final .gguf rename, and file deletion without calling refreshInventory()", async () => {
    const sys = await boot({ watchDirectories: true, watchSettleMs: 140 });
    await sys.inventory.refreshInventory();

    const subDir = path.join(ws.scanDir, "external-hf");
    fs.mkdirSync(subDir, { recursive: true });
    const partFile = path.join(subDir, "External-8B-Q6_K.gguf.part");
    const finalFile = path.join(subDir, "External-8B-Q6_K.gguf");

    // 1) Another process starts writing a partial file
    fs.writeFileSync(partFile, Buffer.alloc(4096, 0x11));

    const discoveredPartial = await waitFor(async () => {
      const snap = await sys.inventory.getInventorySnapshot();
      return snap.models.find((m) => m.name === "External-8B-Q6_K.gguf");
    }, 4000);

    expect(discoveredPartial.runtimeState).toBe("downloading");
    expect(discoveredPartial.securityScanStatus).toBe("pending");

    // 2) External process finishes writing valid GGUF bytes and renames .part -> .gguf
    const validBytes = ggufValidBytes(8192);
    fs.writeFileSync(partFile, validBytes);
    fs.renameSync(partFile, finalFile);

    const discoveredFinal = await waitFor(async () => {
      const snap = await sys.inventory.getInventorySnapshot();
      const found = snap.models.find((m) => m.name === "External-8B-Q6_K.gguf");
      return found && found.runtimeState === "downloaded" ? found : undefined;
    }, 4000);

    expect(discoveredFinal.id).toBe(discoveredPartial.id);
    expect(discoveredFinal.securityScanStatus).toBe("clean");
    expect(discoveredFinal.securityScanTag).toBe("gguf-verified");
    expect(discoveredFinal.sha256).toBe(sha256Hex(validBytes));

    // 3) External process removes the file -> disappears automatically
    fs.unlinkSync(finalFile);

    await waitFor(async () => {
      const snap = await sys.inventory.getInventorySnapshot();
      return snap.models.some((m) => m.name === "External-8B-Q6_K.gguf")
        ? undefined
        : true;
    }, 4000);
  });

  it("tracks direct streaming into a .gguf file (no .part suffix) as downloading until writes settle, then transitions to downloaded", async () => {
    const sys = await boot({ watchDirectories: true, watchSettleMs: 260 });
    await sys.inventory.refreshInventory();

    const targetPath = path.join(ws.scanDir, "CurlStreamed-7B-Q4_K_M.gguf");
    const fullPayload = ggufValidBytes(16 * 1024);

    // Simulate `curl -o`: create empty 0-byte file first
    const fd = fs.openSync(targetPath, "w");
    try {
      const whileEmpty = await waitFor(async () => {
        const snap = await sys.inventory.getInventorySnapshot();
        return snap.models.find(
          (m) => m.name === "CurlStreamed-7B-Q4_K_M.gguf",
        );
      }, 4000);

      expect(whileEmpty.runtimeState).toBe("downloading");
      expect(whileEmpty.securityScanStatus).toBe("pending");

      // Stream first half, then second half
      const half = fullPayload.length / 2;
      fs.writeSync(fd, fullPayload.subarray(0, half));
      await new Promise((r) => setTimeout(r, 70));
      fs.writeSync(fd, fullPayload.subarray(half));
    } finally {
      fs.closeSync(fd);
    }

    // Once quiescent past watchSettleMs, automatically scans and transitions to downloaded
    const settled = await waitFor(async () => {
      const snap = await sys.inventory.getInventorySnapshot();
      const found = snap.models.find(
        (m) => m.name === "CurlStreamed-7B-Q4_K_M.gguf",
      );
      return found && found.runtimeState === "downloaded" ? found : undefined;
    }, 4000);

    expect(settled.fileSizeBytes).toBe(fullPayload.length);
    expect(settled.securityScanStatus).toBe("clean");
    expect(settled.securityScanTag).toBe("gguf-verified");
    expect(settled.sha256).toBe(sha256Hex(fullPayload));
  });

  it("automatically attaches a recursive watcher when a configured scan directory (e.g. ~/models) is created after startup", async () => {
    const lateModelsDir = path.join(ws.root, "late-user-models");
    expect(fs.existsSync(lateModelsDir)).toBe(false);

    const sys = await boot({
      scanDirectories: [ws.scanDir, lateModelsDir],
      watchDirectories: true,
      watchSettleMs: 140,
    });
    await sys.inventory.refreshInventory();

    // Create the directory after startup and drop a safetensors model into it
    fs.mkdirSync(lateModelsDir, { recursive: true });
    await new Promise((r) => setTimeout(r, 80));
    fs.writeFileSync(
      path.join(lateModelsDir, "late-flux.safetensors"),
      safetensorsValidBytes(),
    );

    const discovered = await waitFor(async () => {
      const snap = await sys.inventory.getInventorySnapshot();
      return findByFile(snap.models, "late-flux.safetensors");
    }, 4000);

    expect(discovered).toBeDefined();
    expect(discovered?.runtimeState).toBe("downloaded");
    expect(discovered?.securityScanTag).toBe("safetensors-verified");
  });
});
