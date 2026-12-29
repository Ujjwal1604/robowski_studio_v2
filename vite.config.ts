import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 3000,
    hmr: false,
  },
  test: {
    // The RDKit cascade and full-plate TLC tests can run past the 5 s default when the whole suite runs at once
    testTimeout: 30000,
  },
});
