import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AvatarColor, type CentralAuthUser, isAvatarColor } from "@openbot/contracts/ipc";

function resolveDefaultOwnerUsername(): string {
  try {
    return process.env.USER || userInfo().username || "owner";
  } catch {
    return process.env.USER || "owner";
  }
}

const DEFAULT_OWNER_USERNAME = resolveDefaultOwnerUsername();

export const LOCAL_SQLITE_OWNER_ID = `local-owner-${DEFAULT_OWNER_USERNAME}`;
export const LOCAL_SQLITE_OWNER_EMAIL = `${DEFAULT_OWNER_USERNAME}@local.sqlite`;
export const LOCAL_SQLITE_OWNER_NAME = process.env.OPENBOT_OWNER_NAME || DEFAULT_OWNER_USERNAME;
export const LOCAL_SQLITE_SESSION_TOKEN = "local-sqlite-session-token";
export const LOCAL_OWNER_ACCOUNT_TABLE = "local_owner_account";

export interface LocalOwnerAccountRecord {
  id: string;
  email: string;
  name: string | null;
  pictureUrl: string | null;
  avatarUrl: string | null;
  analyticsEnabled: boolean;
  chatColor?: AvatarColor | null;
  sessionToken: string;
  user: CentralAuthUser;
}

export interface LocalOwnerProfilePatch {
  name?: string | null;
  pictureUrl?: string | null;
  avatarUrl?: string | null;
  analyticsEnabled?: boolean | null;
  chatColor?: AvatarColor | null;
}

export const DEFAULT_LOCAL_SQLITE_USER: CentralAuthUser = {
  id: LOCAL_SQLITE_OWNER_ID,
  email: LOCAL_SQLITE_OWNER_EMAIL,
  name: LOCAL_SQLITE_OWNER_NAME,
  avatarUrl: null,
  analyticsEnabled: false,
};

function configureLocalSqlitePragmas(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
}

function ensureLocalOwnerTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${LOCAL_OWNER_ACCOUNT_TABLE} (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      name TEXT,
      picture_url TEXT,
      avatar_url TEXT,
      chat_color TEXT,
      analytics_enabled INTEGER NOT NULL DEFAULT 0,
      session_token TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
}

function openLocalSqlite(sqlitePath: string): DatabaseSync {
  mkdirSync(dirname(sqlitePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(sqlitePath, { timeout: 5_000 });
  configureLocalSqlitePragmas(db);
  try {
    chmodSync(sqlitePath, 0o600);
  } catch {}
  return db;
}

function rowToRecord(row: Record<string, unknown>): LocalOwnerAccountRecord {
  const id = typeof row.id === "string" && row.id.length > 0 ? row.id : LOCAL_SQLITE_OWNER_ID;
  const email = typeof row.email === "string" && row.email.length > 0 ? row.email : LOCAL_SQLITE_OWNER_EMAIL;
  const name = row.name === null ? null : typeof row.name === "string" ? row.name : LOCAL_SQLITE_OWNER_NAME;
  const avatarUrl =
    typeof row.avatar_url === "string"
      ? row.avatar_url
      : typeof row.picture_url === "string"
        ? row.picture_url
        : null;
  const analyticsEnabled = row.analytics_enabled === 1 || row.analytics_enabled === true;
  const chatColor =
    row.chat_color === null ? null : isAvatarColor(row.chat_color) ? row.chat_color : undefined;
  const sessionToken =
    typeof row.session_token === "string" && row.session_token.length > 0
      ? row.session_token
      : LOCAL_SQLITE_SESSION_TOKEN;
  const user: CentralAuthUser = {
    id,
    email,
    name,
    avatarUrl,
    analyticsEnabled,
    ...(chatColor === undefined ? {} : { chatColor }),
  };
  return {
    id,
    email,
    name,
    pictureUrl: avatarUrl,
    avatarUrl,
    analyticsEnabled,
    ...(chatColor === undefined ? {} : { chatColor }),
    sessionToken,
    user,
  };
}

export function ensureLocalOwnerAccount(sqlitePath: string): LocalOwnerAccountRecord {
  const db = openLocalSqlite(sqlitePath);
  try {
    ensureLocalOwnerTable(db);
    const existing = db
      .prepare(
        `SELECT id, email, name, picture_url, avatar_url, chat_color, analytics_enabled, session_token
         FROM ${LOCAL_OWNER_ACCOUNT_TABLE}
         WHERE id = ? OR session_token = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(LOCAL_SQLITE_OWNER_ID, LOCAL_SQLITE_SESSION_TOKEN) as Record<string, unknown> | undefined;
    if (existing) {
      return rowToRecord(existing);
    }
    const now = new Date().toISOString();
    db.prepare(
      `INSERT OR REPLACE INTO ${LOCAL_OWNER_ACCOUNT_TABLE} (
        id, email, name, picture_url, avatar_url, chat_color, analytics_enabled, session_token, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      LOCAL_SQLITE_OWNER_ID,
      LOCAL_SQLITE_OWNER_EMAIL,
      LOCAL_SQLITE_OWNER_NAME,
      null,
      null,
      null,
      0,
      LOCAL_SQLITE_SESSION_TOKEN,
      now,
    );
    return {
      id: LOCAL_SQLITE_OWNER_ID,
      email: LOCAL_SQLITE_OWNER_EMAIL,
      name: LOCAL_SQLITE_OWNER_NAME,
      pictureUrl: null,
      avatarUrl: null,
      analyticsEnabled: false,
      sessionToken: LOCAL_SQLITE_SESSION_TOKEN,
      user: structuredClone(DEFAULT_LOCAL_SQLITE_USER),
    };
  } finally {
    db.close();
  }
}

export function updateLocalOwnerAccount(
  sqlitePath: string,
  patch: LocalOwnerProfilePatch,
): LocalOwnerAccountRecord {
  const current = ensureLocalOwnerAccount(sqlitePath);
  const nextName = patch.name !== undefined ? patch.name : current.name;
  const nextAvatar =
    patch.avatarUrl !== undefined
      ? patch.avatarUrl
      : patch.pictureUrl !== undefined
        ? patch.pictureUrl
        : current.avatarUrl;
  const nextAnalytics =
    patch.analyticsEnabled !== undefined ? Boolean(patch.analyticsEnabled) : current.analyticsEnabled;
  const nextChatColor = patch.chatColor !== undefined ? patch.chatColor : current.chatColor;
  const db = openLocalSqlite(sqlitePath);
  try {
    ensureLocalOwnerTable(db);
    db.prepare(
      `UPDATE ${LOCAL_OWNER_ACCOUNT_TABLE}
       SET name = ?,
           picture_url = ?,
           avatar_url = ?,
           chat_color = ?,
           analytics_enabled = ?,
           session_token = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      nextName,
      nextAvatar,
      nextAvatar,
      nextChatColor ?? null,
      nextAnalytics ? 1 : 0,
      LOCAL_SQLITE_SESSION_TOKEN,
      new Date().toISOString(),
      current.id,
    );
    const updated = db
      .prepare(
        `SELECT id, email, name, picture_url, avatar_url, chat_color, analytics_enabled, session_token
         FROM ${LOCAL_OWNER_ACCOUNT_TABLE}
         WHERE id = ?
         LIMIT 1`,
      )
      .get(current.id) as Record<string, unknown> | undefined;
    return updated
      ? rowToRecord(updated)
      : {
          ...current,
          name: nextName,
          pictureUrl: nextAvatar,
          avatarUrl: nextAvatar,
          analyticsEnabled: nextAnalytics,
          ...(nextChatColor === undefined ? {} : { chatColor: nextChatColor }),
          user: {
            id: current.id,
            email: current.email,
            name: nextName,
            avatarUrl: nextAvatar,
            analyticsEnabled: nextAnalytics,
            ...(nextChatColor === undefined ? {} : { chatColor: nextChatColor }),
          },
        };
  } finally {
    db.close();
  }
}

export function ensureAgentDataSqlitePragmas(databasePath: string): void {
  mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
  if (existsSync(databasePath)) {
    const check = new DatabaseSync(databasePath, { readOnly: true, timeout: 5_000 });
    try {
      const row = check.prepare("PRAGMA user_version").get();
      const version = row === undefined ? 0 : Number(row.user_version);
      if (version >= 1) return;
    } finally {
      check.close();
    }
  }
  const db = new DatabaseSync(databasePath, { timeout: 5_000 });
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
  } finally {
    db.close();
  }
  try {
    chmodSync(databasePath, 0o600);
  } catch {}
}
