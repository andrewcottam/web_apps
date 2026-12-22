import { defineConfig } from 'vite'

export default defineConfig({
  base: "/web_apps/restor-intelligence/crop-fingerprints/",
  server: {
    port: 5173, // the data bucket only accepts this local port
    strictPort: true,
    open: false,
  },
  // The built app goes one level up, so it is served at .../crop-fingerprints/.
  build: { outDir: "..", emptyOutDir: false },
})
