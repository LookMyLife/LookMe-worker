import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { loadConfig } from './config';
import { createLookMeApp } from './app';

function toWebRequest(req: IncomingMessage): Request {
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',', 1)[0]?.trim() || 'http';
  const host = (req.headers['x-forwarded-host'] as string | undefined)?.split(',', 1)[0]?.trim()
    || req.headers.host
    || 'localhost';
  const url = `${proto}://${host}${req.url ?? '/'}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  if (hasBody) {
    init.body = Readable.toWeb(req) as unknown as BodyInit;
    init.duplex = 'half';
  }
  return new Request(url, init);
}

async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') {
      const existing = res.getHeader('set-cookie');
      const list = Array.isArray(existing) ? existing.map(String) : existing ? [String(existing)] : [];
      list.push(value);
      res.setHeader('set-cookie', list);
    } else {
      res.setHeader(key, value);
    }
  });
  if (!response.body) {
    res.end();
    return;
  }
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    res.flushHeaders();
  }
  const nodeStream = Readable.fromWeb(response.body as never);
  await new Promise<void>((resolve, reject) => {
    nodeStream.on('error', reject);
    res.on('finish', resolve);
    res.on('close', resolve);
    nodeStream.pipe(res);
  });
}

async function main() {
  const config = loadConfig();
  const app = createLookMeApp(config);

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const webReq = toWebRequest(req);
        const webRes = await app.fetch(webReq);
        await writeWebResponse(res, webRes);
      } catch (error) {
        console.error(JSON.stringify({ event: 'http_unhandled_error', error: String(error) }));
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'internal_server_error' }));
        } else {
          res.end();
        }
      }
    })();
  });

  server.requestTimeout = 180_000;
  server.headersTimeout = 30_000;

  server.listen(config.port, config.host, () => {
    console.info(
      JSON.stringify({
        event: 'server_started',
        host: config.host,
        port: config.port,
        db_path: config.dbPath,
        storage_mode: config.storageMode,
        ai_configured: Boolean(app.env.AI),
      }),
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(JSON.stringify({ event: 'server_stopping', signal }));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

void main();
