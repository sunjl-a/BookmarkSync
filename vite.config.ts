import { defineConfig } from 'vite'
import { resolve } from 'node:path'
export default defineConfig({
  root: 'apps/extension',
  base: './',
  build: {
    outDir: resolve(process.env.BOOKMARKSYNC_DIST ?? 'dist', 'package/BookmarkSync'),
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        index: resolve('apps/extension/index.html'),
      },
      output: { entryFileNames: '[name].js' },
    },
  },
})
