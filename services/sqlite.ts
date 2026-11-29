import { Database, Statement } from "bun:sqlite";
import type { Chat, Message, User } from "grammy/types";
import { getMessagePlainText } from "./rich-message";
import {
  DEFAULT_PERSONA_SLUG,
  isPersonaSlug,
  type PersonaSlug,
} from "./persona";

const DATABASE_NAME = "veritheo.sqlite";

const CREATE_MESSAGES_TABLE = `
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    chat_id INTEGER NOT NULL,
    message_thread_id INTEGER,
    chat_type TEXT NOT NULL,
    chat_title TEXT,
    chat_username TEXT,
    from_id INTEGER,
    from_is_bot INTEGER,
    from_first_name TEXT,
    from_last_name TEXT,
    from_username TEXT,
    text TEXT,
    date INTEGER NOT NULL,
    raw JSON
  );
`;

const CREATE_HERESY_CACHE_TABLE = `
  CREATE TABLE IF NOT EXISTS heresy_cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    response TEXT NOT NULL
  );
`;

const CREATE_HERESY_CACHE_INDEX = `
  CREATE INDEX IF NOT EXISTS idx_heresy_cache_chat_user
    ON heresy_cache (chat_id, user_id, created_at);
`;
const CREATE_LLM_JOBS_TABLE = `
  CREATE TABLE IF NOT EXISTS llm_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    message_thread_id INTEGER,
    request_message_id INTEGER NOT NULL,
    question TEXT NOT NULL,
    context_messages_json TEXT,
    reply_strategy TEXT,
    reply_model_tier TEXT,
    created_at INTEGER NOT NULL,
    available_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
`;

const CREATE_LLM_JOBS_STATUS_INDEX = `
  CREATE INDEX IF NOT EXISTS idx_llm_jobs_status_available_created
    ON llm_jobs (status, available_at, created_at, id);
`;

const CREATE_LLM_JOBS_CHAT_INDEX = `
  CREATE INDEX IF NOT EXISTS idx_llm_jobs_chat_status_created
    ON llm_jobs (chat_id, status, created_at, id);
`;

const CREATE_LLM_TOKEN_USAGE_TABLE = `
  CREATE TABLE IF NOT EXISTS llm_token_usage (
    id INTEGER PRIMARY KEY,
    recorded_at INTEGER NOT NULL DEFAULT (unixepoch()),
    operation TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    service_tier TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    total_tokens INTEGER,
    cached_input_tokens INTEGER,
    reasoning_tokens INTEGER,
    tool_input_tokens INTEGER,
    google_search_queries INTEGER
  );
`;
const CREATE_LLM_TOKEN_USAGE_DATE_INDEX = `
  CREATE INDEX IF NOT EXISTS idx_llm_token_usage_recorded_at
    ON llm_token_usage (recorded_at);
`;

const CREATE_CHAT_PAUSE_STATES_TABLE = `
  CREATE TABLE IF NOT EXISTS chat_pause_states (
    chat_id INTEGER PRIMARY KEY,
    status TEXT NOT NULL,
    paused_at INTEGER NOT NULL,
    paused_until INTEGER,
    reason TEXT,
    paused_by_user_id INTEGER,
    resumed_at INTEGER
  );
`;

const CREATE_CHAT_PERSONAS_TABLE = `
  CREATE TABLE IF NOT EXISTS chat_personas (
    chat_id INTEGER NOT NULL,
    message_thread_id INTEGER NOT NULL DEFAULT 0,
    persona TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, message_thread_id)
  );
`;

const CREATE_BROADCAST_JOBS_TABLE = `
  CREATE TABLE IF NOT EXISTS broadcast_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_chat_id INTEGER NOT NULL,
    owner_user_id INTEGER NOT NULL,
    message TEXT NOT NULL,
    status TEXT NOT NULL,
    total_count INTEGER NOT NULL DEFAULT 0,
    sent_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER,
    last_error TEXT
  );
`;

const CREATE_BROADCAST_JOBS_STATUS_INDEX = `
  CREATE INDEX IF NOT EXISTS idx_broadcast_jobs_status_created
    ON broadcast_jobs (status, created_at, id);
`;

const CREATE_BROADCAST_DELIVERIES_TABLE = `
  CREATE TABLE IF NOT EXISTS broadcast_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    chat_id INTEGER NOT NULL,
    chat_type TEXT NOT NULL,
    chat_title TEXT,
    chat_username TEXT,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    sent_message_id INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    FOREIGN KEY(job_id) REFERENCES broadcast_jobs(id)
  );
`;

const CREATE_BROADCAST_DELIVERIES_JOB_STATUS_INDEX = `
  CREATE INDEX IF NOT EXISTS idx_broadcast_deliveries_job_status_id
    ON broadcast_deliveries (job_id, status, id);
`;

const CREATE_BANNED_USERS_TABLE = `
  CREATE TABLE IF NOT EXISTS banned_users (
    user_id INTEGER PRIMARY KEY,
    reason TEXT,
    banned_at INTEGER NOT NULL
  );
`;

const CREATE_PROMPT_INJECTION_ATTEMPTS_TABLE = `
  CREATE TABLE IF NOT EXISTS prompt_injection_attempts (
    event_key TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER NOT NULL,
    attempted_at INTEGER NOT NULL,
    detector TEXT NOT NULL
  );
`;

const CREATE_PROMPT_INJECTION_ATTEMPTS_INDEX = `
  CREATE INDEX IF NOT EXISTS idx_prompt_injection_attempts_user_date
    ON prompt_injection_attempts (user_id, attempted_at);
`;

const CREATE_PROMPT_INJECTION_BLOCKS_TABLE = `
  CREATE TABLE IF NOT EXISTS prompt_injection_blocks (
    user_id INTEGER PRIMARY KEY,
    blocked_until INTEGER NOT NULL
  );
`;

const insertMessageStatements = new WeakMap<Database, Statement>();

function ensureColumn(
  db: Database,
  tableName: string,
  columnName: string,
  definition: string,
) {
  const rows = db.query(`PRAGMA table_info(${tableName})`).all() as Array<{
    name?: string;
  }>;
  const exists = rows.some((row) => row.name === columnName);
  if (!exists) {
    db.run(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }
}

function migrateChatPersonasToThreadScope(db: Database): void {
  const columns = db.query("PRAGMA table_info(chat_personas)").all() as Array<{
    name?: string;
  }>;
  if (columns.some((column) => column.name === "message_thread_id")) {
    return;
  }

  db.run("ALTER TABLE chat_personas RENAME TO chat_personas_legacy");
  db.run(CREATE_CHAT_PERSONAS_TABLE);
  db.run(
    `
      INSERT INTO chat_personas (
        chat_id,
        message_thread_id,
        persona,
        updated_at
      )
      SELECT chat_id, 0, persona, updated_at
      FROM chat_personas_legacy
    `,
  );
  db.run("DROP TABLE chat_personas_legacy");
}

export function initializeDatabase(readonly = false): Database {
  const db = new Database(DATABASE_NAME, {
    readonly,
    create: true,
  });

  if (!readonly) {
    setupSchema(db);
  }

  return db;
}

export function setupSchema(db: Database) {
  db.run(CREATE_MESSAGES_TABLE);
  ensureColumn(db, "messages", "message_thread_id", "INTEGER");
  db.run(CREATE_HERESY_CACHE_TABLE);
  db.run(CREATE_HERESY_CACHE_INDEX);
  db.run(CREATE_LLM_JOBS_TABLE);
  ensureColumn(db, "llm_jobs", "message_thread_id", "INTEGER");
  ensureColumn(db, "llm_jobs", "reply_strategy", "TEXT");
  ensureColumn(db, "llm_jobs", "reply_model_tier", "TEXT");
  db.run(CREATE_LLM_JOBS_STATUS_INDEX);
  db.run(CREATE_LLM_JOBS_CHAT_INDEX);
  db.run(CREATE_LLM_TOKEN_USAGE_TABLE);
  db.run(CREATE_LLM_TOKEN_USAGE_DATE_INDEX);
  db.run(CREATE_CHAT_PAUSE_STATES_TABLE);
  db.run(CREATE_CHAT_PERSONAS_TABLE);
  migrateChatPersonasToThreadScope(db);
  db.run(CREATE_BROADCAST_JOBS_TABLE);
  db.run(CREATE_BROADCAST_JOBS_STATUS_INDEX);
  db.run(CREATE_BROADCAST_DELIVERIES_TABLE);
  db.run(CREATE_BROADCAST_DELIVERIES_JOB_STATUS_INDEX);
  db.run(CREATE_BANNED_USERS_TABLE);
  db.run(CREATE_PROMPT_INJECTION_ATTEMPTS_TABLE);
  db.run(CREATE_PROMPT_INJECTION_ATTEMPTS_INDEX);
  db.run(CREATE_PROMPT_INJECTION_BLOCKS_TABLE);
}

export type TelegramRawMessage = {
  message_id: number;
  message_thread_id?: number;
  reply_to_message_id?: number;
  date: number;
  chat: {
    id: number;
    type: string;
    title?: string;
    username?: string;
  };
  from?: {
    id: number;
    is_bot?: boolean;
    first_name?: string;
    last_name?: string;
    username?: string;
  };
  text?: string;
  [key: string]: unknown;
};

export interface TelegramMessageRecord {
  message_id: number;
  chat_id: number;
  message_thread_id?: number;
  chat_type: string;
  chat_title?: string;
  chat_username?: string;
  from_id?: number;
  from_is_bot?: boolean;
  from_first_name?: string;
  from_last_name?: string;
  from_username?: string;
  text?: string;
  date: number;
  raw?: unknown;
}

export interface StoredTelegramMessage extends TelegramMessageRecord {
  id: number;
}

export interface HeresyCacheEntry {
  id: number;
  chat_id: number;
  user_id: number;
  created_at: number;
  response: string;
}

export type ChatPauseStatus = "paused" | "active";

export interface ChatPauseState {
  chat_id: number;
  status: ChatPauseStatus;
  paused_at: number;
  paused_until?: number;
  reason?: string;
  paused_by_user_id?: number;
  resumed_at?: number;
  is_active: boolean;
}

export type LlmJobKind = "ask" | "ask_group" | "verify";
export type ReplyStrategy =
  | "playful"
  | "add_context"
  | "follow_up"
  | "disagreement"
  | "new_topic"
  | "general";
export type ReplyModelTier = "fast" | "reasoning";
export type LlmJobStatus = "pending" | "processing" | "done" | "failed";

export interface LlmJob {
  id: number;
  kind: LlmJobKind;
  status: LlmJobStatus;
  chat_id: number;
  message_thread_id?: number;
  request_message_id: number;
  question: string;
  context_messages: string[];
  reply_strategy?: ReplyStrategy;
  reply_model_tier?: ReplyModelTier;
  created_at: number;
  available_at: number;
  attempts: number;
  last_error?: string;
}

export type BroadcastJobStatus = "pending" | "processing" | "done" | "failed";
export type BroadcastDeliveryStatus =
  | "pending"
  | "processing"
  | "done"
  | "failed";

export interface BroadcastJob {
  id: number;
  owner_chat_id: number;
  owner_user_id: number;
  message: string;
  status: BroadcastJobStatus;
  total_count: number;
  sent_count: number;
  failed_count: number;
  created_at: number;
  started_at?: number;
  completed_at?: number;
  last_error?: string;
}

export interface BroadcastDelivery {
  id: number;
  job_id: number;
  chat_id: number;
  chat_type: string;
  chat_title?: string;
  chat_username?: string;
  status: BroadcastDeliveryStatus;
  attempts: number;
  sent_message_id?: number;
  error?: string;
  created_at: number;
  updated_at: number;
  completed_at?: number;
}

export interface BroadcastTargetChat {
  chat_id: number;
  chat_type: string;
  chat_title?: string;
  chat_username?: string;
}

function mapChat(chat: Chat): TelegramRawMessage["chat"] {
  return {
    id: chat.id,
    type: chat.type,
    title: "title" in chat ? chat.title : undefined,
    username: "username" in chat ? chat.username : undefined,
  };
}

function mapUser(user: User | undefined): TelegramRawMessage["from"] {
  if (!user) {
    return undefined;
  }

  return {
    id: user.id,
    is_bot: user.is_bot,
    first_name: user.first_name,
    last_name: user.last_name,
    username: user.username,
  };
}

export function mapToTelegramRawMessage(message: Message): TelegramRawMessage {
  const text = getMessagePlainText(
    message as {
      text?: unknown;
      caption?: unknown;
      rich_message?: unknown;
    },
  );
  const replyToMessageId =
    "reply_to_message" in message &&
    message.reply_to_message &&
    typeof message.reply_to_message.message_id === "number"
      ? message.reply_to_message.message_id
      : undefined;
  const messageThreadId =
    typeof message.message_thread_id === "number"
      ? message.message_thread_id
      : undefined;

  return {
    message_id: message.message_id,
    message_thread_id: messageThreadId,
    reply_to_message_id: replyToMessageId,
    date: message.date,
    chat: mapChat(message.chat),
    from: mapUser((message as { from?: User }).from),
    text,
    raw: message,
  };
}

export function buildTelegramMessageRecord(
  message: TelegramRawMessage,
): TelegramMessageRecord {
  return {
    message_id: message.message_id,
    chat_id: message.chat.id,
    message_thread_id: message.message_thread_id,
    chat_type: message.chat.type,
    chat_title: message.chat.title,
    chat_username: message.chat.username,
    from_id: message.from?.id,
    from_is_bot: message.from?.is_bot,
    from_first_name: message.from?.first_name,
    from_last_name: message.from?.last_name,
    from_username: message.from?.username,
    text: message.text,
    date: message.date,
    raw: message,
  };
}

export function storeTelegramMessage(
  db: Database,
  message: TelegramMessageRecord,
) {
  let insertMessageStatement = insertMessageStatements.get(db);

  if (!insertMessageStatement) {
    insertMessageStatement = db.query(`
      INSERT INTO messages (
        message_id,
        chat_id,
        message_thread_id,
        chat_type,
        chat_title,
        chat_username,
        from_id,
        from_is_bot,
        from_first_name,
        from_last_name,
        from_username,
        text,
        date,
        raw
      ) VALUES (
        $message_id,
        $chat_id,
        $message_thread_id,
        $chat_type,
        $chat_title,
        $chat_username,
        $from_id,
        $from_is_bot,
        $from_first_name,
        $from_last_name,
        $from_username,
        $text,
        $date,
        $raw
      )
    `);
    insertMessageStatements.set(db, insertMessageStatement);
  }

  insertMessageStatement.run({
    $message_id: message.message_id,
    $chat_id: message.chat_id,
    $message_thread_id: message.message_thread_id ?? null,
    $chat_type: message.chat_type,
    $chat_title: message.chat_title ?? null,
    $chat_username: message.chat_username ?? null,
    $from_id: message.from_id ?? null,
    $from_is_bot:
      message.from_is_bot === undefined ? null : message.from_is_bot ? 1 : 0,
    $from_first_name: message.from_first_name ?? null,
    $from_last_name: message.from_last_name ?? null,
    $from_username: message.from_username ?? null,
    $text: message.text ?? null,
    $date: message.date,
    $raw: message.raw ? JSON.stringify(message.raw) : null,
  });
  console.log(
    `✅ Message stored: ${message.message_id} in chat ${message.chat_id} from ${message.from_id}`,
  );
}

export interface MessageQueryOptions {
  chatId?: number;
  fromId?: number;
  fromIsBot?: boolean;
  textLike?: string;
  sinceDate?: number;
  untilDate?: number;
  limit?: number;
  offset?: number;
  order?: "asc" | "desc";
}

function mapStoredMessageRow(row: any): StoredTelegramMessage {
  let raw: unknown = null;
  if (typeof row.raw === "string" && row.raw.length > 0) {
    try {
      raw = JSON.parse(row.raw);
    } catch {
      raw = row.raw;
    }
  }

  return {
    id: row.id,
    message_id: row.message_id,
    chat_id: row.chat_id,
    message_thread_id: row.message_thread_id ?? undefined,
    chat_type: row.chat_type,
    chat_title: row.chat_title ?? undefined,
    chat_username: row.chat_username ?? undefined,
    from_id: row.from_id ?? undefined,
    from_is_bot:
      row.from_is_bot === null ? undefined : Boolean(row.from_is_bot),
    from_first_name: row.from_first_name ?? undefined,
    from_last_name: row.from_last_name ?? undefined,
    from_username: row.from_username ?? undefined,
    text: row.text ?? undefined,
    date: row.date,
    raw,
  };
}

export function getMessagesByChat(
  db: Database,
  chatId: number,
  options: {
    limit?: number;
    offset?: number;
    order?: "asc" | "desc";
    messageThreadId?: number | null;
  } = {},
): StoredTelegramMessage[] {
  const limit = options.limit ?? 100;
  const offset = options.offset ?? 0;
  const order = options.order ?? "desc";

  const threadFilter =
    options.messageThreadId === undefined
      ? ""
      : options.messageThreadId === null
        ? "AND message_thread_id IS NULL"
        : "AND message_thread_id = $message_thread_id";
  const query = db.query(
    `
      SELECT *
      FROM messages
      WHERE chat_id = $chat_id
        ${threadFilter}
      ORDER BY date ${order.toUpperCase()}
      LIMIT $limit OFFSET $offset
    `,
  );

  const rows = query.all({
    $chat_id: chatId,
    ...(typeof options.messageThreadId === "number"
      ? { $message_thread_id: options.messageThreadId }
      : {}),
    $limit: limit,
    $offset: offset,
  });

  return rows.map(mapStoredMessageRow);
}

export function getUserMessagesForHeresy(
  db: Database,
  chatId: number,
  userId: number,
  sinceDate: number,
  options: { limit?: number; minLength?: number } = {},
): StoredTelegramMessage[] {
  const limit = options.limit ?? 50;
  const minLength = options.minLength ?? 100;

  const query = db.query(
    `
      SELECT *
      FROM messages
      WHERE chat_id = $chat_id
        AND from_id = $from_id
        AND date >= $since_date
        AND text IS NOT NULL
        AND LENGTH(text) > $min_length
        AND (from_is_bot IS NULL OR from_is_bot = 0)
      ORDER BY LENGTH(text) DESC
      LIMIT $limit
    `,
  );

  const rows = query.all({
    $chat_id: chatId,
    $from_id: userId,
    $since_date: sinceDate,
    $min_length: minLength,
    $limit: limit,
  });

  const mapped = rows.map(mapStoredMessageRow);
  mapped.sort((a, b) => a.date - b.date);
  return mapped;
}

export function getHeresyCacheEntry(
  db: Database,
  chatId: number,
  userId: number,
): HeresyCacheEntry | undefined {
  const query = db.query(
    `
      SELECT *
      FROM heresy_cache
      WHERE chat_id = $chat_id AND user_id = $user_id
      ORDER BY created_at DESC
      LIMIT 1
    `,
  );

  const row: any = query.get({
    $chat_id: chatId,
    $user_id: userId,
  });

  if (!row) {
    return undefined;
  }

  return {
    id: row.id,
    chat_id: row.chat_id,
    user_id: row.user_id,
    created_at: row.created_at,
    response: row.response,
  };
}

export function storeHeresyCacheEntry(
  db: Database,
  entry: Omit<HeresyCacheEntry, "id">,
): void {
  const query = db.query(
    `
      INSERT INTO heresy_cache (
        chat_id,
        user_id,
        created_at,
        response
      ) VALUES (
        $chat_id,
        $user_id,
        $created_at,
        $response
      )
    `,
  );

  query.run({
    $chat_id: entry.chat_id,
    $user_id: entry.user_id,
    $created_at: entry.created_at,
    $response: entry.response,
  });
}

export function queryMessages(
  db: Database,
  criteria: MessageQueryOptions = {},
): StoredTelegramMessage[] {
  const conditions: string[] = [];
  const params: Record<string, unknown> = {};

  if (criteria.chatId !== undefined) {
    conditions.push("chat_id = $chat_id");
    params.$chat_id = criteria.chatId;
  }

  if (criteria.fromId !== undefined) {
    conditions.push("from_id = $from_id");
    params.$from_id = criteria.fromId;
  }

  if (criteria.fromIsBot !== undefined) {
    conditions.push("from_is_bot = $from_is_bot");
    params.$from_is_bot = criteria.fromIsBot ? 1 : 0;
  }

  if (criteria.textLike) {
    conditions.push("text LIKE $text_like");
    params.$text_like = `%${criteria.textLike}%`;
  }

  if (criteria.sinceDate !== undefined) {
    conditions.push("date >= $since_date");
    params.$since_date = criteria.sinceDate;
  }

  if (criteria.untilDate !== undefined) {
    conditions.push("date <= $until_date");
    params.$until_date = criteria.untilDate;
  }

  const whereClause =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = criteria.limit ?? 100;
  const offset = criteria.offset ?? 0;
  const order = (criteria.order ?? "desc").toUpperCase();

  const query = db.query(
    `
      SELECT *
      FROM messages
      ${whereClause}
      ORDER BY date ${order}
      LIMIT $limit OFFSET $offset
    `,
  );

  const rows = query.all({
    ...params,
    $limit: limit,
    $offset: offset,
  });

  return rows.map(mapStoredMessageRow);
}

export function getMessageByChatAndMessageId(
  db: Database,
  chatId: number,
  messageId: number,
): StoredTelegramMessage | undefined {
  const query = db.query(
    `
      SELECT *
      FROM messages
      WHERE chat_id = $chat_id AND message_id = $message_id
      LIMIT 1
    `,
  );

  const row = query.get({
    $chat_id: chatId,
    $message_id: messageId,
  });

  return row ? mapStoredMessageRow(row) : undefined;
}

function getReplyToMessageId(
  message: StoredTelegramMessage,
): number | undefined {
  if (!message.raw || typeof message.raw !== "object") {
    return undefined;
  }

  const raw = message.raw as { reply_to_message_id?: unknown };
  return typeof raw.reply_to_message_id === "number"
    ? raw.reply_to_message_id
    : undefined;
}

export function getReplyChainMessages(
  db: Database,
  chatId: number,
  messageId: number,
  options: { limit?: number } = {},
): StoredTelegramMessage[] {
  const limit = options.limit ?? 20;
  const messages: StoredTelegramMessage[] = [];
  const visited = new Set<number>();
  let currentMessageId: number | undefined = messageId;

  while (
    typeof currentMessageId === "number" &&
    messages.length < limit &&
    !visited.has(currentMessageId)
  ) {
    visited.add(currentMessageId);
    const message = getMessageByChatAndMessageId(db, chatId, currentMessageId);
    if (!message) {
      break;
    }

    messages.push(message);
    currentMessageId = getReplyToMessageId(message);
  }

  return messages.reverse();
}

function mapLlmJobRow(row: any): LlmJob {
  let contextMessages: string[] = [];
  if (
    typeof row.context_messages_json === "string" &&
    row.context_messages_json.trim() !== ""
  ) {
    try {
      const parsed = JSON.parse(row.context_messages_json);
      if (Array.isArray(parsed)) {
        contextMessages = parsed.filter(
          (message): message is string => typeof message === "string",
        );
      }
    } catch {
      contextMessages = [];
    }
  }

  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    chat_id: row.chat_id,
    message_thread_id: row.message_thread_id ?? undefined,
    request_message_id: row.request_message_id,
    question: row.question,
    context_messages: contextMessages,
    reply_strategy: row.reply_strategy ?? undefined,
    reply_model_tier:
      row.reply_model_tier === "fast" || row.reply_model_tier === "reasoning"
        ? row.reply_model_tier
        : undefined,
    created_at: row.created_at,
    available_at: row.available_at,
    attempts: row.attempts,
    last_error: row.last_error ?? undefined,
  };
}

function mapChatPauseStateRow(row: any): ChatPauseState {
  return {
    chat_id: row.chat_id,
    status: row.status,
    paused_at: row.paused_at,
    paused_until: row.paused_until ?? undefined,
    reason: row.reason ?? undefined,
    paused_by_user_id: row.paused_by_user_id ?? undefined,
    resumed_at: row.resumed_at ?? undefined,
    is_active: false,
  };
}

function mapBroadcastJobRow(row: any): BroadcastJob {
  return {
    id: row.id,
    owner_chat_id: row.owner_chat_id,
    owner_user_id: row.owner_user_id,
    message: row.message,
    status: row.status,
    total_count: Number(row.total_count ?? 0),
    sent_count: Number(row.sent_count ?? 0),
    failed_count: Number(row.failed_count ?? 0),
    created_at: row.created_at,
    started_at: row.started_at ?? undefined,
    completed_at: row.completed_at ?? undefined,
    last_error: row.last_error ?? undefined,
  };
}

function mapBroadcastDeliveryRow(row: any): BroadcastDelivery {
  return {
    id: row.id,
    job_id: row.job_id,
    chat_id: row.chat_id,
    chat_type: row.chat_type,
    chat_title: row.chat_title ?? undefined,
    chat_username: row.chat_username ?? undefined,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    sent_message_id: row.sent_message_id ?? undefined,
    error: row.error ?? undefined,
    created_at: row.created_at,
    updated_at: row.updated_at,
    completed_at: row.completed_at ?? undefined,
  };
}

export function setChatPauseState(
  db: Database,
  params: {
    chatId: number;
    pausedByUserId?: number;
    pausedUntil?: number;
    reason?: string;
    pausedAt?: number;
  },
): ChatPauseState {
  const pausedAt = params.pausedAt ?? Math.floor(Date.now() / 1000);

  db.query(
    `
      INSERT INTO chat_pause_states (
        chat_id,
        status,
        paused_at,
        paused_until,
        reason,
        paused_by_user_id,
        resumed_at
      ) VALUES (
        $chat_id,
        'paused',
        $paused_at,
        $paused_until,
        $reason,
        $paused_by_user_id,
        NULL
      )
      ON CONFLICT(chat_id) DO UPDATE SET
        status = 'paused',
        paused_at = excluded.paused_at,
        paused_until = excluded.paused_until,
        reason = excluded.reason,
        paused_by_user_id = excluded.paused_by_user_id,
        resumed_at = NULL
    `,
  ).run({
    $chat_id: params.chatId,
    $paused_at: pausedAt,
    $paused_until: params.pausedUntil ?? null,
    $reason: params.reason ?? null,
    $paused_by_user_id: params.pausedByUserId ?? null,
  });

  return {
    chat_id: params.chatId,
    status: "paused",
    paused_at: pausedAt,
    paused_until: params.pausedUntil,
    reason: params.reason,
    paused_by_user_id: params.pausedByUserId,
    resumed_at: undefined,
    is_active: true,
  };
}

export function resumeChatPause(
  db: Database,
  chatId: number,
  resumedAt = Math.floor(Date.now() / 1000),
): boolean {
  const result = db
    .query(
      `
        UPDATE chat_pause_states
        SET status = 'active',
            resumed_at = $resumed_at
        WHERE chat_id = $chat_id
          AND status = 'paused'
      `,
    )
    .run({
      $chat_id: chatId,
      $resumed_at: resumedAt,
    });

  return result.changes > 0;
}

export function getChatPauseState(
  db: Database,
  chatId: number,
  now = Math.floor(Date.now() / 1000),
): ChatPauseState | undefined {
  const row: any = db
    .query(
      `
        SELECT *
        FROM chat_pause_states
        WHERE chat_id = $chat_id
        LIMIT 1
      `,
    )
    .get({ $chat_id: chatId });

  if (!row) {
    return undefined;
  }

  const state = mapChatPauseStateRow(row);
  const isExpired =
    state.status === "paused" &&
    typeof state.paused_until === "number" &&
    state.paused_until <= now;

  if (isExpired) {
    resumeChatPause(db, chatId, now);
    return {
      ...state,
      status: "active",
      resumed_at: now,
      is_active: false,
    };
  }

  return {
    ...state,
    is_active: state.status === "paused",
  };
}

export function isChatPaused(
  db: Database,
  chatId: number,
  now = Math.floor(Date.now() / 1000),
): boolean {
  return getChatPauseState(db, chatId, now)?.is_active === true;
}

function getPersonaThreadKey(messageThreadId?: number): number {
  return typeof messageThreadId === "number" &&
    Number.isSafeInteger(messageThreadId) &&
    messageThreadId > 0
    ? messageThreadId
    : 0;
}

export function getChatPersona(
  db: Database,
  chatId: number,
  messageThreadId?: number,
): PersonaSlug {
  const row = db
    .query(
      `
        SELECT persona
        FROM chat_personas
        WHERE chat_id = $chat_id
          AND message_thread_id = $message_thread_id
        LIMIT 1
      `,
    )
    .get({
      $chat_id: chatId,
      $message_thread_id: getPersonaThreadKey(messageThreadId),
    }) as { persona?: unknown } | null;

  return isPersonaSlug(row?.persona) ? row.persona : DEFAULT_PERSONA_SLUG;
}

export function setChatPersona(
  db: Database,
  chatId: number,
  persona: PersonaSlug,
  messageThreadId?: number,
): void {
  const personaThreadKey = getPersonaThreadKey(messageThreadId);
  if (persona === DEFAULT_PERSONA_SLUG) {
    db.query(
      `
        DELETE FROM chat_personas
        WHERE chat_id = $chat_id
          AND message_thread_id = $message_thread_id
      `,
    ).run({
      $chat_id: chatId,
      $message_thread_id: personaThreadKey,
    });
    return;
  }

  db.query(
    `
      INSERT INTO chat_personas (
        chat_id,
        message_thread_id,
        persona,
        updated_at
      )
      VALUES ($chat_id, $message_thread_id, $persona, $updated_at)
      ON CONFLICT(chat_id, message_thread_id) DO UPDATE SET
        persona = excluded.persona,
        updated_at = excluded.updated_at
    `,
  ).run({
    $chat_id: chatId,
    $message_thread_id: personaThreadKey,
    $persona: persona,
    $updated_at: Math.floor(Date.now() / 1000),
  });
}

export function enqueueLlmJob(
  db: Database,
  params: {
    kind: LlmJobKind;
    chatId: number;
    messageThreadId?: number;
    requestMessageId: number;
    question: string;
    contextMessages?: string[];
    replyStrategy?: ReplyStrategy;
    replyModelTier?: ReplyModelTier;
    availableAt?: number;
  },
): number {
  const now = Math.floor(Date.now() / 1000);
  const query = db.query(
    `
      INSERT INTO llm_jobs (
        kind,
        status,
        chat_id,
        message_thread_id,
        request_message_id,
        question,
        context_messages_json,
        reply_strategy,
        reply_model_tier,
        created_at,
        available_at,
        attempts,
        last_error
      ) VALUES (
        $kind,
        'pending',
        $chat_id,
        $message_thread_id,
        $request_message_id,
        $question,
        $context_messages_json,
        $reply_strategy,
        $reply_model_tier,
        $created_at,
        $available_at,
        0,
        NULL
      )
    `,
  );

  const result = query.run({
    $kind: params.kind,
    $chat_id: params.chatId,
    $message_thread_id: params.messageThreadId ?? null,
    $request_message_id: params.requestMessageId,
    $question: params.question,
    $context_messages_json: params.contextMessages
      ? JSON.stringify(params.contextMessages)
      : null,
    $reply_strategy: params.replyStrategy ?? null,
    $reply_model_tier: params.replyModelTier ?? null,
    $created_at: now,
    $available_at: params.availableAt ?? now,
  });

  return Number(result.lastInsertRowid);
}

export function requeueStuckLlmJobs(db: Database): number {
  const now = Math.floor(Date.now() / 1000);
  const query = db.query(
    `
      UPDATE llm_jobs
      SET status = 'pending',
          available_at = $now
      WHERE status = 'processing'
    `,
  );
  const result = query.run({ $now: now });
  return result.changes;
}

export function claimNextLlmJob(
  db: Database,
  lockedChatIds: number[] = [],
): LlmJob | undefined {
  const now = Math.floor(Date.now() / 1000);
  const normalizedLockedChatIds = lockedChatIds
    .filter((chatId) => Number.isSafeInteger(chatId))
    .map((chatId) => Number(chatId));
  const lockFilter =
    normalizedLockedChatIds.length > 0
      ? `AND j.chat_id NOT IN (${normalizedLockedChatIds.join(", ")})`
      : "";

  const query = db.query(
    `
      SELECT j.*
      FROM llm_jobs j
      WHERE j.status = 'pending'
        AND j.available_at <= $now
        ${lockFilter}
        AND NOT EXISTS (
          SELECT 1
          FROM llm_jobs p
          WHERE p.chat_id = j.chat_id
            AND p.status = 'processing'
        )
      ORDER BY j.created_at ASC, j.id ASC
      LIMIT 1
    `,
  );

  const candidate: any = query.get({ $now: now });
  if (!candidate) {
    return undefined;
  }

  const claimQuery = db.query(
    `
      UPDATE llm_jobs
      SET status = 'processing',
          attempts = attempts + 1,
          last_error = NULL
      WHERE id = $id
        AND status = 'pending'
    `,
  );
  const claimResult = claimQuery.run({ $id: candidate.id });
  if (claimResult.changes === 0) {
    return undefined;
  }

  const claimedRow: any = db
    .query(
      `
        SELECT *
        FROM llm_jobs
        WHERE id = $id
        LIMIT 1
      `,
    )
    .get({ $id: candidate.id });

  return claimedRow ? mapLlmJobRow(claimedRow) : undefined;
}

export function markLlmJobDone(db: Database, jobId: number): void {
  db.query(
    `
      UPDATE llm_jobs
      SET status = 'done',
          available_at = CAST(strftime('%s','now') AS INTEGER),
          last_error = NULL
      WHERE id = $id
    `,
  ).run({ $id: jobId });
}

export function markLlmJobSkipped(
  db: Database,
  jobId: number,
  reason: string,
): void {
  db.query(
    `
      UPDATE llm_jobs
      SET status = 'done',
          available_at = CAST(strftime('%s','now') AS INTEGER),
          last_error = $last_error
      WHERE id = $id
    `,
  ).run({
    $id: jobId,
    $last_error: reason,
  });
}

export function markLlmJobFailed(
  db: Database,
  params: {
    jobId: number;
    error: string;
    retryInSeconds?: number;
    maxAttempts?: number;
  },
): void {
  const row: any = db
    .query(
      `
        SELECT attempts
        FROM llm_jobs
        WHERE id = $id
        LIMIT 1
      `,
    )
    .get({ $id: params.jobId });

  if (!row) {
    return;
  }

  const attempts = Number(row.attempts ?? 0);
  const maxAttempts = params.maxAttempts ?? 3;
  const shouldRetry = attempts < maxAttempts;
  const retryInSeconds = params.retryInSeconds ?? Math.min(60, 2 ** attempts);
  const now = Math.floor(Date.now() / 1000);

  db.query(
    `
      UPDATE llm_jobs
      SET status = $status,
          available_at = $available_at,
          last_error = $last_error
      WHERE id = $id
    `,
  ).run({
    $status: shouldRetry ? "pending" : "failed",
    $available_at: shouldRetry ? now + retryInSeconds : now,
    $last_error: params.error,
    $id: params.jobId,
  });
}

export function countPendingLlmJobsForChat(
  db: Database,
  chatId: number,
  messageThreadId?: number | null,
): number {
  const threadFilter =
    messageThreadId === undefined
      ? ""
      : messageThreadId === null
        ? "AND message_thread_id IS NULL"
        : "AND message_thread_id = $message_thread_id";
  const row: any = db
    .query(
      `
        SELECT COUNT(*) AS count
        FROM llm_jobs
        WHERE chat_id = $chat_id
          ${threadFilter}
          AND status IN ('pending', 'processing')
      `,
    )
    .get({
      $chat_id: chatId,
      ...(typeof messageThreadId === "number"
        ? { $message_thread_id: messageThreadId }
        : {}),
    });

  return Number(row?.count ?? 0);
}

export function getBroadcastTargetChats(db: Database): BroadcastTargetChat[] {
  const rows = db
    .query(
      `
        SELECT m.chat_id, m.chat_type, m.chat_title, m.chat_username
        FROM messages m
        INNER JOIN (
          SELECT chat_id, MAX(id) AS latest_id
          FROM messages
          GROUP BY chat_id
        ) latest
          ON latest.latest_id = m.id
        ORDER BY m.chat_id ASC
      `,
    )
    .all() as any[];

  return rows.map((row) => ({
    chat_id: row.chat_id,
    chat_type: row.chat_type,
    chat_title: row.chat_title ?? undefined,
    chat_username: row.chat_username ?? undefined,
  }));
}

export function enqueueBroadcastJob(
  db: Database,
  params: {
    ownerChatId: number;
    ownerUserId: number;
    message: string;
    targets?: BroadcastTargetChat[];
  },
): BroadcastJob {
  const now = Math.floor(Date.now() / 1000);
  const targets = params.targets ?? getBroadcastTargetChats(db);
  const transaction = db.transaction(() => {
    const jobResult = db
      .query(
        `
          INSERT INTO broadcast_jobs (
            owner_chat_id,
            owner_user_id,
            message,
            status,
            total_count,
            sent_count,
            failed_count,
            created_at,
            started_at,
            completed_at,
            last_error
          ) VALUES (
            $owner_chat_id,
            $owner_user_id,
            $message,
            'pending',
            $total_count,
            0,
            0,
            $created_at,
            NULL,
            NULL,
            NULL
          )
        `,
      )
      .run({
        $owner_chat_id: params.ownerChatId,
        $owner_user_id: params.ownerUserId,
        $message: params.message,
        $total_count: targets.length,
        $created_at: now,
      });

    const jobId = Number(jobResult.lastInsertRowid);
    const insertDelivery = db.query(
      `
        INSERT INTO broadcast_deliveries (
          job_id,
          chat_id,
          chat_type,
          chat_title,
          chat_username,
          status,
          attempts,
          sent_message_id,
          error,
          created_at,
          updated_at,
          completed_at
        ) VALUES (
          $job_id,
          $chat_id,
          $chat_type,
          $chat_title,
          $chat_username,
          'pending',
          0,
          NULL,
          NULL,
          $created_at,
          $updated_at,
          NULL
        )
      `,
    );

    for (const target of targets) {
      insertDelivery.run({
        $job_id: jobId,
        $chat_id: target.chat_id,
        $chat_type: target.chat_type,
        $chat_title: target.chat_title ?? null,
        $chat_username: target.chat_username ?? null,
        $created_at: now,
        $updated_at: now,
      });
    }

    return jobId;
  });

  const jobId = transaction();
  return getBroadcastJobById(db, jobId)!;
}

export function getBroadcastJobById(
  db: Database,
  jobId: number,
): BroadcastJob | undefined {
  const row = db
    .query(
      `
        SELECT *
        FROM broadcast_jobs
        WHERE id = $id
        LIMIT 1
      `,
    )
    .get({ $id: jobId }) as any;

  return row ? mapBroadcastJobRow(row) : undefined;
}

export function listBroadcastDeliveriesForJob(
  db: Database,
  jobId: number,
): BroadcastDelivery[] {
  const rows = db
    .query(
      `
        SELECT *
        FROM broadcast_deliveries
        WHERE job_id = $job_id
        ORDER BY id ASC
      `,
    )
    .all({ $job_id: jobId }) as any[];

  return rows.map(mapBroadcastDeliveryRow);
}

export function requeueStuckBroadcastJobs(db: Database): number {
  const now = Math.floor(Date.now() / 1000);
  const resetJobs = db
    .query(
      `
        UPDATE broadcast_jobs
        SET status = 'pending',
            started_at = NULL,
            completed_at = NULL
        WHERE status = 'processing'
      `,
    )
    .run();
  const resetDeliveries = db
    .query(
      `
        UPDATE broadcast_deliveries
        SET status = 'pending',
            updated_at = $updated_at,
            completed_at = NULL
        WHERE status = 'processing'
      `,
    )
    .run({ $updated_at: now });

  return resetJobs.changes + resetDeliveries.changes;
}

export function claimNextBroadcastJob(db: Database): BroadcastJob | undefined {
  const now = Math.floor(Date.now() / 1000);
  const candidate = db
    .query(
      `
        SELECT *
        FROM broadcast_jobs
        WHERE status = 'pending'
        ORDER BY created_at ASC, id ASC
        LIMIT 1
      `,
    )
    .get() as any;

  if (!candidate) {
    return undefined;
  }

  const claimResult = db
    .query(
      `
        UPDATE broadcast_jobs
        SET status = 'processing',
            started_at = COALESCE(started_at, $started_at),
            last_error = NULL
        WHERE id = $id
          AND status = 'pending'
      `,
    )
    .run({
      $id: candidate.id,
      $started_at: now,
    });

  if (claimResult.changes === 0) {
    return undefined;
  }

  return getBroadcastJobById(db, candidate.id);
}

export function claimNextBroadcastDelivery(
  db: Database,
  jobId: number,
): BroadcastDelivery | undefined {
  const now = Math.floor(Date.now() / 1000);
  const candidate = db
    .query(
      `
        SELECT *
        FROM broadcast_deliveries
        WHERE job_id = $job_id
          AND status = 'pending'
        ORDER BY id ASC
        LIMIT 1
      `,
    )
    .get({ $job_id: jobId }) as any;

  if (!candidate) {
    return undefined;
  }

  const claimResult = db
    .query(
      `
        UPDATE broadcast_deliveries
        SET status = 'processing',
            attempts = attempts + 1,
            updated_at = $updated_at,
            error = NULL
        WHERE id = $id
          AND status = 'pending'
      `,
    )
    .run({
      $id: candidate.id,
      $updated_at: now,
    });

  if (claimResult.changes === 0) {
    return undefined;
  }

  const row = db
    .query(
      `
        SELECT *
        FROM broadcast_deliveries
        WHERE id = $id
        LIMIT 1
      `,
    )
    .get({ $id: candidate.id }) as any;

  return row ? mapBroadcastDeliveryRow(row) : undefined;
}

export function markBroadcastDeliveryDone(
  db: Database,
  params: {
    deliveryId: number;
    sentMessageId?: number;
  },
): void {
  const now = Math.floor(Date.now() / 1000);
  db.query(
    `
      UPDATE broadcast_deliveries
      SET status = 'done',
          sent_message_id = $sent_message_id,
          error = NULL,
          updated_at = $updated_at,
          completed_at = $completed_at
      WHERE id = $id
    `,
  ).run({
    $id: params.deliveryId,
    $sent_message_id: params.sentMessageId ?? null,
    $updated_at: now,
    $completed_at: now,
  });
}

export function markBroadcastDeliveryFailed(
  db: Database,
  params: {
    deliveryId: number;
    error: string;
  },
): void {
  const now = Math.floor(Date.now() / 1000);
  db.query(
    `
      UPDATE broadcast_deliveries
      SET status = 'failed',
          error = $error,
          updated_at = $updated_at,
          completed_at = $completed_at
      WHERE id = $id
    `,
  ).run({
    $id: params.deliveryId,
    $error: params.error,
    $updated_at: now,
    $completed_at: now,
  });
}

export function getBroadcastJobCounts(
  db: Database,
  jobId: number,
): {
  total_count: number;
  sent_count: number;
  failed_count: number;
} {
  const row = db
    .query(
      `
        SELECT
          COUNT(*) AS total_count,
          COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS sent_count,
          COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_count
        FROM broadcast_deliveries
        WHERE job_id = $job_id
      `,
    )
    .get({ $job_id: jobId }) as any;

  return {
    total_count: Number(row?.total_count ?? 0),
    sent_count: Number(row?.sent_count ?? 0),
    failed_count: Number(row?.failed_count ?? 0),
  };
}

function syncBroadcastJobCounts(
  db: Database,
  jobId: number,
  status?: BroadcastJobStatus,
  lastError?: string,
): {
  total_count: number;
  sent_count: number;
  failed_count: number;
} {
  const counts = getBroadcastJobCounts(db, jobId);
  const now = Math.floor(Date.now() / 1000);

  db.query(
    `
      UPDATE broadcast_jobs
      SET total_count = $total_count,
          sent_count = $sent_count,
          failed_count = $failed_count,
          status = COALESCE($status, status),
          completed_at = CASE
            WHEN $status IN ('done', 'failed') THEN $completed_at
            ELSE completed_at
          END,
          last_error = COALESCE($last_error, last_error)
      WHERE id = $id
    `,
  ).run({
    $id: jobId,
    $total_count: counts.total_count,
    $sent_count: counts.sent_count,
    $failed_count: counts.failed_count,
    $status: status ?? null,
    $completed_at: now,
    $last_error: lastError ?? null,
  });

  return counts;
}

export function completeBroadcastJob(
  db: Database,
  jobId: number,
): {
  total_count: number;
  sent_count: number;
  failed_count: number;
} {
  return syncBroadcastJobCounts(db, jobId, "done");
}

export function markBroadcastJobFailed(
  db: Database,
  jobId: number,
  error: string,
): {
  total_count: number;
  sent_count: number;
  failed_count: number;
} {
  return syncBroadcastJobCounts(db, jobId, "failed", error);
}

export function banUser(db: Database, userId: number, reason?: string): void {
  db.query(
    `INSERT OR IGNORE INTO banned_users (user_id, reason, banned_at)
     VALUES ($user_id, $reason, $banned_at)`,
  ).run({
    $user_id: userId,
    $reason: reason ?? null,
    $banned_at: Math.floor(Date.now() / 1000),
  });
}

export function listBannedUserIds(db: Database): number[] {
  return (db.query("SELECT user_id FROM banned_users").all() as Array<{ user_id: number }>)
    .map((row) => row.user_id);
}

const PROMPT_INJECTION_WINDOW_SECONDS = 24 * 60 * 60;
const PROMPT_INJECTION_BLOCK_SECONDS = 7 * PROMPT_INJECTION_WINDOW_SECONDS;
const PROMPT_INJECTION_ATTEMPT_LIMIT = 3;

export function isPromptInjectionBlocked(
  db: Database,
  userId: number,
  now = Math.floor(Date.now() / 1000),
): boolean {
  return db.query(
    "SELECT 1 FROM prompt_injection_blocks WHERE user_id = ? AND blocked_until > ?",
  ).get(userId, now) !== null;
}

export function isRecordedPromptInjection(db: Database, eventKey: string): boolean {
  return db.query(
    "SELECT 1 FROM prompt_injection_attempts WHERE event_key = ?",
  ).get(eventKey) !== null;
}

export function recordPromptInjectionAttempt(
  db: Database,
  attempt: { userId: number; eventKey: string; detector: "local" | "gemini" },
  now = Math.floor(Date.now() / 1000),
): number | undefined {
  return db.transaction(() => {
    if (isPromptInjectionBlocked(db, attempt.userId, now)) {
      return undefined;
    }

    const result = db.query(
      `INSERT INTO prompt_injection_attempts (event_key, user_id, attempted_at, detector)
       VALUES (?, ?, ?, ?) ON CONFLICT(event_key) DO NOTHING`,
    ).run(attempt.eventKey, attempt.userId, now, attempt.detector);
    if (result.changes === 0) {
      return undefined;
    }

    const count = db.query<{ attempts: number }, [number, number, number]>(
      `SELECT COUNT(*) AS attempts FROM prompt_injection_attempts
       WHERE user_id = ? AND attempted_at > ? AND attempted_at <= ?`,
    ).get(attempt.userId, now - PROMPT_INJECTION_WINDOW_SECONDS, now)?.attempts;
    if (count === undefined || count < PROMPT_INJECTION_ATTEMPT_LIMIT) {
      return undefined;
    }

    const blockedUntil = now + PROMPT_INJECTION_BLOCK_SECONDS;
    db.query(
      `INSERT INTO prompt_injection_blocks (user_id, blocked_until) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET blocked_until = excluded.blocked_until`,
    ).run(attempt.userId, blockedUntil);
    return blockedUntil;
  }).immediate();
}
