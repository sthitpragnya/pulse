import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const web = 'http://localhost:3100';

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: { outDir: '../../dist/web', emptyOutDir: true },
  // With the slash: '/api' alone would also take the module /api.ts.
  server: { port: 5180, strictPort: true, proxy: { '^/(api|auth|slack)/': web } },
});
