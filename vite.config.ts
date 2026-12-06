import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import {
  isAllowedHostHeader,
  isRemoteAddressAllowed,
  parseAllowedCidrs,
  parseAllowedHosts,
} from "./src/server/security/client-allowlist.ts";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const host = env["HOST"] || process.env["HOST"] || "127.0.0.1";
  const apiPort = env["PORT"] || process.env["PORT"] || "8420";
  const isLoopbackHost = host === "127.0.0.1" || host === "::1" || host === "localhost";
  const rawCidrs =
    env["ALLOWED_CIDRS"] ||
    process.env["ALLOWED_CIDRS"] ||
    (isLoopbackHost ? "127.0.0.0/8,::1" : undefined);
  const rawHosts = env["ALLOWED_HOSTS"] || process.env["ALLOWED_HOSTS"];

  const allowedCidrs = parseAllowedCidrs(rawCidrs);
  const allowedHosts = parseAllowedHosts(rawHosts);

  const lanAllowlist = (
    req: { socket: { remoteAddress?: string }; headers: { host?: string } },
    res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (s: string) => void },
    next: () => void,
  ) => {
    const remote = req.socket.remoteAddress;
    if (!isRemoteAddressAllowed(remote, allowedCidrs)) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: { code: "FORBIDDEN_CLIENT", message: "Client address is not allowed" },
        }),
      );
      return;
    }
    if (!isAllowedHostHeader(req.headers.host, allowedCidrs, allowedHosts)) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: { code: "FORBIDDEN_HOST", message: "Host header is not allowed" },
        }),
      );
      return;
    }
    next();
  };

  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: "lan-client-allowlist",
        configureServer(server) {
          server.middlewares.use(lanAllowlist);
        },
        configurePreviewServer(server) {
          server.middlewares.use(lanAllowlist);
        },
      },
    ],
    server: {
      host,
      port: 5173,
      allowedHosts: true,
      proxy: {
        "/api": {
          target: `http://127.0.0.1:${apiPort}`,
          changeOrigin: false,
        },
      },
    },
    preview: {
      host,
      port: 5173,
      allowedHosts: true,
    },
    build: {
      outDir: "dist/client",
      emptyOutDir: true,
    },
  };
});
