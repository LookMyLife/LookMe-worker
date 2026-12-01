import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Mirrors worker-debug/wrangler.jsonc Text rules so `import SCRIPT from '../public/app.js'`
 * is bundled as raw text instead of being evaluated as a JS module.
 */
const debugPublicTextPlugin = {
  name: 'worker-debug-public-text',
  setup(build) {
    build.onLoad({ filter: /worker-debug\/public\/.*\.(html|css|js)$/ }, async (args) => ({
      contents: await readFile(args.path, 'utf8'),
      loader: 'text',
    }));
  },
};

await esbuild.build({
  entryPoints: [resolve(root, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: resolve(root, 'dist/server.mjs'),
  sourcemap: true,
  external: ['ali-oss', 'sharp', 'undici', 'jpeg-js', 'node:*'],
  plugins: [debugPublicTextPlugin],
  logLevel: 'info',
});
