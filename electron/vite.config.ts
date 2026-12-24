import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The renderer (the window's page). Loaded from file:// in the packaged app, hence the relative base.
export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [react()],
  build: { outDir: '../../dist/renderer', emptyOutDir: true },
});
