// Builds the standalone dashboard preview (dashboard-preview.html) into
// dist-dashboard-preview/. scripts/dashboard/inline-preview.mjs then folds the
// JS and CSS into the HTML so the preview is one file with no external loads.
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  define: { __APP_VERSION__: '"preview"', __GIT_COMMIT__: '"preview"' },
  build: {
    outDir: 'dist-dashboard-preview',
    emptyOutDir: true,
    assetsInlineLimit: 100000000,
    rollupOptions: {
      input: 'dashboard-preview.html',
      output: { inlineDynamicImports: true },
    },
  },
})
