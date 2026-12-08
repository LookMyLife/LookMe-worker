#!/usr/bin/env node
// LookMe 统一运维与 API 操作入口（user / token / story / comic / review / ops）
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const bundlePath = resolve(scriptDir, '../dist/lookme-cli.mjs');

if (!existsSync(bundlePath)) {
  console.error('[lookme] 未找到 dist/lookme-cli.mjs，请先在 server-aliyun 目录执行 npm run build。');
  process.exit(1);
}

const { runLookmeCli } = await import(pathToFileURL(bundlePath).href);
try {
  await runLookmeCli(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
