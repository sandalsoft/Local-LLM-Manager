import * as os from "node:os";
import * as path from "node:path";
import { serve } from "@hono/node-server";
import { createLocalModelSystem } from "../system.js";
import { createHttpApp } from "./app.js";
import { parseAllowedCidrs } from "./security/client-allowlist.js";

async function main(): Promise<void> {
  const port = Number.parseInt(process.env["PORT"] ?? "8420", 10);
  const hostname = process.env["HOST"] ?? "0.0.0.0";
  const allowedCidrs = parseAllowedCidrs(process.env["ALLOWED_CIDRS"]);
  const homeDir = os.homedir();

  const defaultScanDirs = [
    path.resolve("data/models"),
    path.join(homeDir, "Development/code/LocalModels"),
  ];

  const system = await createLocalModelSystem({
    sqlitePath: path.resolve("data/llm-manager.sqlite"),
    scanDirectories: defaultScanDirs,
    downloadDirectory: path.resolve("data/models"),
    telemetryLogPath: path.resolve("logs/otel-traces.jsonl"),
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

  const app = createHttpApp(system);

  // CONST-PRIV-001: Bind on HOST (default 0.0.0.0) so LAN 10.0.0.0/8 clients can
  // reach the control plane; request middleware still rejects any client outside
  // the allowlist (default 127.0.0.0/8, ::1, 10.0.0.0/8) using the socket address.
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
