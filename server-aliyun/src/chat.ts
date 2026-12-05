import { createHash, randomUUID } from 'node:crypto';

export interface DashScopeChatConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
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

class ChatHttpError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

export const DEFAULT_DASHSCOPE_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
export const DEFAULT_DASHSCOPE_CHAT_MODEL = 'qwen3.8-omni-flash';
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

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function authenticate(request: Request, db: D1Database): Promise<string> {
  const header = request.headers.get('Authorization');
  const match = /^Bearer (lm_[0-9a-f]{64})$/.exec(header ?? '');
  if (!match) throw new ChatHttpError(401, 'unauthorized');
  const tokenHash = sha256Hex(match[1]);
  const user = await db
    .prepare(
      `SELECT u.user_id FROM user_tokens t
       JOIN users u ON u.user_id = t.user_id
       WHERE t.token_hash = ? AND t.revoked_at_ms IS NULL
         AND t.expires_at_ms > ? AND u.status = 'active'`,
    )
    .bind(tokenHash, Date.now())
    .first<{ user_id: string }>();
  if (!user) throw new ChatHttpError(401, 'unauthorized');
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

function extractDeltaFromOpenAiSse(dataStr: string): string {
  try {
    const parsed = JSON.parse(dataStr) as Record<string, unknown>;
    const choices = parsed.choices;
    if (Array.isArray(choices) && choices.length > 0) {
      const first = choices[0] as Record<string, unknown>;
      const delta = first?.delta as Record<string, unknown> | undefined;
      if (typeof delta?.content === 'string') return delta.content;
      const message = first?.message as Record<string, unknown> | undefined;
      if (typeof message?.content === 'string') return message.content;
    }
  } catch {
    // ignore keepalive / non-JSON chunks
  }
  return '';
}

/**
 * 对话保留策略：每用户仅保留最近 30 天的消息，节省数据库容量。
 * 在每次写入新消息时顺带清理（SQLite 单条 DELETE 毫秒级）；
 * 同时清掉已无任何消息且 30 天未更新的空会话。
 */
const CHAT_RETENTION_DAYS = 30;
const chatCleanupLastRunAt = new Map<string, number>();

async function cleanupExpiredChat(db: D1Database, owner: string): Promise<void> {
  const last = chatCleanupLastRunAt.get(owner) ?? 0;
  const now = Date.now();
  if (now - last < 60_000) return; // 每用户每分钟最多清一次
  chatCleanupLastRunAt.set(owner, now);
  const cutoff = now - CHAT_RETENTION_DAYS * 24 * 3600 * 1000;
  await db.batch([
    db.prepare(`DELETE FROM chat_messages WHERE owner_id = ? AND created_at_ms < ?`).bind(owner, cutoff),
    db
      .prepare(
        `DELETE FROM chat_sessions WHERE owner_id = ? AND updated_at_ms < ?
         AND NOT EXISTS (SELECT 1 FROM chat_messages m WHERE m.session_id = chat_sessions.session_id)`,
      )
      .bind(owner, cutoff),
  ]);
}

async function persistTurn(
  db: D1Database,
  session: SessionRow,
  owner: string,
  content: string,
  replyText: string,
  source: string,
  rawDeviceId: string | null,
  model: string,
  now: number,
) {
  const userMsgId = randomUUID();
  const assistantMsgId = randomUUID();
  const userCreatedMs = now;
  const assistantCreatedMs = Math.max(Date.now(), now + 1);
  const nextTitle = session.title === '新对话' ? makeTitleFromContent(content) : session.title;

  await db.batch([
    db
      .prepare(
        `INSERT INTO chat_messages (message_id, session_id, owner_id, role, content, source, device_id, model, created_at_ms)
         VALUES (?, ?, ?, 'user', ?, ?, ?, NULL, ?)`,
      )
      .bind(userMsgId, session.session_id, owner, content, source, rawDeviceId, userCreatedMs),
    db
      .prepare(
        `INSERT INTO chat_messages (message_id, session_id, owner_id, role, content, source, device_id, model, created_at_ms)
         VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, ?)`,
      )
      .bind(assistantMsgId, session.session_id, owner, replyText, source, rawDeviceId, model, assistantCreatedMs),
    db
      .prepare(`UPDATE chat_sessions SET title = ?, updated_at_ms = ? WHERE session_id = ?`)
      .bind(nextTitle, assistantCreatedMs, session.session_id),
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

export async function handleChatRequest(
  request: Request,
  db: D1Database,
  chatConfig: DashScopeChatConfig,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!path.startsWith('/chat/')) return null;

  try {
    if (path === '/chat/sessions') {
      const owner = await authenticate(request, db);
      if (request.method === 'GET') {
        const rows = await db
          .prepare(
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
      if (request.method === 'POST') {
        let title = '新对话';
        const text = await request.text();
        if (text.trim()) {
          let body: Record<string, unknown>;
          try {
            body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            throw new ChatHttpError(400, 'invalid_json');
          }
          if (typeof body.title === 'string' && body.title.trim()) {
            title = body.title.trim().slice(0, 64);
          }
        }
        const sessionId = randomUUID();
        const now = Date.now();
        await db.batch([
          db.prepare(`UPDATE chat_sessions SET is_active = 0 WHERE owner_id = ? AND is_active = 1`).bind(owner),
          db
            .prepare(
              `INSERT INTO chat_sessions (session_id, owner_id, title, is_active, created_at_ms, updated_at_ms, deleted_at_ms)
               VALUES (?, ?, ?, 1, ?, ?, NULL)`,
            )
            .bind(sessionId, owner, title, now, now),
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
      return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
    }

    if (path === '/chat/sync') {
      // 设备经主 App 中继拉取增量对话（双向同步）：?since=<ms> 返回该用户此后全部会话消息
      const owner = await authenticate(request, db);
      if (request.method !== 'GET') {
        return new Response(null, { status: 405, headers: { Allow: 'GET' } });
      }
      const sinceMs = Number.parseInt(url.searchParams.get('since') ?? '0', 10) || 0;
      const limit = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get('limit') ?? '200', 10) || 200));
      const rows = await db
        .prepare(
          `SELECT message_id, role, content, source, device_id, created_at_ms
           FROM chat_messages
           WHERE owner_id = ? AND created_at_ms > ?
           ORDER BY created_at_ms ASC
           LIMIT ?`,
        )
        .bind(owner, sinceMs, limit)
        .all<MessageRow>();
      return json(
        {
          messages: (rows.results ?? []).map((r) => ({
            id: r.message_id,
            role: r.role,
            text: r.content,
            source: r.source,
            ts: r.created_at_ms,
          })),
        },
        200,
      );
    }

    const sessionMatch = /^\/chat\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(path);
    if (sessionMatch) {
      const owner = await authenticate(request, db);
      if (request.method !== 'DELETE') {
        return new Response(null, { status: 405, headers: { Allow: 'DELETE' } });
      }
      const result = await db
        .prepare(
          `UPDATE chat_sessions
           SET deleted_at_ms = ?, is_active = 0
           WHERE session_id = ? AND owner_id = ? AND deleted_at_ms IS NULL`,
        )
        .bind(Date.now(), sessionMatch[1].toLowerCase(), owner)
        .run();
      if (!result.meta.changes) throw new ChatHttpError(404, 'session_not_found');
      return new Response(null, { status: 204 });
    }

    const messagesMatch = /^\/chat\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/messages$/i.exec(path);
    if (messagesMatch) {
      const owner = await authenticate(request, db);
      if (request.method !== 'GET') {
        return new Response(null, { status: 405, headers: { Allow: 'GET' } });
      }
      const sid = messagesMatch[1].toLowerCase();
      const session = await db
        .prepare(
          `SELECT session_id, owner_id, title, is_active, created_at_ms, updated_at_ms, deleted_at_ms
           FROM chat_sessions
           WHERE session_id = ? AND owner_id = ? AND deleted_at_ms IS NULL`,
        )
        .bind(sid, owner)
        .first<SessionRow>();
      if (!session) throw new ChatHttpError(404, 'session_not_found');
      const rows = await db
        .prepare(
          `SELECT message_id, session_id, owner_id, role, content, source, device_id, model, created_at_ms
           FROM chat_messages
           WHERE session_id = ? AND owner_id = ?
           ORDER BY created_at_ms ASC`,
        )
        .bind(sid, owner)
        .all<MessageRow>();
      return json({ session: formatSession(session), messages: (rows.results ?? []).map(formatMessage) }, 200);
    }

    if (path === '/chat/messages') {
      const owner = await authenticate(request, db);
      if (request.method !== 'POST') {
        return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      }

      const apiKey = chatConfig.apiKey?.trim();
      if (!apiKey) throw new ChatHttpError(503, 'dashscope_api_key_missing');

      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        throw new ChatHttpError(400, 'invalid_json');
      }

      const content = typeof body.content === 'string' ? body.content.trim() : '';
      const audioBase64 = typeof body.audio_base64 === 'string' ? body.audio_base64.trim() : '';
      const audioFormat = typeof body.audio_format === 'string' && body.audio_format.trim() ? body.audio_format.trim().toLowerCase() : 'wav';
      if (!audioBase64 && (!content || content.length > MAX_CONTENT_CHARS)) {
        throw new ChatHttpError(400, 'invalid_content');
      }
      if (audioBase64 && audioBase64.length > 4 * 1024 * 1024) {
        throw new ChatHttpError(413, 'audio_too_large');
      }
      const persistedUserContent = content || '🎤 语音消息';

      const source = typeof body.source === 'string' ? body.source.trim() : 'ios_app';
      if (!VALID_SOURCES.has(source)) throw new ChatHttpError(400, 'invalid_source');

      const rawDeviceId = typeof body.device_id === 'string' && body.device_id.trim() ? body.device_id.trim().toLowerCase() : null;
      if (rawDeviceId !== null && !UUID.test(rawDeviceId)) throw new ChatHttpError(400, 'invalid_device_id');

      const rawSessionId = typeof body.session_id === 'string' && body.session_id.trim() ? body.session_id.trim().toLowerCase() : null;
      if (rawSessionId !== null && !UUID.test(rawSessionId)) throw new ChatHttpError(400, 'invalid_session_id');

      const wantStream =
        body.stream === true ||
        url.searchParams.get('stream') === '1' ||
        (request.headers.get('Accept') ?? '').includes('text/event-stream');

      const now = Date.now();
      let session: SessionRow | null = null;
      if (rawSessionId) {
        session = await db
          .prepare(
            `SELECT session_id, owner_id, title, is_active, created_at_ms, updated_at_ms, deleted_at_ms
             FROM chat_sessions
             WHERE session_id = ? AND owner_id = ? AND deleted_at_ms IS NULL`,
          )
          .bind(rawSessionId, owner)
          .first<SessionRow>();
        if (!session) throw new ChatHttpError(404, 'session_not_found');
        if (session.is_active !== 1) {
          await db.batch([
            db.prepare(`UPDATE chat_sessions SET is_active = 0 WHERE owner_id = ? AND is_active = 1`).bind(owner),
            db.prepare(`UPDATE chat_sessions SET is_active = 1 WHERE session_id = ?`).bind(session.session_id),
          ]);
          session.is_active = 1;
        }
      } else {
        session = await db
          .prepare(
            `SELECT session_id, owner_id, title, is_active, created_at_ms, updated_at_ms, deleted_at_ms
             FROM chat_sessions
             WHERE owner_id = ? AND deleted_at_ms IS NULL
             ORDER BY is_active DESC, updated_at_ms DESC
             LIMIT 1`,
          )
          .bind(owner)
          .first<SessionRow>();
        if (!session) {
          const newSessionId = randomUUID();
          const title = makeTitleFromContent(persistedUserContent);
          await db
            .prepare(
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

      const historyRows = await db
        .prepare(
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

      await cleanupExpiredChat(db, owner);
      const baseUrl = (chatConfig.baseUrl?.trim() || DEFAULT_DASHSCOPE_BASE_URL).replace(/\/+$/, '');
      const model = chatConfig.model?.trim() || DEFAULT_DASHSCOPE_CHAT_MODEL;
      const endpoint = `${baseUrl}/chat/completions`;
      const doFetch = chatConfig.fetchImpl ?? fetch;

      const userMessagePayload = audioBase64
        ? {
            role: 'user',
            content: [
              {
                type: 'input_audio',
                input_audio: {
                  data: audioBase64.startsWith('data:') ? audioBase64 : `data:audio/${audioFormat};base64,${audioBase64}`,
                  format: audioFormat,
                },
              },
              {
                type: 'text',
                text: content || '请听这段用户语音，理解用户说的话，然后作为 AI 助手直接回答用户的问题或回应用户的话题。禁止转写、复述或翻译语音原文，禁止描述音频本身。用自然、简洁的中文口语回答。',
              },
            ],
          }
        : { role: 'user', content: persistedUserContent };

      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        ...(historyRows.results ?? []).map((m) => ({ role: m.role, content: m.content })),
        userMessagePayload,
      ];

      if (wantStream) {
        const upstream = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model, messages, stream: true, max_tokens: 1024 }),
        });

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
              if (!upstream.ok) {
                const errBody = (await upstream.text().catch(() => '')).slice(0, 300);
                console.error(JSON.stringify({ event: 'dashscope_chat_error', model, status: upstream.status, body: errBody }));
                sendEvent({ type: 'error', error: `dashscope_http_${upstream.status}` });
                return;
              }
              if (!upstream.body) {
                sendEvent({ type: 'error', error: 'empty_upstream_body' });
                return;
              }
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
                  const delta = extractDeltaFromOpenAiSse(dataStr);
                  if (delta) {
                    fullText += delta;
                    sendEvent({ type: 'delta', delta });
                  }
                }
              }
              const finalText = fullText.trim();
              if (!finalText) {
                sendEvent({ type: 'error', error: 'empty_ai_response' });
              } else {
                const saved = await persistTurn(db, activeSession, owner, persistedUserContent, finalText, source, rawDeviceId, model, now);
                sendEvent({ type: 'done', ...saved });
              }
            } catch (err) {
              console.error(JSON.stringify({ event: 'dashscope_stream_error', model, error: String(err) }));
              sendEvent({ type: 'error', error: 'dashscope_stream_failed' });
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

      const upstream = await doFetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model, messages, stream: false, max_tokens: 1024 }),
      });
      if (!upstream.ok) {
        const errBody = (await upstream.text().catch(() => '')).slice(0, 300);
        console.error(JSON.stringify({ event: 'dashscope_chat_error', model, status: upstream.status, body: errBody }));
        throw new ChatHttpError(502, `dashscope_http_${upstream.status}`);
      }
      const parsed = (await upstream.json()) as Record<string, unknown>;
      const choices = parsed.choices as Array<{ message?: { content?: string } }> | undefined;
      const replyText = choices?.[0]?.message?.content?.trim() ?? '';
      if (!replyText) throw new ChatHttpError(502, 'empty_ai_response');
      const saved = await persistTurn(db, session, owner, persistedUserContent, replyText, source, rawDeviceId, model, now);
      return json(saved, 201);
    }

    return json({ error: 'not_found' }, 404);
  } catch (error) {
    if (error instanceof ChatHttpError) return json({ error: error.code }, error.status);
    console.error(JSON.stringify({ event: 'chat_route_error', error: String(error) }));
    return json({ error: 'storage_unavailable' }, 503);
  }
}
