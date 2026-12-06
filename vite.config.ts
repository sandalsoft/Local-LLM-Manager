import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import {
  isAllowedHostHeader,
  isRemoteAddressAllowed,
  parseAllowedCidrs,
  parseAllowedHosts,
} from "./src/server/security/client-allowlist.ts";

const allowedCidrs = parseAllowedCidrs(process.env["ALLOWED_CIDRS"]);
const allowedHosts = parseAllowedHosts(process.env["ALLOWED_HOSTS"]);

const lanAllowlist = (req: { socket: { remoteAddress?: string }; headers: { host?: string } }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (s: string) => void }, next: () => void) => {
  const remote = req.socket.remoteAddress;
  if (!isRemoteAddressAllowed(remote, allowedCidrs)) {
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: { code: "FORBIDDEN_CLIENT", message: "Client address is not allowed" } }));
    return;
  }
  if (!isAllowedHostHeader(req.headers.host, allowedCidrs, allowedHosts)) {
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: { code: "FORBIDDEN_HOST", message: "Host header is not allowed" } }));
    return;
  }
  next();
};

export default defineConfig({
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
    // Bind on all interfaces so 10.0.0.0/8 clients can use the Vite dev UI.
    // The middleware above still rejects non-allowlisted clients and Host headers.
    host: "0.0.0.0",
    port: 5173,
    allowedHosts: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8420",
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: "0.0.0.0",
    port: 5173,
    allowedHosts: true,
  },
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
  },
});
