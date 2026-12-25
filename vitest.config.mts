import { fileURLToPath } from 'url';
import { defineConfig } from 'vitest/config';

const pathOf = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@main': pathOf('./src/main'),
      '@shared': pathOf('./src/shared'),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
