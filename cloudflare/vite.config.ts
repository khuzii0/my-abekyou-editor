import path from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // "@" is the main project, so both apps share one script parser and planner.
  resolve: { alias: { '@': path.resolve(import.meta.dirname, '..') } },
  build: { target: 'es2022' },
  test: { include: ['tests/**/*.test.ts'], testTimeout: 30_000, hookTimeout: 60_000, fileParallelism: false },
});
