import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

const GAME_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS rooms (
    id text PRIMARY KEY NOT NULL,
    code text NOT NULL,
    host_name text NOT NULL,
    host_token text NOT NULL,
    seed integer NOT NULL,
    status text DEFAULT 'lobby' NOT NULL,
    current_quarter integer DEFAULT 0 NOT NULL,
    created_at text DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at text DEFAULT CURRENT_TIMESTAMP NOT NULL
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS rooms_code_unique ON rooms (code)",
  "CREATE INDEX IF NOT EXISTS rooms_code_idx ON rooms (code)",
  `CREATE TABLE IF NOT EXISTS players (
    id text PRIMARY KEY NOT NULL,
    room_id text NOT NULL,
    nickname text NOT NULL,
    token text NOT NULL,
    cumulative_revenue real DEFAULT 0 NOT NULL,
    cumulative_profit real DEFAULT 0 NOT NULL,
    cumulative_satisfaction real DEFAULT 0 NOT NULL,
    joined_at text DEFAULT CURRENT_TIMESTAMP NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON UPDATE no action ON DELETE no action
  )`,
  "CREATE UNIQUE INDEX IF NOT EXISTS players_token_unique ON players (token)",
  "CREATE INDEX IF NOT EXISTS players_room_idx ON players (room_id)",
  "CREATE INDEX IF NOT EXISTS players_token_idx ON players (token)",
  `CREATE TABLE IF NOT EXISTS market_snapshots (
    id text PRIMARY KEY NOT NULL,
    room_id text NOT NULL,
    quarter integer NOT NULL,
    data text NOT NULL,
    created_at text DEFAULT CURRENT_TIMESTAMP NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON UPDATE no action ON DELETE no action
  )`,
  "CREATE INDEX IF NOT EXISTS market_room_quarter_idx ON market_snapshots (room_id, quarter)",
  `CREATE TABLE IF NOT EXISTS research_purchases (
    id text PRIMARY KEY NOT NULL,
    room_id text NOT NULL,
    player_id text NOT NULL,
    quarter integer NOT NULL,
    type text NOT NULL,
    cost integer NOT NULL,
    created_at text DEFAULT CURRENT_TIMESTAMP NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON UPDATE no action ON DELETE no action,
    FOREIGN KEY (player_id) REFERENCES players(id) ON UPDATE no action ON DELETE no action
  )`,
  "CREATE INDEX IF NOT EXISTS research_player_quarter_idx ON research_purchases (player_id, quarter)",
  `CREATE TABLE IF NOT EXISTS quarter_decisions (
    id text PRIMARY KEY NOT NULL,
    room_id text NOT NULL,
    player_id text NOT NULL,
    quarter integer NOT NULL,
    product text NOT NULL,
    price_tier text NOT NULL,
    district text NOT NULL,
    google_budget integer NOT NULL,
    meta_budget integer NOT NULL,
    influencer_budget integer NOT NULL,
    research_spend integer NOT NULL,
    auto_submitted integer DEFAULT 0 NOT NULL,
    submitted_at text DEFAULT CURRENT_TIMESTAMP NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON UPDATE no action ON DELETE no action,
    FOREIGN KEY (player_id) REFERENCES players(id) ON UPDATE no action ON DELETE no action
  )`,
  "CREATE INDEX IF NOT EXISTS decisions_room_quarter_idx ON quarter_decisions (room_id, quarter)",
  "CREATE INDEX IF NOT EXISTS decisions_player_quarter_idx ON quarter_decisions (player_id, quarter)",
  `CREATE TABLE IF NOT EXISTS quarter_results (
    id text PRIMARY KEY NOT NULL,
    room_id text NOT NULL,
    player_id text NOT NULL,
    quarter integer NOT NULL,
    revenue real NOT NULL,
    profit real NOT NULL,
    units integer NOT NULL,
    market_share real NOT NULL,
    satisfaction real NOT NULL,
    data text NOT NULL,
    created_at text DEFAULT CURRENT_TIMESTAMP NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON UPDATE no action ON DELETE no action,
    FOREIGN KEY (player_id) REFERENCES players(id) ON UPDATE no action ON DELETE no action
  )`,
  "CREATE INDEX IF NOT EXISTS results_room_quarter_idx ON quarter_results (room_id, quarter)",
  "CREATE INDEX IF NOT EXISTS results_player_quarter_idx ON quarter_results (player_id, quarter)",
  `CREATE TABLE IF NOT EXISTS room_creation_limits (
    ip_hash text PRIMARY KEY NOT NULL,
    hour_start text NOT NULL,
    hour_count integer DEFAULT 0 NOT NULL,
    day_start text NOT NULL,
    day_count integer DEFAULT 0 NOT NULL,
    updated_at text DEFAULT CURRENT_TIMESTAMP NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS room_creation_limits_updated_idx ON room_creation_limits (updated_at)",
];

let schemaReady: Promise<void> | undefined;

export function getD1() {
  if (!env.DB) {
    throw new Error(
      "Cloudflare D1 binding `DB` is unavailable. Set the `d1` field in .openai/hosting.json to `DB` or let your control plane inject the real binding values before using the database."
    );
  }

  return env.DB;
}

export async function ensureGameSchema() {
  const d1 = getD1();

  schemaReady ??= d1
    .batch(GAME_SCHEMA_STATEMENTS.map((statement) => d1.prepare(statement)))
    .then(() => undefined)
    .catch((error) => {
      schemaReady = undefined;
      throw error;
    });

  await schemaReady;
}

export function getDb() {
  return drizzle(getD1(), { schema });
}
