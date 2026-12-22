import { defineConfig } from 'vite'
import { execSync } from 'child_process'

// Baked in at build time so the deployed UI can show which commit it was built
// from — see #build-version in index.html/main.js. Falls back to 'dev' if run
// outside a git checkout (e.g. a stripped deploy artifact).
function getCommitSha() {
  try {
    return execSync('git rev-parse --short HEAD').toString().trim()
  } catch {
    return 'dev'
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  base: "/web_apps/restor-intelligence/",
  server: {
    port: 5173, // the data services only accept this local port
    open: true,
  },
  // The built app goes one level up, so it is served at .../restor-intelligence/. The build script clears the old assets.
  build: { outDir: "..", emptyOutDir: false },
  define: {
    __COMMIT_SHA__: JSON.stringify(getCommitSha()),
  },
})
