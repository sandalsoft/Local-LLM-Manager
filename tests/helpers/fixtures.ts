/**
 * Shared clean-room test fixtures: temp workspaces, binary model artifacts, and
 * deterministic offline mocks for every injectable port in `SystemConfig.ports`.
 *
 * Derived exclusively from specs/*, contracts/*.ts and the Stage 6A brief.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import {
  ContractDomainError,
  type ChatGenerationChunk,
  type ContractErrorCode,
  type HostProbePortContract,
  type HuggingFaceFileEntry,
  type HuggingFacePortContract,
  type HuggingFaceRepoMetadata,
  type LlamaCppPortContract,
  type LlmClassificationPortContract,
  type LocalModelSystem,
  type ManagedLlamaProcessInfo,
  type ModelCategory,
  type ModelRecord,
  type OllamaPortContract,
  type OllamaRunningEntry,
  type OllamaTagEntry,
  type SystemConfig,
  type TelemetryEnvelope,
  type TelemetryEventName,
  type XSyndicationPortContract,
} from "../../contracts/index.js";

/* ============================================================================
 * Units & host baseline (CONST-HW-001)
 * ========================================================================== */

export const GiB = 1024 ** 3;
export const HOST_PHYSICAL_BYTES = 128 * GiB;
export const OS_RESERVE_BYTES = 16 * GiB;
export const ALLOCATABLE_CEILING_BYTES = 112 * GiB;
export const TARGET_ENVELOPE_BYTES = 0.65 * ALLOCATABLE_CEILING_BYTES; // 72.8 GiB

/* ============================================================================
 * Temp workspace
 * ========================================================================== */

export interface TempWorkspace {
  readonly root: string;
  readonly scanDir: string;
  readonly downloadDir: string;
  readonly sqlitePath: string;
  readonly telemetryLogPath: string;
  cleanup(): void;
}

export function createTempWorkspace(): TempWorkspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cleanroom-"));
  const scanDir = path.join(root, "models");
  const downloadDir = path.join(root, "downloads");
  fs.mkdirSync(scanDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  return {
    root,
    scanDir,
    downloadDir,
    sqlitePath: path.join(root, "control-plane.sqlite"),
    telemetryLogPath: path.join(root, "telemetry.jsonl"),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export function buildConfig(
  ws: TempWorkspace,
  ports: MockPorts,
  overrides: Partial<Omit<SystemConfig, "ports">> = {},
): SystemConfig {
  return {
    sqlitePath: ws.sqlitePath,
    scanDirectories: [ws.scanDir],
    downloadDirectory: ws.downloadDir,
    telemetryLogPath: ws.telemetryLogPath,
    ...overrides,
    ports: {
      ollama: ports.ollama,
      llamaCpp: ports.llamaCpp,
      huggingFace: ports.huggingFace,
      xSyndication: ports.xSyndication,
      llmClassifier: ports.llmClassifier,
      hostProbe: ports.hostProbe,
    },
  };
}

/* ============================================================================
 * Binary model artifacts (REQ-INV-003 / REQ-INV-004 / REQ-INV-005)
 * ========================================================================== */

/** "GGUF" + uint32LE version 3 + uint64LE tensor_count 0 + uint64LE kv_count 0, optionally zero-padded. */
export function ggufValidBytes(totalLength = 24): Buffer {
  const buf = Buffer.alloc(Math.max(24, totalLength));
  buf.write("GGUF", 0, "ascii");
  buf.writeUInt32LE(3, 4);
  buf.writeBigUInt64LE(0n, 8);
  buf.writeBigUInt64LE(0n, 16);
  return buf;
}

/** 6 bytes: "GGUF\x03\x00" — truncated tensor header. */
export function ggufTruncatedBytes(): Buffer {
  return Buffer.from("GGUF\x03\x00", "latin1");
}

/** uint64LE header length + JSON header `{"__metadata__":{"format":"pt"}}`. */
export function safetensorsValidBytes(): Buffer {
  const json = Buffer.from(JSON.stringify({ __metadata__: { format: "pt" } }), "utf8");
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length), 0);
  return Buffer.concat([len, json]);
}

/** Header claims 1000 bytes of JSON but only 10 are present. */
export function safetensorsTruncatedBytes(): Buffer {
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(1000n, 0);
  return Buffer.concat([len, Buffer.from('{"__metad', "utf8")]);
}

/** Pickle v2: collections.OrderedDict() — allowlisted. */
export function pickleSafeBytes(): Buffer {
  return Buffer.from("\x80\x02ccollections\nOrderedDict\n)R.", "latin1");
}

/** Pickle v2: torch._utils._rebuild_tensor_v2() — allowlisted torch global. */
export function pickleTorchSafeBytes(): Buffer {
  return Buffer.from("\x80\x02ctorch._utils\n_rebuild_tensor_v2\n)R.", "latin1");
}

/** Pickle v2: os.system("echo bad") via GLOBAL opcode. */
export function pickleMaliciousBytes(command = "echo bad"): Buffer {
  return Buffer.from(`\x80\x02cos\nsystem\n(V${command}\ntR.`, "latin1");
}

/** Pickle v2: builtins.eval(...) — `builtins` is only allowlisted for safe primitives. */
export function pickleBuiltinsEvalBytes(): Buffer {
  return Buffer.from("\x80\x02cbuiltins\neval\n(Vprint(1)\ntR.", "latin1");
}

/** Pickle v4: os.system("echo bad") via SHORT_BINUNICODE + STACK_GLOBAL (no GLOBAL opcode). */
export function pickleStackGlobalMaliciousBytes(): Buffer {
  const sbu = (s: string) => Buffer.concat([Buffer.from([0x8c, s.length]), Buffer.from(s, "latin1")]);
  return Buffer.concat([
    Buffer.from([0x80, 0x04]),
    sbu("os"),
    sbu("system"),
    Buffer.from([0x93]), // STACK_GLOBAL
    sbu("echo bad"),
    Buffer.from([0x85, 0x52, 0x2e]), // TUPLE1, REDUCE, STOP
  ]);
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function writeModelFile(dir: string, fileName: string, bytes: Buffer, mtime?: Date): string {
  const filePath = path.join(dir, fileName);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, bytes);
  if (mtime) fs.utimesSync(filePath, mtime, mtime);
  return filePath;
}

/* ============================================================================
 * Async utilities
 * ========================================================================== */

export function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Resolves when the signal aborts, or after `maxMs` as a safety net so mocks never hang forever. */
export function waitForAbort(signal: AbortSignal | undefined, maxMs: number): Promise<"aborted" | "expired"> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve("aborted");
    const timer = setTimeout(() => resolve("expired"), maxMs);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve("aborted");
      },
      { once: true },
    );
  });
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  timeoutMs = 5000,
  intervalMs = 10,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await delay(intervalMs);
  }
}

export interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

export function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/* ============================================================================
 * Assertions
 * ========================================================================== */

export async function expectDomainError(
  action: Promise<unknown> | (() => Promise<unknown>),
  codes: ContractErrorCode | readonly ContractErrorCode[],
): Promise<ContractDomainError> {
  const allowed = typeof codes === "string" ? [codes] : codes;
  let caught: unknown;
  try {
    await (typeof action === "function" ? action() : action);
  } catch (err) {
    caught = err;
  }
  expect(caught, `expected ContractDomainError(${allowed.join("|")}) but call resolved`).toBeDefined();
  expect(caught).toBeInstanceOf(ContractDomainError);
  const domainError = caught as ContractDomainError;
  expect(allowed).toContain(domainError.code);
  return domainError;
}

/** Collects every finite number nested anywhere inside a value. */
export function collectNumbers(value: unknown, out: number[] = []): number[] {
  if (typeof value === "number" && Number.isFinite(value)) out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectNumbers(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => collectNumbers(v, out));
  return out;
}

export function approxEqual(actual: number, expected: number, relTolerance = 0.01): boolean {
  return Math.abs(actual - expected) <= Math.abs(expected) * relTolerance;
}

export function byFile(models: readonly ModelRecord[], fileName: string): ModelRecord {
  const found = models.find((m) => m.filePath !== null && path.basename(m.filePath) === fileName);
  if (!found) {
    throw new Error(`No ModelRecord for file ${fileName}; have: ${models.map((m) => m.filePath ?? m.name).join(", ")}`);
  }
  return found;
}

export function findByFile(models: readonly ModelRecord[], fileName: string): ModelRecord | undefined {
  return models.find((m) => m.filePath !== null && path.basename(m.filePath) === fileName);
}

export function byOllamaName(models: readonly ModelRecord[], name: string): ModelRecord {
  const found =
    models.find((m) => m.backend === "ollama" && m.name === name) ??
    models.find((m) => m.backend === "ollama" && m.name.includes(name));
  if (!found) throw new Error(`No ollama ModelRecord named ${name}; have: ${models.map((m) => m.name).join(", ")}`);
  return found;
}

export function telemetryEvents(system: LocalModelSystem, name: TelemetryEventName): TelemetryEnvelope[] {
  return system.telemetry.getRecentEvents(1000).filter((e) => e.event_name === name);
}

export function p95(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

/* ============================================================================
 * Mock: Ollama (INT-OLLAMA)
 * ========================================================================== */

export type ChatBehavior =
  | { readonly kind: "tokens"; readonly tokens: readonly string[]; readonly firstTokenDelayMs?: number; readonly interTokenDelayMs?: number }
  | { readonly kind: "stall"; readonly maxStallMs?: number }
  | { readonly kind: "fail"; readonly afterTokens?: number; readonly message?: string };

export interface ChatCallRecord {
  readonly target: string;
  readonly prompt: string;
  readonly imageAttachmentBase64: string | null | undefined;
  readonly startedAt: number;
  aborted: boolean;
}

class ChatScript {
  readonly behaviors = new Map<string, ChatBehavior>();
  readonly calls: ChatCallRecord[] = [];
  inFlight = 0;
  maxInFlight = 0;

  async *run(
    target: string,
    prompt: string,
    image: string | null | undefined,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<ChatGenerationChunk> {
    const record: ChatCallRecord = { target, prompt, imageAttachmentBase64: image, startedAt: Date.now(), aborted: false };
    this.calls.push(record);
    signal?.addEventListener("abort", () => (record.aborted = true), { once: true });
    const behavior = this.behaviors.get(target) ?? {
      kind: "tokens",
      tokens: ["Hello", " from", ` ${target}`],
    };
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (behavior.kind === "stall") {
        await waitForAbort(signal, behavior.maxStallMs ?? 5000);
        throw abortError();
      }
      if (behavior.kind === "fail") {
        for (let i = 0; i < (behavior.afterTokens ?? 0); i += 1) {
          await delay(5, signal);
          yield { tokenDelta: `partial${i} `, done: false };
        }
        throw new Error(behavior.message ?? `backend crashed for ${target}`);
      }
      await delay(behavior.firstTokenDelayMs ?? 10, signal);
      for (let i = 0; i < behavior.tokens.length; i += 1) {
        if (i > 0) await delay(behavior.interTokenDelayMs ?? 5, signal);
        yield { tokenDelta: behavior.tokens[i] ?? "", done: false };
      }
      yield { tokenDelta: "", done: true };
    } finally {
      this.inFlight -= 1;
    }
  }
}

export interface MockOllamaModel extends OllamaTagEntry {
  /** VRAM reported by /api/ps when loaded; defaults to round(1.2 * sizeBytes). */
  readonly vramBytes?: number;
}

export class MockOllama implements OllamaPortContract {
  reachable = true;
  readonly installed = new Map<string, MockOllamaModel>();
  readonly running = new Map<string, number>();
  readonly keepAliveCalls: Array<{ modelName: string; keepAlive: "-1" | "5m" | "0" }> = [];
  readonly deleteCalls: string[] = [];
  readonly chat = new ChatScript();

  addModel(entry: Partial<MockOllamaModel> & { name: string; sizeBytes: number }): void {
    this.installed.set(entry.name, {
      digest: sha256Hex(entry.name),
      modifiedAt: "2025-06-01T00:00:00.000Z",
      ...entry,
    });
  }

  setRunning(name: string, vramBytes?: number): void {
    this.running.set(name, vramBytes ?? this.vramFor(name));
  }

  vramFor(name: string): number {
    const model = this.installed.get(name);
    if (!model) return 0;
    return model.vramBytes ?? Math.round(model.sizeBytes * 1.2);
  }

  async isReachable(): Promise<boolean> {
    return this.reachable;
  }

  async listInstalledModels(): Promise<readonly OllamaTagEntry[]> {
    if (!this.reachable) throw new Error("ECONNREFUSED 127.0.0.1:11434");
    return [...this.installed.values()];
  }

  async listRunningModels(): Promise<readonly OllamaRunningEntry[]> {
    if (!this.reachable) throw new Error("ECONNREFUSED 127.0.0.1:11434");
    return [...this.running.entries()].map(([name, sizeVramBytes]) => ({ name, sizeVramBytes, expiresAt: null }));
  }

  async setKeepAlive(modelName: string, keepAlive: "-1" | "5m" | "0"): Promise<void> {
    this.keepAliveCalls.push({ modelName, keepAlive });
    if (keepAlive === "0") this.running.delete(modelName);
    else if (!this.running.has(modelName)) this.running.set(modelName, this.vramFor(modelName));
  }

  async deleteModel(modelName: string): Promise<void> {
    this.deleteCalls.push(modelName);
    this.installed.delete(modelName);
    this.running.delete(modelName);
  }

  async pullModelStream(
    modelName: string,
    onProgress: (downloadedBytes: number, totalBytes: number) => void,
  ): Promise<void> {
    onProgress(1, 1);
    this.addModel({ name: modelName, sizeBytes: 1 * GiB });
  }

  streamChat(params: {
    readonly modelName: string;
    readonly prompt: string;
    readonly imageAttachmentBase64?: string | null;
    readonly signal?: AbortSignal;
  }): AsyncIterable<ChatGenerationChunk> {
    // Ollama implicitly loads a model on first chat request.
    if (!this.running.has(params.modelName)) this.running.set(params.modelName, this.vramFor(params.modelName));
    return this.chat.run(params.modelName, params.prompt, params.imageAttachmentBase64, params.signal);
  }
}

/* ============================================================================
 * Mock: llama.cpp managed servers (INT-LLAMACPP)
 * ========================================================================== */

export class MockLlamaCpp implements LlamaCppPortContract {
  readonly processes = new Map<number, ManagedLlamaProcessInfo>();
  readonly signals: Array<{ pid: number; signal: "SIGSTOP" | "SIGCONT" | "SIGTERM" }> = [];
  readonly startCalls: string[] = [];
  readonly chat = new ChatScript();
  private nextPid = 4242;

  addProcess(modelPath: string, paused = false): ManagedLlamaProcessInfo {
    const info: ManagedLlamaProcessInfo = { pid: this.nextPid++, modelPath, port: 39000 + this.processes.size, paused };
    this.processes.set(info.pid, info);
    return info;
  }

  async listProcesses(): Promise<readonly ManagedLlamaProcessInfo[]> {
    return [...this.processes.values()];
  }

  async startServer(modelPath: string): Promise<ManagedLlamaProcessInfo> {
    this.startCalls.push(modelPath);
    return this.addProcess(modelPath);
  }

  async sendSignal(pid: number, signal: "SIGSTOP" | "SIGCONT" | "SIGTERM"): Promise<void> {
    this.signals.push({ pid, signal });
    const info = this.processes.get(pid);
    if (!info) throw new Error(`ESRCH: no such process ${pid}`);
    if (signal === "SIGTERM") this.processes.delete(pid);
    else this.processes.set(pid, { ...info, paused: signal === "SIGSTOP" });
  }

  streamChat(params: {
    readonly pid: number;
    readonly modelPath: string;
    readonly prompt: string;
    readonly imageAttachmentBase64?: string | null;
    readonly signal?: AbortSignal;
  }): AsyncIterable<ChatGenerationChunk> {
    return this.chat.run(path.basename(params.modelPath), params.prompt, params.imageAttachmentBase64, params.signal);
  }
}

/* ============================================================================
 * Mock: Hugging Face Hub (INT-HF-HUB)
 * ========================================================================== */

export function hfFile(
  filePath: string,
  sizeBytes: number,
  overrides: Partial<HuggingFaceFileEntry> = {},
): HuggingFaceFileEntry {
  return { path: filePath, sizeBytes, sha256: null, securityStatus: "clean", securityFindings: [], ...overrides };
}

export function hfRepo(
  repoId: string,
  files: readonly HuggingFaceFileEntry[],
  overrides: Partial<HuggingFaceRepoMetadata> = {},
): HuggingFaceRepoMetadata {
  return {
    repoId,
    pipelineTag: "text-generation",
    tags: [],
    createdAt: "2025-04-29T00:00:00.000Z",
    lastModified: "2025-05-01T00:00:00.000Z",
    files,
    ...overrides,
  };
}

export interface DownloadGate {
  readonly atBytes: number;
  readonly reached: Deferred;
  readonly release: Deferred;
  used: boolean;
}

export class MockHuggingFace implements HuggingFacePortContract {
  readonly repos = new Map<string, HuggingFaceRepoMetadata>();
  readonly community = new Map<string, HuggingFaceRepoMetadata[]>();
  /** Downloadable content keyed by repo-relative file path. */
  readonly contents = new Map<string, Buffer>();
  readonly metadataCalls: string[] = [];
  readonly searchCalls: string[] = [];
  readonly communityCalls: string[] = [];
  readonly downloadCalls: Array<{ url: string; destinationPath: string; resumeFromBytes: number }> = [];
  bytesServed = 0;
  chunkCount = 8;
  gate: DownloadGate | null = null;

  addRepo(repo: HuggingFaceRepoMetadata): void {
    this.repos.set(repo.repoId, repo);
  }

  armGate(atBytes: number): DownloadGate {
    this.gate = { atBytes, reached: deferred(), release: deferred(), used: false };
    return this.gate;
  }

  async getRepoMetadata(repoId: string): Promise<HuggingFaceRepoMetadata> {
    this.metadataCalls.push(repoId);
    const repo = this.repos.get(repoId);
    if (!repo) throw new Error(`HTTP 404: repository ${repoId} not found`);
    return repo;
  }

  async searchRepos(query: string, limit = 10): Promise<readonly string[]> {
    this.searchCalls.push(query);
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const q = norm(query);
    if (q.length === 0) return [];
    return [...this.repos.keys()].filter((id) => norm(id).includes(q)).slice(0, limit);
  }

  async findCommunityGgufRepos(baseRepoId: string): Promise<readonly HuggingFaceRepoMetadata[]> {
    this.communityCalls.push(baseRepoId);
    return this.community.get(baseRepoId) ?? [];
  }

  private contentFor(url: string): Buffer | undefined {
    const decoded = decodeURIComponent(url);
    for (const [filePath, content] of this.contents) {
      if (decoded.endsWith(`/${filePath}`)) return content;
    }
    return undefined;
  }

  async downloadFileRange(params: {
    readonly url: string;
    readonly destinationPath: string;
    readonly resumeFromBytes: number;
    readonly onProgress: (downloadedBytes: number, totalBytes: number) => void;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly bytesWritten: number; readonly sha256: string }> {
    const { url, destinationPath, resumeFromBytes, onProgress, signal } = params;
    this.downloadCalls.push({ url, destinationPath, resumeFromBytes });
    const content = this.contentFor(url);
    if (!content) {
      // Unregistered (multi-GB) artifacts never complete; they wait for cancellation.
      await waitForAbort(signal, 10_000);
      throw abortError();
    }
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    if (resumeFromBytes === 0 || !fs.existsSync(destinationPath)) fs.writeFileSync(destinationPath, Buffer.alloc(0));
    else fs.truncateSync(destinationPath, resumeFromBytes);

    const chunkSize = Math.ceil(content.length / this.chunkCount);
    let offset = resumeFromBytes;
    let written = 0;
    while (offset < content.length) {
      const gate = this.gate;
      if (gate && !gate.used && offset >= gate.atBytes) {
        gate.used = true;
        gate.reached.resolve();
        const outcome = await Promise.race([
          gate.release.promise.then(() => "released" as const),
          waitForAbort(signal, 10_000),
        ]);
        if (outcome !== "released") throw abortError();
      }
      if (signal?.aborted) throw abortError();
      const end = Math.min(offset + chunkSize, content.length);
      fs.appendFileSync(destinationPath, content.subarray(offset, end));
      written += end - offset;
      this.bytesServed += end - offset;
      offset = end;
      onProgress(offset, content.length);
      await delay(2, signal);
    }
    return { bytesWritten: written, sha256: sha256Hex(fs.readFileSync(destinationPath)) };
  }
}

/* ============================================================================
 * Mock: X syndication (INT-X-SYNDICATION)
 * ========================================================================== */

export class MockXSyndication implements XSyndicationPortContract {
  readonly posts = new Map<string, { text: string; expandedUrls: readonly string[] }>();
  readonly calls: string[] = [];

  async fetchPostTextAndUrls(postUrl: string): Promise<{ readonly text: string; readonly expandedUrls: readonly string[] }> {
    this.calls.push(postUrl);
    const post = this.posts.get(postUrl);
    if (!post) throw new Error(`HTTP 404: post ${postUrl} not found`);
    return post;
  }
}

/* ============================================================================
 * Mock: LLM metadata classifier (REQ-INT-002)
 * ========================================================================== */

export type ClassifierMode =
  | { readonly kind: "unreachable" }
  | { readonly kind: "hang" }
  | {
      readonly kind: "respond";
      readonly category: ModelCategory;
      readonly confidence: number;
      readonly source: "local_llm" | "cloud_fallback";
      readonly estimatedCloudCostUsd: number;
    };

export class MockLlmClassifier implements LlmClassificationPortContract {
  mode: ClassifierMode = { kind: "unreachable" };
  readonly calls: Array<{ name: string; family: string; format: string; tags: readonly string[] }> = [];

  async classifyModelMetadata(metadataSummary: {
    readonly name: string;
    readonly family: string;
    readonly format: string;
    readonly tags: readonly string[];
  }): Promise<{
    readonly category: ModelCategory;
    readonly confidence: number;
    readonly source: "local_llm" | "cloud_fallback";
    readonly estimatedCloudCostUsd: number;
  }> {
    this.calls.push(JSON.parse(JSON.stringify(metadataSummary)) as (typeof this.calls)[number]);
    const mode = this.mode;
    if (mode.kind === "unreachable") throw new Error("ECONNREFUSED local LLM endpoint");
    if (mode.kind === "hang") {
      await delay(20_000);
      throw new Error("classifier hung");
    }
    return {
      category: mode.category,
      confidence: mode.confidence,
      source: mode.source,
      estimatedCloudCostUsd: mode.estimatedCloudCostUsd,
    };
  }
}

/* ============================================================================
 * Mock: host probe (memory, disk, HTTP health, process spawn)
 * ========================================================================== */

export type HealthHandler = (url: string, timeoutMs: number) => Promise<{ online: boolean; httpStatus: number | null }>;

export interface SpawnScript {
  /** ms after spawn at which the process exits; null = keeps running. */
  readonly exitAfterMs: number | null;
  readonly exitCode: number;
  readonly stderrLines: readonly string[];
}

export class MockHostProbe implements HostProbePortContract {
  physicalMemoryBytes = HOST_PHYSICAL_BYTES;
  freeDiskBytes = 4 * 1024 * GiB;
  readonly diskCalls: string[] = [];
  readonly healthCalls: Array<{ url: string; timeoutMs: number; at: number }> = [];
  readonly spawnCalls: string[] = [];
  readonly getRecentStderrArgs: number[] = [];
  terminated = 0;
  healthHandler: HealthHandler = async () => ({ online: false, httpStatus: null });
  spawnScript: SpawnScript = { exitAfterMs: null, exitCode: 0, stderrLines: [] };
  lastSpawnAt: number | null = null;

  getPhysicalMemoryBytes(): number {
    return this.physicalMemoryBytes;
  }

  async getFreeDiskBytes(targetDir: string): Promise<number> {
    this.diskCalls.push(targetDir);
    return this.freeDiskBytes;
  }

  async probeHttpHealth(url: string, timeoutMs: number): Promise<{ readonly online: boolean; readonly httpStatus: number | null }> {
    this.healthCalls.push({ url, timeoutMs, at: Date.now() });
    return this.healthHandler(url, timeoutMs);
  }

  async spawnDetachedCommand(command: string): Promise<{
    readonly pid: number;
    getExitCode(): number | null;
    getRecentStderr(maxLines: number): string;
    terminate(): void;
  }> {
    this.spawnCalls.push(command);
    const startedAt = Date.now();
    this.lastSpawnAt = startedAt;
    const script = this.spawnScript;
    let terminated = false;
    return {
      pid: 9001,
      getExitCode: () => {
        if (terminated) return 143;
        if (script.exitAfterMs === null) return null;
        return Date.now() - startedAt >= script.exitAfterMs ? script.exitCode : null;
      },
      getRecentStderr: (maxLines: number) => {
        this.getRecentStderrArgs.push(maxLines);
        return script.stderrLines.slice(-maxLines).join("\n");
      },
      terminate: () => {
        terminated = true;
        this.terminated += 1;
      },
    };
  }
}

/* ============================================================================
 * Port bundle
 * ========================================================================== */

export interface MockPorts {
  readonly ollama: MockOllama;
  readonly llamaCpp: MockLlamaCpp;
  readonly huggingFace: MockHuggingFace;
  readonly xSyndication: MockXSyndication;
  readonly llmClassifier: MockLlmClassifier;
  readonly hostProbe: MockHostProbe;
}

export function createMockPorts(): MockPorts {
  return {
    ollama: new MockOllama(),
    llamaCpp: new MockLlamaCpp(),
    huggingFace: new MockHuggingFace(),
    xSyndication: new MockXSyndication(),
    llmClassifier: new MockLlmClassifier(),
    hostProbe: new MockHostProbe(),
  };
}
