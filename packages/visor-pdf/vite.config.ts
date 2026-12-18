import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  build: {
    lib: {
      entry: resolve(__dirname, 'src/index.ts'),
      formats: ['es'],
      fileName: () => 'index.js',
    },
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      external: ['pdfjs-dist', 'pdfjs-dist/web/pdf_viewer.mjs'],
    },
  },
  plugins: [
    {
      name: 'copy-visor-styles',
      closeBundle() {
        const outDir = resolve(__dirname, 'dist');
        if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
        copyFileSync(resolve(__dirname, 'src/styles.css'), resolve(outDir, 'styles.css'));
      },
    },
  ],
});
