import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// One origin for the browser: auth, API and terminal websockets are proxied.
export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api/auth": { target: "http://127.0.0.1:3001", xfwd: true },
      "/api": { target: "http://127.0.0.1:8710" },
      "/ws": { target: "ws://127.0.0.1:8710", ws: true },
    },
  },
});
