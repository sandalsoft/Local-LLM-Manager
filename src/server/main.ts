import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { serve } from "@hono/node-server";
import { createLocalModelSystem } from "../system.js";
import { createHttpApp } from "./app.js";
import { parseAllowedCidrs } from "./security/client-allowlist.js";

if (fs.existsSync(".env")) {
  process.loadEnvFile(".env");
}

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return path.join(homeDir, rawPath.slice(2));
  return path.resolve(rawPath);
}

async function main(): Promise<void> {
  const port = Number.parseInt(process.env["PORT"] ?? "8420", 10);
  const hostname = process.env["HOST"] ?? "127.0.0.1";
  const isLoopbackHost =
    hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost";
  const allowedCidrs = parseAllowedCidrs(
    process.env["ALLOWED_CIDRS"] ?? (isLoopbackHost ? "127.0.0.0/8,::1" : undefined),
  );
  const homeDir = os.homedir();

  const extraScanDirs = (process.env["SCAN_DIRS"] ?? "")
    .split(",")
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0)
    .map((dir) => expandHomePath(dir, homeDir));

  const defaultScanDirs = Array.from(
    new Set([
      path.resolve("data/models"),
      expandHomePath("~/models", homeDir),
      ...extraScanDirs,
    ]),
  );

  const system = await createLocalModelSystem({
    sqlitePath: path.resolve("data/llm-manager.sqlite"),
    scanDirectories: defaultScanDirs,
    downloadDirectory: path.resolve("data/models"),
    telemetryLogPath: path.resolve("logs/otel-traces.jsonl"),
    watchDirectories: true,
  });

  // Initial non-blocking discovery and ecosystem probe
  void system.inventory.refreshInventory().catch((err) => {
    console.error("Initial inventory refresh warning:", err);
  });
  void system.ecosystem.probeAllLinks().catch(() => undefined);

  // REQ-ECO-002: Poll configured ExternalAppLink health every 10000ms
  const probeTimer = setInterval(() => {
    void system.ecosystem.probeAllLinks().catch(() => undefined);
  }, 10000);
  probeTimer.unref();

  const app = createHttpApp(system, undefined, { allowedCidrs });

  // CONST-PRIV-001: Default to loopback (127.0.0.1); operators on a trusted home LAN
  // can set HOST=0.0.0.0 and ALLOWED_CIDRS in .env. Request middleware enforces the
  // allowlist using the real socket address.
  serve(
    {
      fetch: app.fetch,
      hostname,
      port,
    },
    (info) => {
      console.log(
        `Local LLM Control Plane listening on http://${info.address}:${info.port} (clients allowed: ${allowedCidrs.join(", ")})`,
      );
    },
  );
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
