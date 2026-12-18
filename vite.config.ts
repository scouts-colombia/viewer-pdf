import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    proxy: {
      '/cdn-proxy': {
        target: 'https://cdnscout.org',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/cdn-proxy/, ''),
      },
    },
  },
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: (id) => {
          if (id.includes('pdfjs-dist/web/pdf_viewer')) return 'pdfjs-search';
          if (id.includes('pdfjs-dist')) return 'pdfjs';
          return undefined;
        },
      },
    },
    target: 'es2020',
  },
});
