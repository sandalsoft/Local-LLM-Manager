import * as path from "node:path";
import type {
  CreateLocalModelSystem,
  LocalModelSystem,
  SystemConfig,
} from "../contracts/index.js";
import { LocalSqliteStore } from "./server/db/sqlite.js";
import {
  DefaultHostProbePort,
  DefaultHuggingFacePort,
  DefaultLlamaCppPort,
  DefaultLlmClassificationPort,
  DefaultOllamaPort,
  DefaultXSyndicationPort,
} from "./server/ports/default-ports.js";
import { StaticMalwareScanner } from "./server/security/malware-scanner.js";
import { ArenaService } from "./server/services/arena-service.js";
import { EcosystemService } from "./server/services/ecosystem-service.js";
import { SmartIngestionService } from "./server/services/ingestion-service.js";
import { IntelligenceService } from "./server/services/intelligence-service.js";
import { InventoryService } from "./server/services/inventory-service.js";
import { JsonlTelemetryEmitter } from "./server/telemetry/emitter.js";

export const createLocalModelSystem: CreateLocalModelSystem = async (
  config: SystemConfig,
): Promise<LocalModelSystem> => {
  const telemetry = new JsonlTelemetryEmitter(config.telemetryLogPath ?? null);
  const store = new LocalSqliteStore(config.sqlitePath);

  const ollamaPort = config.ports?.ollama ?? new DefaultOllamaPort();
  const llamaCppPort = config.ports?.llamaCpp ?? new DefaultLlamaCppPort();
  const huggingFacePort =
    config.ports?.huggingFace ?? new DefaultHuggingFacePort();
  const xSyndicationPort =
    config.ports?.xSyndication ?? new DefaultXSyndicationPort();
  const hostProbePort = config.ports?.hostProbe ?? new DefaultHostProbePort();
  const llmClassifierPort =
    "llmClassifier" in (config.ports ?? {})
      ? config.ports?.llmClassifier
      : new DefaultLlmClassificationPort(ollamaPort);

  const resolvedDownloadDir = path.resolve(config.downloadDirectory);
  const dedupedScanDirs = Array.from(
    new Set(config.scanDirectories.map((d) => path.resolve(d))),
  );

  // Initialize EcosystemService first so default ComfyUI/OpenWebUI entries are seeded (REQ-ECO-001)
  const ecosystem = new EcosystemService(store, hostProbePort, telemetry);
  const malwareScanner = new StaticMalwareScanner(telemetry);

  const inventory = new InventoryService(
    store,
    malwareScanner,
    ollamaPort,
    llamaCppPort,
    hostProbePort,
    dedupedScanDirs,
    telemetry,
    config.osSafetyReserveBytes,
  );

  const intelligence = new IntelligenceService(
    store,
    inventory,
    llmClassifierPort,
    telemetry,
    config.monthlyCloudBudgetUsd ?? 1.0,
  );

  inventory.bindPeerServices({
    categorization: intelligence,
    deprecation: intelligence,
    ecosystem,
  });

  const ingestion = new SmartIngestionService(
    store,
    inventory,
    intelligence,
    malwareScanner,
    huggingFacePort,
    xSyndicationPort,
    hostProbePort,
    resolvedDownloadDir,
    telemetry,
  );

  const arena = new ArenaService(
    store,
    inventory,
    ollamaPort,
    llamaCppPort,
    telemetry,
  );

  return {
    inventory,
    malwareScanner,
    categorization: intelligence,
    deprecation: intelligence,
    ingestion,
    arena,
    ecosystem,
    telemetry,
    async close(): Promise<void> {
      store.close();
    },
  };
};
