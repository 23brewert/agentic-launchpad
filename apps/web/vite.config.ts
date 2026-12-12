import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": "http://localhost:8080",
      "/auth": "http://localhost:8080",
      "/scim": "http://localhost:8080",
      "/oauth": "http://localhost:8080",
      "/.well-known/oauth-authorization-server": "http://localhost:8080",
      "/.well-known/oauth-protected-resource": "http://localhost:8081",
      "/mcp": "http://localhost:8081",
    },
  },
});
