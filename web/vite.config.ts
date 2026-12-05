import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

// Ports and the public host name come from the repo's .env (see .env.example).
export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, "..", ""), ...process.env };
  const webPort = Number(env.WEB_PORT || 8700);
  const apiPort = Number(env.AGENTS_API_PORT || 8710);
  const authPort = Number(env.AUTH_PORT || 8711);
  const publicHost = env.PUBLIC_HOST || "localhost";
  const local = publicHost === "localhost";
  // HTTPS when a certificate is configured (e.g. mkcert: ~/cert/<host>.pem + <host>-key.pem).
  const https =
    env.HTTPS_CERT && env.HTTPS_KEY
      ? { cert: readFileSync(env.HTTPS_CERT), key: readFileSync(env.HTTPS_KEY) }
      : undefined;

  // One origin for the browser: auth, API and terminal websockets are proxied.
  return {
    plugins: [react()],
    server: {
      // A named host (e.g. a LAN machine name) needs a non-loopback listener.
      host: env.WEB_BIND || (local ? "127.0.0.1" : "0.0.0.0"),
      port: webPort,
      strictPort: true,
      https,
      allowedHosts: local ? undefined : [publicHost],
      proxy: {
        "/api/auth": { target: `http://127.0.0.1:${authPort}`, xfwd: true },
        "/api": { target: `http://127.0.0.1:${apiPort}` },
        "/ws": { target: `ws://127.0.0.1:${apiPort}`, ws: true },
      },
    },
  };
});
