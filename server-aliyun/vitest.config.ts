import { readFile } from 'node:fs/promises';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    {
      name: 'worker-debug-public-text',
      enforce: 'pre',
      async load(id) {
        if (/worker-debug\/public\/.*\.(html|css|js)$/.test(id)) {
          const text = await readFile(id, 'utf8');
          return `export default ${JSON.stringify(text)};`;
        }
        return null;
      },
    },
  ],
  test: {
    environment: 'node',
    testTimeout: 15_000,
  },
});
