import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/workbench-api": {
        target: `http://127.0.0.1:${process.env.PBA_WORKBENCH_API_PORT ?? "34100"}`,
        rewrite: (path) => path.replace(/^\/workbench-api/, ""),
      },
    },
  },
});
