#!/usr/bin/env node
// Thin CLI entrypoint delegating to the bundled dist/daily-review.mjs (built by `npm run build`).
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const bundlePath = resolve(scriptDir, '../dist/daily-review.mjs');

if (!existsSync(bundlePath)) {
  console.error('[daily-review] 未找到 dist/daily-review.mjs，请先在 server-aliyun 目录执行 npm run build。');
  process.exit(1);
}

const { runDailyReviewCli } = await import(pathToFileURL(bundlePath).href);
try {
  await runDailyReviewCli(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
