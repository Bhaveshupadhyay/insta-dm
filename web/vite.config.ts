import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Built into dist/web/app, which src/app-shell.ts serves under /app.
export default defineConfig({
  root: import.meta.dirname,
  base: "/app/",
  plugins: [react()],
  build: { outDir: "../dist/web/app", emptyOutDir: true },
});
