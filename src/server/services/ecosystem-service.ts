import { randomUUID } from "node:crypto";
import {
  ContractDomainError,
  type EcosystemServiceContract,
  type ExternalAppLink,
  type HostProbePortContract,
  type TelemetryEmitterContract,
} from "../../../contracts/index.js";
import type { LocalSqliteStore } from "../db/sqlite.js";

const PROBE_TIMEOUT_MS = 1500;
const DEFAULT_STARTUP_TIMEOUT_MS = 30000;

export class EcosystemService implements EcosystemServiceContract {
  constructor(
    private readonly store: LocalSqliteStore,
    private readonly hostProbe: HostProbePortContract,
    private readonly telemetry: TelemetryEmitterContract,
  ) {
    this.ensureDefaultLinksSeeded();
  }

  private ensureDefaultLinksSeeded(): void {
    const existing = this.store.listExternalLinks();
    if (existing.length > 0) return;

    const defaults: ExternalAppLink[] = [
      {
        id: "app-comfyui",
        name: "ComfyUI",
        slug: "comfyui",
        url: "http://127.0.0.1:8188",
        healthPath: "/",
        fallbackUrls: [],
        status: "offline",
        launchCommand: null,
        lastCheckedAt: null,
        lastStderrSnippet: null,
      },
      {
        id: "app-openwebui",
        name: "OpenWebUI",
        slug: "openwebui",
        url: "http://127.0.0.1:3000",
        healthPath: "/",
        fallbackUrls: ["http://127.0.0.1:8080"],
        status: "offline",
        launchCommand: null,
        lastCheckedAt: null,
        lastStderrSnippet: null,
      },
    ];

    for (const link of defaults) {
      this.store.upsertExternalLink(link);
    }
  }

  public async listLinks(): Promise<readonly ExternalAppLink[]> {
    return this.store.listExternalLinks();
  }

  public async upsertLink(params: {
    readonly id?: string;
    readonly name: string;
    readonly slug?: "comfyui" | "openwebui" | "custom";
    readonly url: string;
    readonly healthPath?: string;
    readonly fallbackUrls?: readonly string[];
    readonly launchCommand?: string | null;
  }): Promise<ExternalAppLink> {
    if (!params.name.trim()) {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        message: "ExternalAppLink name is required",
      });
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(params.url);
    } catch {
      throw new ContractDomainError({
        code: "VALIDATION_ERROR",
        message: `Invalid ExternalAppLink URL: "${params.url}"`,
      });
    }

    const id = params.id ?? `app-${randomUUID().slice(0, 8)}`;
    const prev = this.store.getExternalLink(id);

    const link: ExternalAppLink = {
      id,
      name: params.name.trim(),
      slug: params.slug ?? prev?.slug ?? "custom",
      url: parsedUrl.toString().replace(/\/$/, ""),
      healthPath: params.healthPath ?? prev?.healthPath ?? "/",
      fallbackUrls: params.fallbackUrls ?? prev?.fallbackUrls ?? [],
      status: prev?.status ?? "offline",
      launchCommand:
        params.launchCommand !== undefined
          ? params.launchCommand
          : (prev?.launchCommand ?? null),
      lastCheckedAt: prev?.lastCheckedAt ?? null,
      lastStderrSnippet: prev?.lastStderrSnippet ?? null,
    };

    this.store.upsertExternalLink(link);
    return link;
  }

  public async deleteLink(id: string): Promise<void> {
    const existing = this.store.getExternalLink(id);
    if (!existing) {
      throw new ContractDomainError({
        code: "EXTERNAL_APP_NOT_FOUND",
        message: `ExternalAppLink "${id}" not found`,
      });
    }
    this.store.deleteExternalLink(id);
  }

  private async probeSingleLink(link: ExternalAppLink): Promise<ExternalAppLink> {
    const startMs = performance.now();
    const candidateBaseUrls = [link.url, ...link.fallbackUrls];
    let online = false;
    let winningBaseUrl = link.url;
    let httpStatus: number | null = null;

    for (const base of candidateBaseUrls) {
      const targetUrl = `${base.replace(/\/$/, "")}${link.healthPath.startsWith("/") ? link.healthPath : `/${link.healthPath}`}`;
      const res = await this.hostProbe.probeHttpHealth(
        targetUrl,
        PROBE_TIMEOUT_MS,
      );
      httpStatus = res.httpStatus;
      if (res.online) {
        online = true;
        winningBaseUrl = base.replace(/\/$/, "");
        break;
      }
    }

    const nextStatus: ExternalAppLink["status"] = online
      ? "online"
      : link.status === "starting"
        ? "starting"
        : "offline";

    const updated: ExternalAppLink = {
      ...link,
      url: online ? winningBaseUrl : link.url,
      status: nextStatus,
      lastCheckedAt: new Date().toISOString(),
    };
    this.store.upsertExternalLink(updated);

    this.telemetry.emit({
      event_name: "ecosystem.probe.completed",
      capability: "ecosystem_hub",
      severity: "INFO",
      duration_ms: Math.round(performance.now() - startMs),
      attributes: {
        app_id: link.id,
        status: nextStatus,
        http_status: httpStatus,
      },
    });

    return updated;
  }

  public async probeAllLinks(): Promise<readonly ExternalAppLink[]> {
    const links = this.store.listExternalLinks();
    return Promise.all(links.map((l) => this.probeSingleLink(l)));
  }

  public async launchExternalApp(
    id: string,
    startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
  ): Promise<ExternalAppLink> {
    const link = this.store.getExternalLink(id);
    if (!link) {
      throw new ContractDomainError({
        code: "EXTERNAL_APP_NOT_FOUND",
        message: `ExternalAppLink "${id}" not found`,
      });
    }

    if (link.status === "online") {
      return link;
    }

    if (!link.launchCommand || !link.launchCommand.trim()) {
      throw new ContractDomainError({
        code: "EXTERNAL_LAUNCH_FAILED",
        requirementId: "REQ-ECO-004",
        message: `ExternalAppLink "${link.name}" has no configured launchCommand`,
      });
    }

    const startingLink: ExternalAppLink = {
      ...link,
      status: "starting",
      lastStderrSnippet: null,
      lastCheckedAt: new Date().toISOString(),
    };
    this.store.upsertExternalLink(startingLink);

    const spawned = await this.hostProbe.spawnDetachedCommand(link.launchCommand);
    const deadline = Date.now() + startupTimeoutMs;
    const pollIntervalMs = Math.min(1000, Math.max(25, Math.floor(startupTimeoutMs / 10)));

    while (Date.now() < deadline) {
      const exitCode = spawned.getExitCode();
      if (exitCode !== null && exitCode !== 0) {
        const stderr = spawned.getRecentStderr(20);
        const failed: ExternalAppLink = {
          ...startingLink,
          status: "offline",
          lastCheckedAt: new Date().toISOString(),
          lastStderrSnippet:
            stderr || `Process exited with non-zero status ${exitCode}`,
        };
        this.store.upsertExternalLink(failed);
        return failed;
      }

      const probed = await this.probeSingleLink(startingLink);
      if (probed.status === "online") {
        return probed;
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    spawned.terminate();
    const stderr = spawned.getRecentStderr(20);
    const timedOut: ExternalAppLink = {
      ...startingLink,
      status: "offline",
      lastCheckedAt: new Date().toISOString(),
      lastStderrSnippet:
        stderr || `Startup timed out after ${startupTimeoutMs}ms without HTTP 2xx/3xx health response`,
    };
    this.store.upsertExternalLink(timedOut);
    return timedOut;
  }
}
