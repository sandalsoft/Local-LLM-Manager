import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type {
  ChatGenerationChunk,
  HostProbePortContract,
  HuggingFaceFileEntry,
  HuggingFacePortContract,
  HuggingFaceRepoMetadata,
  LlamaCppPortContract,
  LlmClassificationPortContract,
  ManagedLlamaProcessInfo,
  ModelCategory,
  OllamaPortContract,
  OllamaRunningEntry,
  OllamaTagEntry,
  XSyndicationPortContract,
} from "../../../contracts/index.js";
import { ModelCategorySchema } from "../../../contracts/index.js";

export class DefaultOllamaPort implements OllamaPortContract {
  constructor(private readonly baseUrl = "http://127.0.0.1:11434") {}

  public async isReachable(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(800),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  public async listInstalledModels(): Promise<readonly OllamaTagEntry[]> {
    try {
      const res = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        models?: Array<{
          name: string;
          digest: string;
          size: number;
          modified_at: string;
          details?: {
            family?: string;
            parameter_size?: string;
            quantization_level?: string;
          };
        }>;
      };
      return (data.models ?? []).map((m) => ({
        name: m.name,
        digest: m.digest,
        sizeBytes: m.size,
        modifiedAt: m.modified_at,
        family: m.details?.family,
        parameterSize: m.details?.parameter_size,
        quantizationLevel: m.details?.quantization_level,
      }));
    } catch {
      return [];
    }
  }

  public async listRunningModels(): Promise<readonly OllamaRunningEntry[]> {
    try {
      const res = await fetch(`${this.baseUrl}/api/ps`, {
        signal: AbortSignal.timeout(1200),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        models?: Array<{
          name: string;
          size_vram?: number;
          size?: number;
          expires_at?: string;
        }>;
      };
      return (data.models ?? []).map((m) => ({
        name: m.name,
        sizeVramBytes: m.size_vram ?? m.size ?? 0,
        expiresAt: m.expires_at ?? null,
      }));
    } catch {
      return [];
    }
  }

  public async setKeepAlive(
    modelName: string,
    keepAlive: "-1" | "5m" | "0",
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelName,
        prompt: "",
        keep_alive: keepAlive === "-1" ? -1 : keepAlive === "0" ? 0 : "5m",
      }),
    });
    if (!res.ok) {
      throw new Error(`Ollama keep_alive failed (${res.status})`);
    }
  }

  public async deleteModel(modelName: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/delete`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: modelName }),
    });
    if (!res.ok) {
      throw new Error(`Ollama delete failed (${res.status})`);
    }
  }

  public async pullModelStream(
    modelName: string,
    onProgress: (downloadedBytes: number, totalBytes: number) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: modelName, stream: true }),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Ollama pull failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as {
          completed?: number;
          total?: number;
          error?: string;
        };
        if (msg.error) {
          throw new Error(msg.error);
        }
        if (typeof msg.completed === "number" && typeof msg.total === "number") {
          onProgress(msg.completed, msg.total);
        }
      }
    }
  }

  public async *streamChat(params: {
    readonly modelName: string;
    readonly prompt: string;
    readonly imageAttachmentBase64?: string | null;
    readonly signal?: AbortSignal;
  }): AsyncIterable<ChatGenerationChunk> {
    const message: Record<string, unknown> = {
      role: "user",
      content: params.prompt,
    };
    if (params.imageAttachmentBase64) {
      message["images"] = [
        params.imageAttachmentBase64.replace(/^data:image\/[^;]+;base64,/, ""),
      ];
    }

    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: params.modelName,
        messages: [message],
        stream: true,
      }),
      signal: params.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Ollama chat failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as {
          message?: { content?: string };
          done?: boolean;
          error?: string;
        };
        if (parsed.error) throw new Error(parsed.error);
        yield {
          tokenDelta: parsed.message?.content ?? "",
          done: Boolean(parsed.done),
        };
      }
    }
  }
}

async function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export class DefaultLlamaCppPort implements LlamaCppPortContract {
  private readonly managed = new Map<
    number,
    { proc: ChildProcess; info: ManagedLlamaProcessInfo }
  >();

  public async listProcesses(): Promise<readonly ManagedLlamaProcessInfo[]> {
    const alive: ManagedLlamaProcessInfo[] = [];
    for (const [pid, entry] of this.managed.entries()) {
      if (entry.proc.exitCode === null && !entry.proc.killed) {
        alive.push(entry.info);
      } else {
        this.managed.delete(pid);
      }
    }
    return alive;
  }

  public async startServer(modelPath: string): Promise<ManagedLlamaProcessInfo> {
    const port = await getFreeLoopbackPort();
    const proc = spawn(
      "llama-server",
      ["-m", modelPath, "--host", "127.0.0.1", "--port", String(port)],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    if (!proc.pid) {
      throw new Error("Failed to spawn llama-server");
    }
    const info: ManagedLlamaProcessInfo = {
      pid: proc.pid,
      modelPath,
      port,
      paused: false,
    };
    this.managed.set(proc.pid, { proc, info });

    // Poll health up to 20s
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        this.managed.delete(proc.pid);
        throw new Error(`llama-server exited early with code ${proc.exitCode}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(600),
        });
        if (res.ok) return info;
      } catch {
        // Retry while loading weights
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return info;
  }

  public async sendSignal(
    pid: number,
    signal: "SIGSTOP" | "SIGCONT" | "SIGTERM",
  ): Promise<void> {
    process.kill(pid, signal);
    const entry = this.managed.get(pid);
    if (entry) {
      if (signal === "SIGSTOP") {
        entry.info = { ...entry.info, paused: true };
      } else if (signal === "SIGCONT") {
        entry.info = { ...entry.info, paused: false };
      } else if (signal === "SIGTERM") {
        this.managed.delete(pid);
      }
    }
  }

  public async *streamChat(params: {
    readonly pid: number;
    readonly modelPath: string;
    readonly prompt: string;
    readonly imageAttachmentBase64?: string | null;
    readonly signal?: AbortSignal;
  }): AsyncIterable<ChatGenerationChunk> {
    const entry = this.managed.get(params.pid);
    if (!entry) {
      throw new Error(`Managed llama-server PID ${params.pid} not found`);
    }
    const res = await fetch(
      `http://127.0.0.1:${entry.info.port}/v1/chat/completions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: params.prompt }],
          stream: true,
        }),
        signal: params.signal,
      },
    );
    if (!res.ok || !res.body) {
      throw new Error(`llama-server chat failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") {
          yield { tokenDelta: "", done: true };
          return;
        }
        const parsed = JSON.parse(payload) as {
          choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
        };
        const choice = parsed.choices?.[0];
        yield {
          tokenDelta: choice?.delta?.content ?? "",
          done: Boolean(choice?.finish_reason),
        };
      }
    }
  }
}

export class DefaultHuggingFacePort implements HuggingFacePortContract {
  private getHeaders(): Record<string, string> {
    const token = process.env["HF_TOKEN"];
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  public async getRepoMetadata(repoId: string): Promise<HuggingFaceRepoMetadata> {
    const url = `https://huggingface.co/api/models/${repoId}?blobs=true&securityStatus=true`;
    const res = await fetch(url, {
      headers: this.getHeaders(),
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      throw new Error(`HF Hub lookup failed for ${repoId} (${res.status})`);
    }
    const raw = (await res.json()) as {
      id?: string;
      pipeline_tag?: string;
      tags?: string[];
      createdAt?: string;
      lastModified?: string;
      siblings?: Array<{
        rfilename: string;
        size?: number;
        lfs?: { size?: number; sha256?: string };
        securityFileStatus?: {
          status?: string;
          avScan?: { status?: string; message?: string };
          pickleImportScan?: { status?: string; message?: string };
        };
      }>;
    };

    const files: HuggingFaceFileEntry[] = (raw.siblings ?? []).map((sib) => {
      const sec = sib.securityFileStatus;
      const statusRaw = (sec?.status ?? "").toLowerCase();
      const avStatus = (sec?.avScan?.status ?? "").toLowerCase();
      const pklStatus = (sec?.pickleImportScan?.status ?? "").toLowerCase();

      let securityStatus: "clean" | "unsafe" | "warning" | "unverified" =
        "unverified";
      const findings: string[] = [];

      if (
        statusRaw === "infected" ||
        statusRaw === "unsafe" ||
        avStatus === "infected" ||
        pklStatus === "infected" ||
        pklStatus === "unsafe"
      ) {
        securityStatus = "unsafe";
        if (sec?.avScan?.message) findings.push(sec.avScan.message);
        if (sec?.pickleImportScan?.message)
          findings.push(sec.pickleImportScan.message);
      } else if (statusRaw === "caution" || pklStatus === "caution") {
        securityStatus = "warning";
      } else if (statusRaw === "safe" || avStatus === "safe") {
        securityStatus = "clean";
      }

      return {
        path: sib.rfilename,
        sizeBytes: sib.lfs?.size ?? sib.size ?? 0,
        sha256: sib.lfs?.sha256 ?? null,
        securityStatus,
        securityFindings: findings,
      };
    });

    return {
      repoId: raw.id ?? repoId,
      pipelineTag: raw.pipeline_tag ?? null,
      tags: raw.tags ?? [],
      createdAt: raw.createdAt ?? null,
      lastModified: raw.lastModified ?? null,
      files,
    };
  }

  public async searchRepos(query: string, limit = 5): Promise<readonly string[]> {
    const url = `https://huggingface.co/api/models?search=${encodeURIComponent(query)}&limit=${limit}&sort=downloads&direction=-1`;
    const res = await fetch(url, {
      headers: this.getHeaders(),
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as Array<{ id?: string }>;
    return data.map((d) => d.id).filter((id): id is string => Boolean(id));
  }

  public async findCommunityGgufRepos(
    baseRepoId: string,
  ): Promise<readonly HuggingFaceRepoMetadata[]> {
    const modelShortName = baseRepoId.split("/").pop() ?? baseRepoId;
    const candidateRepoIds = [
      `bartowski/${modelShortName}-GGUF`,
      `unsloth/${modelShortName}-GGUF`,
      `lmstudio-community/${modelShortName}-GGUF`,
    ];

    const settled = await Promise.allSettled(
      candidateRepoIds.map((id) => this.getRepoMetadata(id)),
    );
    const found = settled
      .filter(
        (s): s is PromiseFulfilledResult<HuggingFaceRepoMetadata> =>
          s.status === "fulfilled",
      )
      .map((s) => s.value);

    if (found.length > 0) return found;

    const searched = await this.searchRepos(`${modelShortName} GGUF`, 3);
    const extra = await Promise.allSettled(
      searched.map((id) => this.getRepoMetadata(id)),
    );
    return extra
      .filter(
        (s): s is PromiseFulfilledResult<HuggingFaceRepoMetadata> =>
          s.status === "fulfilled",
      )
      .map((s) => s.value);
  }

  public async downloadFileRange(params: {
    readonly url: string;
    readonly destinationPath: string;
    readonly resumeFromBytes: number;
    readonly onProgress: (downloadedBytes: number, totalBytes: number) => void;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly bytesWritten: number; readonly sha256: string }> {
    fs.mkdirSync(path.dirname(params.destinationPath), { recursive: true });
    const headers: Record<string, string> = { ...this.getHeaders() };
    if (params.resumeFromBytes > 0) {
      headers["Range"] = `bytes=${params.resumeFromBytes}-`;
    }

    const res = await fetch(params.url, {
      headers,
      signal: params.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Download failed (${res.status}) for ${params.url}`);
    }

    const contentLen = Number.parseInt(
      res.headers.get("content-length") ?? "0",
      10,
    );
    const isPartial = res.status === 206 && params.resumeFromBytes > 0;
    const startingBytes = isPartial ? params.resumeFromBytes : 0;
    const totalBytes = contentLen > 0 ? startingBytes + contentLen : startingBytes;

    const writeFlags = isPartial ? "a" : "w";
    const fileStream = fs.createWriteStream(params.destinationPath, {
      flags: writeFlags,
    });

    const reader = res.body.getReader();
    let downloaded = startingBytes;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          await new Promise<void>((resolve, reject) => {
            fileStream.write(Buffer.from(value), (err) =>
              err ? reject(err) : resolve(),
            );
          });
          downloaded += value.byteLength;
          params.onProgress(downloaded, Math.max(totalBytes, downloaded));
        }
      }
    } finally {
      await new Promise<void>((resolve) => fileStream.end(() => resolve()));
    }

    const hash = createHash("sha256");
    await new Promise<void>((resolve, reject) => {
      const rs = fs.createReadStream(params.destinationPath);
      rs.on("data", (chunk: Buffer | string) => hash.update(chunk));
      rs.on("end", () => resolve());
      rs.on("error", reject);
    });

    return {
      bytesWritten: downloaded - startingBytes,
      sha256: hash.digest("hex"),
    };
  }
}

export class DefaultXSyndicationPort implements XSyndicationPortContract {
  public async fetchPostTextAndUrls(postUrl: string): Promise<{
    readonly text: string;
    readonly expandedUrls: readonly string[];
  }> {
    const idMatch = postUrl.match(/status\/(\d+)/i);
    const statusId = idMatch?.[1];

    if (statusId) {
      try {
        const syndicationUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${statusId}&token=x`;
        const res = await fetch(syndicationUrl, {
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            text?: string;
            entities?: { urls?: Array<{ expanded_url?: string }> };
          };
          const expandedUrls = (data.entities?.urls ?? [])
            .map((u) => u.expanded_url)
            .filter((u): u is string => Boolean(u));
          return {
            text: data.text ?? "",
            expandedUrls,
          };
        }
      } catch {
        // Fall through to public oEmbed
      }
    }

    const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(postUrl)}&omit_script=true`;
    const res = await fetch(oembedUrl, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch X post metadata (${res.status})`);
    }
    const data = (await res.json()) as { html?: string };
    const html = data.html ?? "";
    const hrefMatches = [...html.matchAll(/href="([^"]+)"/gi)].map((m) => m[1]!);
    const plainText = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return {
      text: plainText,
      expandedUrls: hrefMatches,
    };
  }
}

export class DefaultLlmClassificationPort implements LlmClassificationPortContract {
  constructor(private readonly ollamaPort: OllamaPortContract) {}

  public async classifyModelMetadata(metadataSummary: {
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
    const allowedCategories = ModelCategorySchema.options.join(", ");
    const prompt = `Classify this AI model metadata into EXACTLY ONE category from [${allowedCategories}]. Reply with JSON {"category":"...","confidence":0.85}.\nModel: ${JSON.stringify(metadataSummary)}`;

    // 1. Try active local Ollama model first ($0.00)
    const running = await this.ollamaPort.listRunningModels();
    const localModel = running[0]?.name;
    if (localModel) {
      let text = "";
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      try {
        for await (const chunk of this.ollamaPort.streamChat({
          modelName: localModel,
          prompt,
          signal: controller.signal,
        })) {
          text += chunk.tokenDelta;
        }
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]) as {
            category?: string;
            confidence?: number;
          };
          const catCheck = ModelCategorySchema.safeParse(parsed.category);
          if (catCheck.success) {
            return {
              category: catCheck.data,
              confidence: Math.min(1, Math.max(0, parsed.confidence ?? 0.85)),
              source: "local_llm",
              estimatedCloudCostUsd: 0,
            };
          }
        }
      } finally {
        clearTimeout(timer);
      }
    }

    // 2. Optional Cloud LLM metadata-only fallback (strictly metadata, zero user notes/chats)
    const geminiKey = process.env["GEMINI_API_KEY"];
    if (geminiKey) {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json" },
          }),
          signal: AbortSignal.timeout(2800),
        },
      );
      if (res.ok) {
        const payload = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const rawText = payload.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}";
        const parsed = JSON.parse(rawText) as {
          category?: string;
          confidence?: number;
        };
        const catCheck = ModelCategorySchema.safeParse(parsed.category);
        if (catCheck.success) {
          return {
            category: catCheck.data,
            confidence: Math.min(1, Math.max(0, parsed.confidence ?? 0.85)),
            source: "cloud_fallback",
            estimatedCloudCostUsd: 0.0005,
          };
        }
      }
    }

    throw new Error("No local or configured cloud LLM available for classification");
  }
}

export class DefaultHostProbePort implements HostProbePortContract {
  public getPhysicalMemoryBytes(): number {
    return os.totalmem();
  }

  public async getFreeDiskBytes(targetDir: string): Promise<number> {
    const existing = fs.existsSync(targetDir)
      ? targetDir
      : path.dirname(path.resolve(targetDir));
    const stats = await fs.promises.statfs(existing);
    return stats.bavail * stats.bsize;
  }

  public async probeHttpHealth(
    url: string,
    timeoutMs: number,
  ): Promise<{ readonly online: boolean; readonly httpStatus: number | null }> {
    try {
      const res = await fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return {
        online: res.status >= 200 && res.status < 400,
        httpStatus: res.status,
      };
    } catch {
      return {
        online: false,
        httpStatus: null,
      };
    }
  }

  public async spawnDetachedCommand(command: string): Promise<{
    readonly pid: number;
    getExitCode(): number | null;
    getRecentStderr(maxLines: number): string;
    terminate(): void;
  }> {
    const stderrLines: string[] = [];
    let exitCode: number | null = null;
    const proc = spawn("/bin/zsh", ["-lc", command], {
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    proc.unref();

    proc.stderr?.on("data", (chunk: Buffer) => {
      const lines = chunk.toString("utf8").split(/\r?\n/).filter(Boolean);
      stderrLines.push(...lines);
      if (stderrLines.length > 100) {
        stderrLines.splice(0, stderrLines.length - 100);
      }
    });
    proc.on("exit", (code) => {
      exitCode = code ?? 1;
    });

    return {
      pid: proc.pid ?? 0,
      getExitCode: () => exitCode,
      getRecentStderr: (maxLines: number) =>
        stderrLines.slice(-maxLines).join("\n"),
      terminate: () => {
        try {
          if (proc.pid) process.kill(proc.pid, "SIGTERM");
        } catch {
          // Ignore already exited
        }
      },
    };
  }
}
