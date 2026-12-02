import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(root, '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

/** Resolve short HEAD SHA from .git without requiring the git binary (works in node:24-slim). */
function resolveGitSha() {
  if (process.env.BUILD_GIT_SHA) return process.env.BUILD_GIT_SHA.trim();
  try {
    const gitDir = resolve(repoRoot, '.git');
    const head = readFileSync(resolve(gitDir, 'HEAD'), 'utf8').trim();
    if (head.startsWith('ref:')) {
      const refName = head.slice(4).trim();
      const refPath = resolve(gitDir, refName);
      if (existsSync(refPath)) {
        return readFileSync(refPath, 'utf8').trim().slice(0, 7);
      }
      const packedPath = resolve(gitDir, 'packed-refs');
      if (existsSync(packedPath)) {
        for (const line of readFileSync(packedPath, 'utf8').split('\n')) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue;
          const [sha, name] = line.trim().split(/\s+/);
          if (name === refName && sha) return sha.slice(0, 7);
        }
      }
      return 'unknown';
    }
    return head.slice(0, 7) || 'unknown';
  } catch {
    return 'unknown';
  }
}

const gitSha = resolveGitSha();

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
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version ?? '0.0.0'),
    __GIT_SHA__: JSON.stringify(gitSha),
  },
  external: ['ali-oss', 'sharp', 'undici', 'jpeg-js', 'node:*'],
  plugins: [debugPublicTextPlugin],
  logLevel: 'info',
});
