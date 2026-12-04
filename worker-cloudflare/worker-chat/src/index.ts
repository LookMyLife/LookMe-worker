export interface Env {
  DB: D1Database;
  AI?: Ai;
  CHAT_ENABLED?: boolean | string;
  CHAT_MODEL?: string;
}

interface SessionRow {
  session_id: string;
  owner_id: string;
  title: string;
  is_active: number;
  created_at_ms: number;
  updated_at_ms: number;
  deleted_at_ms: number | null;
  last_message_preview?: string | null;
}

interface MessageRow {
  message_id: string;
  session_id: string;
  owner_id: string;
  role: 'user' | 'assistant';
  content: string;
  source: string;
  device_id: string | null;
  model: string | null;
  created_at_ms: number;
}

class HttpError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

const DEFAULT_MODEL = '@cf/qwen/qwen3-30b-a3b-fp8';
const MAX_CONTENT_CHARS = 4000;
const MAX_HISTORY_MESSAGES = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_SOURCES = new Set(['device', 'ios_app', 'android_app', 'cli']);
const SYSTEM_PROMPT =
  '你是 LookMe 生活记录助手。请用自然、简洁、友好的中文回答用户问题，适合手机阅读或随身设备语音播报。';

const json = (data: unknown, status: number) =>
  Response.json(data, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
  });

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function authenticate(request: Request, env: Env): Promise<string> {
  const header = request.headers.get('Authorization');
  const match = /^Bearer (lm_[0-9a-f]{64})$/.exec(header ?? '');
  if (!match) throw new HttpError(401, 'unauthorized');
  const tokenHash = await digest(new TextEncoder().encode(match[1]));
  const user = await env.DB.prepare(
    `SELECT u.user_id FROM user_tokens t
     JOIN users u ON u.user_id = t.user_id
     WHERE t.token_hash = ? AND t.revoked_at_ms IS NULL
       AND t.expires_at_ms > ? AND u.status = 'active'`,
  )
    .bind(tokenHash, Date.now())
    .first<{ user_id: string }>();
  if (!user) throw new HttpError(401, 'unauthorized');
  return user.user_id;
}

function formatSession(row: SessionRow) {
  return {
    session_id: row.session_id,
    title: row.title,
    is_active: row.is_active === 1,
    created_at: new Date(row.created_at_ms).toISOString(),
    updated_at: new Date(row.updated_at_ms).toISOString(),
    last_message_preview: row.last_message_preview ?? null,
  };
}

function formatMessage(row: MessageRow) {
  return {
    message_id: row.message_id,
    session_id: row.session_id,
    role: row.role,
    content: row.content,
    source: row.source,
    device_id: row.device_id,
    model: row.model,
    created_at: new Date(row.created_at_ms).toISOString(),
  };
}

function makeTitleFromContent(content: string): string {
  const cleaned = content.replace(/\s+/g, ' ').trim();
  return cleaned.length > 24 ? `${cleaned.slice(0, 24)}…` : cleaned || '新对话';
}

function extractAiText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (!raw || typeof raw !== 'object') return '';
  let record = raw as Record<string, unknown>;
  // Unwrap Cloudflare REST API envelope: { success: true, result: { ... } }
  if ('result' in record && record.result && typeof record.result === 'object') {
    record = record.result as Record<string, unknown>;
  }
  if (typeof record.response === 'string') return record.response.trim();
  const choices = record.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0] as Record<string, unknown>;
    const msg = first?.message as Record<string, unknown> | undefined;
    if (typeof msg?.content === 'string') return msg.content.trim();
    const delta = first?.delta as Record<string, unknown> | undefined;
    if (typeof delta?.content === 'string') return delta.content;
  }
  return '';
}

function extractStreamDelta(dataStr: string): string {
  try {
    const parsed = JSON.parse(dataStr) as Record<string, unknown>;
    if (typeof parsed.response === 'string') return parsed.response;
    const choices = parsed.choices;
    if (Array.isArray(choices) && choices.length > 0) {
      const first = choices[0] as Record<string, unknown>;
      const delta = first?.delta as Record<string, unknown> | undefined;
      if (typeof delta?.content === 'string') return delta.content;
    }
  } catch {
    // ignore malformed keepalive lines
  }
  return '';
}

async function listSessions(owner: string, env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT s.session_id, s.owner_id, s.title, s.is_active, s.created_at_ms, s.updated_at_ms, s.deleted_at_ms,
            (SELECT m.content FROM chat_messages m
             WHERE m.session_id = s.session_id
             ORDER BY m.created_at_ms DESC LIMIT 1) AS last_message_preview
     FROM chat_sessions s
     WHERE s.owner_id = ? AND s.deleted_at_ms IS NULL
     ORDER BY s.updated_at_ms DESC
     LIMIT 100`,
  )
    .bind(owner)
    .all<SessionRow>();
  return json({ sessions: (rows.results ?? []).map(formatSession) }, 200);
}

async function createSession(request: Request, owner: string, env: Env): Promise<Response> {
  let title = '新对话';
  const text = await request.text();
  if (text.trim()) {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'invalid_json');
    }
    if (typeof body.title === 'string' && body.title.trim()) {
      title = body.title.trim().slice(0, 64);
    }
  }
  const sessionId = crypto.randomUUID();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`UPDATE chat_sessions SET is_active = 0 WHERE owner_id = ? AND is_active = 1`).bind(owner),
    env.DB.prepare(
      `INSERT INTO chat_sessions (session_id, owner_id, title, is_active, created_at_ms, updated_at_ms, deleted_at_ms)
       VALUES (?, ?, ?, 1, ?, ?, NULL)`,
    ).bind(sessionId, owner, title, now, now),
  ]);
  return json(
    formatSession({
      session_id: sessionId,
      owner_id: owner,
      title,
      is_active: 1,
      created_at_ms: now,
      updated_at_ms: now,
      deleted_at_ms: null,
      last_message_preview: null,
    }),
    201,
  );
}

async function deleteSession(sessionId: string, owner: string, env: Env): Promise<Response> {
  const now = Date.now();
  const result = await env.DB.prepare(
    `UPDATE chat_sessions
     SET deleted_at_ms = ?, is_active = 0
     WHERE session_id = ? AND owner_id = ? AND deleted_at_ms IS NULL`,
  )
    .bind(now, sessionId, owner)
    .run();
  if (!result.meta.changes) {
    throw new HttpError(404, 'session_not_found');
  }
  return new Response(null, { status: 204 });
}

async function getSessionMessages(sessionId: string, owner: string, env: Env): Promise<Response> {
  const session = await env.DB.prepare(
    `SELECT session_id, owner_id, title, is_active, created_at_ms, updated_at_ms, deleted_at_ms
     FROM chat_sessions
     WHERE session_id = ? AND owner_id = ? AND deleted_at_ms IS NULL`,
  )
    .bind(sessionId, owner)
    .first<SessionRow>();
  if (!session) throw new HttpError(404, 'session_not_found');

  const rows = await env.DB.prepare(
    `SELECT message_id, session_id, owner_id, role, content, source, device_id, model, created_at_ms
     FROM chat_messages
     WHERE session_id = ? AND owner_id = ?
     ORDER BY created_at_ms ASC`,
  )
    .bind(sessionId, owner)
    .all<MessageRow>();

  return json(
    {
      session: formatSession(session),
      messages: (rows.results ?? []).map(formatMessage),
    },
    200,
  );
}

async function persistTurn(
  env: Env,
  session: SessionRow,
  owner: string,
  content: string,
  replyText: string,
  source: string,
  rawDeviceId: string | null,
  model: string,
  now: number,
) {
  const userMsgId = crypto.randomUUID();
  const assistantMsgId = crypto.randomUUID();
  const userCreatedMs = now;
  const assistantCreatedMs = Math.max(Date.now(), now + 1);
  const nextTitle = session.title === '新对话' ? makeTitleFromContent(content) : session.title;

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO chat_messages (message_id, session_id, owner_id, role, content, source, device_id, model, created_at_ms)
       VALUES (?, ?, ?, 'user', ?, ?, ?, NULL, ?)`,
    ).bind(userMsgId, session.session_id, owner, content, source, rawDeviceId, userCreatedMs),
    env.DB.prepare(
      `INSERT INTO chat_messages (message_id, session_id, owner_id, role, content, source, device_id, model, created_at_ms)
       VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, ?)`,
    ).bind(assistantMsgId, session.session_id, owner, replyText, source, rawDeviceId, model, assistantCreatedMs),
    env.DB.prepare(
      `UPDATE chat_sessions SET title = ?, updated_at_ms = ? WHERE session_id = ?`,
    ).bind(nextTitle, assistantCreatedMs, session.session_id),
  ]);

  return {
    session_id: session.session_id,
    session_title: nextTitle,
    user_message: formatMessage({
      message_id: userMsgId,
      session_id: session.session_id,
      owner_id: owner,
      role: 'user',
      content,
      source,
      device_id: rawDeviceId,
      model: null,
      created_at_ms: userCreatedMs,
    }),
    assistant_message: formatMessage({
      message_id: assistantMsgId,
      session_id: session.session_id,
      owner_id: owner,
      role: 'assistant',
      content: replyText,
      source,
      device_id: rawDeviceId,
      model,
      created_at_ms: assistantCreatedMs,
    }),
  };
}

async function postMessage(request: Request, owner: string, env: Env): Promise<Response> {
  const enabled = env.CHAT_ENABLED === true || env.CHAT_ENABLED === 'true';
  if (!enabled || !env.AI) {
    throw new HttpError(503, 'chat_disabled');
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'invalid_json');
  }

  const content = typeof body.content === 'string' ? body.content.trim() : '';
  if (!content || content.length > MAX_CONTENT_CHARS) {
    throw new HttpError(400, 'invalid_content');
  }

  const source = typeof body.source === 'string' ? body.source.trim() : 'ios_app';
  if (!VALID_SOURCES.has(source)) {
    throw new HttpError(400, 'invalid_source');
  }

  const rawDeviceId = typeof body.device_id === 'string' && body.device_id.trim() ? body.device_id.trim().toLowerCase() : null;
  if (rawDeviceId !== null && !UUID.test(rawDeviceId)) {
    throw new HttpError(400, 'invalid_device_id');
  }

  const rawSessionId = typeof body.session_id === 'string' && body.session_id.trim() ? body.session_id.trim().toLowerCase() : null;
  if (rawSessionId !== null && !UUID.test(rawSessionId)) {
    throw new HttpError(400, 'invalid_session_id');
  }

  const wantStream =
    body.stream === true ||
    new URL(request.url).searchParams.get('stream') === '1' ||
    (request.headers.get('Accept') ?? '').includes('text/event-stream');

  const now = Date.now();
  let session: SessionRow | null = null;

  if (rawSessionId) {
    session = await env.DB.prepare(
      `SELECT session_id, owner_id, title, is_active, created_at_ms, updated_at_ms, deleted_at_ms
       FROM chat_sessions
       WHERE session_id = ? AND owner_id = ? AND deleted_at_ms IS NULL`,
    )
      .bind(rawSessionId, owner)
      .first<SessionRow>();
    if (!session) throw new HttpError(404, 'session_not_found');
    if (session.is_active !== 1) {
      await env.DB.batch([
        env.DB.prepare(`UPDATE chat_sessions SET is_active = 0 WHERE owner_id = ? AND is_active = 1`).bind(owner),
        env.DB.prepare(`UPDATE chat_sessions SET is_active = 1 WHERE session_id = ?`).bind(session.session_id),
      ]);
      session.is_active = 1;
    }
  } else {
    session = await env.DB.prepare(
      `SELECT session_id, owner_id, title, is_active, created_at_ms, updated_at_ms, deleted_at_ms
       FROM chat_sessions
       WHERE owner_id = ? AND deleted_at_ms IS NULL
       ORDER BY is_active DESC, updated_at_ms DESC
       LIMIT 1`,
    )
      .bind(owner)
      .first<SessionRow>();

    if (!session) {
      const newSessionId = crypto.randomUUID();
      const title = makeTitleFromContent(content);
      await env.DB.prepare(
        `INSERT INTO chat_sessions (session_id, owner_id, title, is_active, created_at_ms, updated_at_ms, deleted_at_ms)
         VALUES (?, ?, ?, 1, ?, ?, NULL)`,
      )
        .bind(newSessionId, owner, title, now, now)
        .run();
      session = {
        session_id: newSessionId,
        owner_id: owner,
        title,
        is_active: 1,
        created_at_ms: now,
        updated_at_ms: now,
        deleted_at_ms: null,
      };
    }
  }

  const historyRows = await env.DB.prepare(
    `SELECT role, content FROM (
       SELECT role, content, created_at_ms
       FROM chat_messages
       WHERE session_id = ? AND owner_id = ?
       ORDER BY created_at_ms DESC
       LIMIT ?
     ) ORDER BY created_at_ms ASC`,
  )
    .bind(session.session_id, owner, MAX_HISTORY_MESSAGES)
    .all<{ role: 'user' | 'assistant'; content: string }>();

  const model = env.CHAT_MODEL?.trim() || DEFAULT_MODEL;
  const aiMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...(historyRows.results ?? []).map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content },
  ];

  const aiPayload: Record<string, unknown> = {
    messages: aiMessages,
    max_tokens: 1024,
  };

  if (wantStream) {
    let upstream: unknown;
    try {
      upstream = await (env.AI.run as (m: string, i: unknown, o?: unknown) => Promise<unknown>)(
        model,
        { ...aiPayload, stream: true },
        { returnRawResponse: true },
      );
    } catch (err) {
      console.error(JSON.stringify({ event: 'chat_ai_stream_error', model, error: String(err) }));
      throw new HttpError(502, 'ai_provider_error');
    }

    const activeSession = session;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const sseBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        const safeClose = () => {
          if (!closed) {
            closed = true;
            controller.close();
          }
        };
        const sendEvent = (obj: unknown) => {
          if (!closed) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
          }
        };
        let fullText = '';
        try {
          if (upstream instanceof Response && upstream.body) {
            if (!upstream.ok) {
              const errBody = (await upstream.text().catch(() => '')).slice(0, 300);
              console.error(JSON.stringify({
                event: 'chat_ai_upstream_error',
                model,
                status: upstream.status,
                body: errBody,
              }));
              sendEvent({ type: 'error', error: `ai_http_${upstream.status}` });
              return;
            }
            const ct = upstream.headers.get('content-type') ?? '';
            if (ct.includes('application/json')) {
              const parsed = await upstream.json();
              fullText = extractAiText(parsed);
              if (fullText) sendEvent({ type: 'delta', delta: fullText });
            } else {
              const reader = upstream.body.getReader();
              let buf = '';
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                const lines = buf.split(/\r?\n/);
                buf = lines.pop() ?? '';
                for (const line of lines) {
                  if (!line.startsWith('data:')) continue;
                  const dataStr = line.slice(5).trim();
                  if (!dataStr || dataStr === '[DONE]') continue;
                  const delta = extractStreamDelta(dataStr);
                  if (delta) {
                    fullText += delta;
                    sendEvent({ type: 'delta', delta });
                  }
                }
              }
            }
          } else {
            fullText = extractAiText(upstream);
            if (fullText) sendEvent({ type: 'delta', delta: fullText });
          }

          const finalText = fullText.trim();
          if (!finalText) {
            sendEvent({ type: 'error', error: 'empty_ai_response' });
          } else {
            const saved = await persistTurn(env, activeSession, owner, content, finalText, source, rawDeviceId, model, now);
            sendEvent({ type: 'done', ...saved });
          }
        } catch (err) {
          console.error(JSON.stringify({ event: 'chat_stream_runtime_error', model, error: String(err) }));
          sendEvent({ type: 'error', error: 'ai_stream_failed' });
        } finally {
          safeClose();
        }
      },
    });

    return new Response(sseBody, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-store, no-transform',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  let replyText = '';
  try {
    const result = await (env.AI.run as (m: string, i: unknown, o?: unknown) => Promise<unknown>)(
      model,
      { ...aiPayload, stream: false },
    );
    replyText = extractAiText(result);
  } catch (err) {
    console.error(JSON.stringify({ event: 'chat_ai_error', model, error: String(err) }));
    throw new HttpError(502, 'ai_provider_error');
  }
  if (!replyText) {
    throw new HttpError(502, 'empty_ai_response');
  }

  const saved = await persistTurn(env, session, owner, content, replyText, source, rawDeviceId, model, now);
  return json(saved, 201);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === '/chat/sessions') {
        const owner = await authenticate(request, env);
        if (request.method === 'GET') return await listSessions(owner, env);
        if (request.method === 'POST') return await createSession(request, owner, env);
        return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
      }

      const sessionMatch = /^\/chat\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(path);
      if (sessionMatch) {
        const owner = await authenticate(request, env);
        if (request.method === 'DELETE') return await deleteSession(sessionMatch[1].toLowerCase(), owner, env);
        return new Response(null, { status: 405, headers: { Allow: 'DELETE' } });
      }

      const messagesMatch = /^\/chat\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/messages$/i.exec(path);
      if (messagesMatch) {
        const owner = await authenticate(request, env);
        if (request.method === 'GET') return await getSessionMessages(messagesMatch[1].toLowerCase(), owner, env);
        return new Response(null, { status: 405, headers: { Allow: 'GET' } });
      }

      if (path === '/chat/messages') {
        const owner = await authenticate(request, env);
        if (request.method === 'POST') return await postMessage(request, owner, env);
        return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      }

      return json({ error: 'not_found' }, 404);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.code }, error.status);
      return json({ error: 'storage_unavailable' }, 503);
    }
  },
} satisfies ExportedHandler<Env>;
