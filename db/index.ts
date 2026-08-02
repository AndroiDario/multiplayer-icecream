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

// Migrazioni additive su tabelle che in produzione esistono già: i `CREATE TABLE
// IF NOT EXISTS` qui sopra non aggiungono colonne nuove. SQLite non supporta
// `ADD COLUMN IF NOT EXISTS`, quindi questi statement vanno eseguiti uno per uno
// fuori dal batch, ingoiando l'errore "duplicate column name" quando la colonna
// c'è già. Le colonne devono essere nullable o avere un default.
const GAME_SCHEMA_ALTERS = [
  "ALTER TABLE players ADD COLUMN color text",
  "ALTER TABLE players ADD COLUMN emoji text",
  "ALTER TABLE quarter_decisions ADD COLUMN rationale text",
  "ALTER TABLE quarter_decisions ADD COLUMN predicted_profit integer",
  "ALTER TABLE rooms ADD COLUMN mode text",
  "ALTER TABLE rooms ADD COLUMN turn_duration_seconds integer",
];

// Vincoli di unicita' aggiunti dopo il rilascio iniziale. In produzione le
// tabelle possono gia' contenere duplicati generati dalle race condition che
// questi indici servono proprio a impedire, quindi ogni CREATE UNIQUE INDEX e'
// preceduto da un dedup che tiene la riga piu' vecchia (MIN(rowid)): senza,
// la creazione dell'indice fallirebbe e lo schema non convergerebbe mai.
const GAME_SCHEMA_CONSTRAINTS = [
  {
    name: "decisions_player_quarter_unique",
    dedupe: `DELETE FROM quarter_decisions WHERE rowid NOT IN (
      SELECT MIN(rowid) FROM quarter_decisions GROUP BY player_id, quarter
    )`,
    create:
      "CREATE UNIQUE INDEX decisions_player_quarter_unique ON quarter_decisions (player_id, quarter)",
  },
  {
    name: "results_player_quarter_unique",
    dedupe: `DELETE FROM quarter_results WHERE rowid NOT IN (
      SELECT MIN(rowid) FROM quarter_results GROUP BY player_id, quarter
    )`,
    create:
      "CREATE UNIQUE INDEX results_player_quarter_unique ON quarter_results (player_id, quarter)",
  },
  {
    name: "research_player_quarter_type_unique",
    dedupe: `DELETE FROM research_purchases WHERE rowid NOT IN (
      SELECT MIN(rowid) FROM research_purchases GROUP BY player_id, quarter, type
    )`,
    create:
      "CREATE UNIQUE INDEX research_player_quarter_type_unique ON research_purchases (player_id, quarter, type)",
  },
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
    .then(() => runAdditiveMigrations(d1))
    .then(() => runConstraintMigrations(d1))
    .then(() => undefined)
    .catch((error) => {
      schemaReady = undefined;
      throw error;
    });

  await schemaReady;
}

async function runAdditiveMigrations(d1: ReturnType<typeof getD1>) {
  for (const statement of GAME_SCHEMA_ALTERS) {
    try {
      await d1.prepare(statement).run();
    } catch (error) {
      // La colonna esiste già: è il caso atteso a regime, lo ignoriamo.
      const message = error instanceof Error ? error.message : String(error);
      if (!/duplicate column name/i.test(message)) {
        throw error;
      }
    }
  }
}

async function runConstraintMigrations(d1: ReturnType<typeof getD1>) {
  const existing = await d1
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all<{ name: string }>();
  const present = new Set(existing.results?.map((row) => row.name) ?? []);

  for (const constraint of GAME_SCHEMA_CONSTRAINTS) {
    // Il dedup e' una scansione completa con GROUP BY: va eseguito solo la
    // prima volta, non a ogni cold start dell'isolate. Una volta creato,
    // l'indice stesso impedisce che si riformino duplicati.
    if (present.has(constraint.name)) continue;

    await d1.prepare(constraint.dedupe).run();
    await d1.prepare(constraint.create).run();
  }
}

export function getDb() {
  return drizzle(getD1(), { schema });
}
