import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const web = 'http://localhost:3100';

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: { outDir: '../../dist/web', emptyOutDir: true },
  server: { port: 5180, strictPort: true, proxy: { '/api': web, '/auth': web, '/slack': web } },
});
