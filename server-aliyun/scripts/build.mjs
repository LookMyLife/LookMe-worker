import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import esbuild from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(root, '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

function parseLooseCommit(gitDir, fullSha) {
  const objPath = resolve(gitDir, 'objects', fullSha.slice(0, 2), fullSha.slice(2));
  if (!existsSync(objPath)) return null;
  const raw = inflateSync(readFileSync(objPath)).toString('utf8');
  const nulIdx = raw.indexOf('\0');
  const body = nulIdx >= 0 ? raw.slice(nulIdx + 1) : raw;
  const splitIdx = body.indexOf('\n\n');
  const headerText = splitIdx >= 0 ? body.slice(0, splitIdx) : body;
  const message = splitIdx >= 0 ? body.slice(splitIdx + 2).split('\n', 1)[0].trim() : '';
  let author = 'unknown';
  let committedAt = '';
  for (const line of headerText.split('\n')) {
    if (line.startsWith('author ')) {
      const m = /^author\s+(.+?)\s+<[^>]*>\s+(\d+)\s+([+-]\d{4})$/.exec(line);
      if (m) {
        author = m[1].trim();
        committedAt = new Date(Number(m[2]) * 1000).toISOString();
      }
    }
  }
  return { message, author, committedAt };
}

function parseReflogFallback(gitDir) {
  const logPath = resolve(gitDir, 'logs', 'HEAD');
  if (!existsSync(logPath)) return null;
  const lines = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return null;
  const [metaPart, msgPart = ''] = last.split('\t');
  const m = /^[0-9a-f]+\s+([0-9a-f]+)\s+(.+?)\s+<[^>]*>\s+(\d+)\s+[+-]\d{4}$/.exec(metaPart ?? '');
  return {
    author: m?.[2]?.trim() || 'unknown',
    committedAt: m?.[3] ? new Date(Number(m[3]) * 1000).toISOString() : '',
    message: msgPart.replace(/^commit(?:\s*\([^)]*\))?:\s*/, '').trim(),
  };
}

/** Resolve HEAD commit metadata (works both with git CLI and in git-less node:24-slim). */
function resolveGitInfo() {
  const fallback = {
    sha: process.env.BUILD_GIT_SHA?.trim() || 'unknown',
    branch: 'unknown',
    message: '',
    author: 'unknown',
    committedAt: '',
  };

  try {
    const out = execFileSync('git', ['log', '-1', '--format=%h%x00%s%x00%an%x00%cI'], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString('utf8')
      .trim();
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString('utf8')
      .trim();
    const [sha, message, author, committedAt] = out.split('\0');
    if (sha) {
      return {
        sha: process.env.BUILD_GIT_SHA?.trim() || sha,
        branch: branch || 'unknown',
        message: message ?? '',
        author: author || 'unknown',
        committedAt: committedAt ?? '',
      };
    }
  } catch {
    // Fallback to pure Node .git parsing when git binary is unavailable (e.g. Docker node:24-slim).
  }

  try {
    const gitDir = resolve(repoRoot, '.git');
    const head = readFileSync(resolve(gitDir, 'HEAD'), 'utf8').trim();
    let fullSha = '';
    let branch = 'HEAD';
    if (head.startsWith('ref:')) {
      const refName = head.slice(4).trim();
      branch = refName.replace(/^refs\/heads\//, '');
      const refPath = resolve(gitDir, refName);
      if (existsSync(refPath)) {
        fullSha = readFileSync(refPath, 'utf8').trim();
      } else {
        const packedPath = resolve(gitDir, 'packed-refs');
        if (existsSync(packedPath)) {
          for (const line of readFileSync(packedPath, 'utf8').split('\n')) {
            if (!line || line.startsWith('#') || line.startsWith('^')) continue;
            const [sha, name] = line.trim().split(/\s+/);
            if (name === refName && sha) {
              fullSha = sha;
              break;
            }
          }
        }
      }
    } else {
      fullSha = head;
    }
    const sha = process.env.BUILD_GIT_SHA?.trim() || fullSha.slice(0, 7) || 'unknown';
    const meta = (fullSha ? parseLooseCommit(gitDir, fullSha) : null) ?? parseReflogFallback(gitDir);
    return {
      sha,
      branch,
      message: meta?.message ?? '',
      author: meta?.author ?? 'unknown',
      committedAt: meta?.committedAt ?? '',
    };
  } catch {
    return fallback;
  }
}

const gitInfo = resolveGitInfo();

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

const sharedBuildOptions = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version ?? '0.0.0'),
    __GIT_SHA__: JSON.stringify(gitInfo.sha),
    __GIT_BRANCH__: JSON.stringify(gitInfo.branch),
    __GIT_MESSAGE__: JSON.stringify(gitInfo.message),
    __GIT_AUTHOR__: JSON.stringify(gitInfo.author),
    __GIT_COMMITTED_AT__: JSON.stringify(gitInfo.committedAt),
  },
  external: ['ali-oss', 'sharp', 'undici', 'jpeg-js', 'node:*'],
  plugins: [debugPublicTextPlugin],
  logLevel: 'info',
};

await esbuild.build({
  ...sharedBuildOptions,
  entryPoints: [resolve(root, 'src/index.ts')],
  outfile: resolve(root, 'dist/server.mjs'),
});

await esbuild.build({
  ...sharedBuildOptions,
  entryPoints: [resolve(root, 'src/daily-review-cli.ts')],
  outfile: resolve(root, 'dist/daily-review.mjs'),
});

await esbuild.build({
  ...sharedBuildOptions,
  entryPoints: [resolve(root, 'src/lookme-cli.ts')],
  outfile: resolve(root, 'dist/lookme-cli.mjs'),
});
