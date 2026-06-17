import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { env } from "../config/env.js";

const dbPath = path.resolve(env.DATABASE_PATH);
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

export const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

export function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS systems (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      code TEXT NOT NULL UNIQUE,
      base_url TEXT NOT NULL,
      login_url TEXT,
      login_type TEXT NOT NULL DEFAULT 'none',
      username_env TEXT,
      password_env TEXT,
      nav_root_selector TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS scan_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      system_id INTEGER NOT NULL,
      command_text TEXT,
      target_menu TEXT,
      status TEXT NOT NULL,
      error_message TEXT,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at TEXT,
      FOREIGN KEY (system_id) REFERENCES systems(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS menu_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      system_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      nav_path TEXT NOT NULL,
      url TEXT,
      route TEXT,
      selector TEXT,
      level INTEGER NOT NULL DEFAULT 1,
      confidence REAL NOT NULL DEFAULT 0.5,
      source TEXT NOT NULL DEFAULT 'heuristic',
      last_verified_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(system_id, nav_path),
      FOREIGN KEY (system_id) REFERENCES systems(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS menu_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      menu_record_id INTEGER NOT NULL,
      alias TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      confidence REAL NOT NULL DEFAULT 0.8,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(menu_record_id, alias),
      FOREIGN KEY (menu_record_id) REFERENCES menu_records(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS resolve_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      query TEXT NOT NULL,
      system_name TEXT,
      target_menu TEXT,
      matched_menu_id INTEGER,
      confidence REAL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (matched_menu_id) REFERENCES menu_records(id) ON DELETE SET NULL
    );
  `);

  addColumnIfMissing("menu_records", "parent_id", "INTEGER");
  addColumnIfMissing("menu_records", "parent_path", "TEXT");
  addColumnIfMissing("menu_records", "resolved_url", "TEXT");
  addColumnIfMissing("menu_records", "iframe_url", "TEXT");
  addColumnIfMissing("menu_records", "open_target", "TEXT");
  addColumnIfMissing("menu_records", "order_index", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("menu_records", "scan_run_id", "INTEGER");
  addColumnIfMissing("menu_records", "raw_payload", "TEXT");
  addColumnIfMissing("systems", "allowed_origins", "TEXT");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_menu_records_system_parent
      ON menu_records(system_id, parent_path, order_index);
    CREATE INDEX IF NOT EXISTS idx_menu_records_scan_run
      ON menu_records(scan_run_id);
  `);
}

function addColumnIfMissing(table: string, column: string, definition: string) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (rows.some((row) => row.name === column)) {
    return;
  }
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
