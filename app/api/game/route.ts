import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { ensureGameSchema, getDb } from "@/db";
import {
  marketSnapshots,
  players,
  quarterDecisions,
  quarterResults,
  researchPurchases,
  roomCreationLimits,
  rooms,
} from "@/db/schema";
import {
  bestAlternative,
  buildMarketSnapshot,
  defaultDecision,
  districts,
  evaluateQuarter,
  firstQuarterOfYear,
  makeRoomCode,
  MAX_PLAYERS,
  normalizeMode,
  normalizeTeamColor,
  normalizeTeamEmoji,
  priceTiers,
  products,
  publicResearchData,
  STARTING_CASH,
  researchCost,
  researchOptions,
  TOTAL_QUARTERS,
  turnDurationForMode,
  validateDecision,
  type DistrictKey,
  type MarketSnapshot,
  type QuarterDecisionInput,
} from "@/lib/game";

export const dynamic = "force-dynamic";

type ActionPayload = {
  action?: string;
  roomCode?: string;
  hostToken?: string;
  playerToken?: string;
  instructorName?: string;
  mode?: string;
  nickname?: string;
  color?: string;
  emoji?: string;
  researchType?: string;
  autoSubmit?: boolean;
  includeHistory?: boolean;
  decision?: Partial<QuarterDecisionInput>;
  rationale?: string;
  predictedProfit?: number;
};

type RoomRow = typeof rooms.$inferSelect;
type PlayerDbRow = typeof players.$inferSelect;
type DecisionRow = typeof quarterDecisions.$inferSelect;
type ResultRow = typeof quarterResults.$inferSelect;

const TURN_DURATION_SECONDS = 5 * 60;
const MAX_BODY_BYTES = 20 * 1024;
const MAX_ROOM_CREATES_PER_HOUR = 8;
const MAX_ROOM_CREATES_PER_DAY = 40;
const ROOM_TTL_DAYS = 14;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 25;
const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

const RATE_LIMIT_WINDOW_MS = 60 * 1000;
// Attenzione: una classe intera esce da un solo IP (NAT scolastico). Con 11
// client in polling sono gia' ~130 richieste/minuto perfettamente legittime
// dallo stesso indirizzo. Le soglie stanno molto sopra quel valore: bloccare
// una lezione in corso costerebbe piu' di un abuso rallentato.
const RATE_LIMITS = {
  read: 360,
  write: 60,
  join: 20,
};
const RATE_BUCKET_LIMIT = 5000;

let lastCleanupAt = 0;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>) {
  return Response.json(data, {
    headers: { ...SECURITY_HEADERS, ...extraHeaders },
    status,
  });
}

function rateScopeFor(action?: string): keyof typeof RATE_LIMITS {
  if (action === "getState" || action === "getDebrief") return "read";
  if (action === "joinRoom") return "join";
  return "write";
}

// Rate limiting in memoria dell'isolate. Non c'e' un binding Rate Limiting
// disponibile (wrangler.json e' generato da vinext) e contare su D1
// significherebbe pagare una scrittura per richiesta, peggiorando proprio cio'
// che vogliamo difendere. E' best-effort — vive per isolate e si azzera
// all'eviction — ma ferma il caso realistico dello script che martella un
// singolo colo, a costo e latenza zero.
function enforceRateLimit(request: Request, scope: keyof typeof RATE_LIMITS) {
  const nowMs = Date.now();
  const key = `${scope}:${clientIp(request)}`;
  const bucket = rateBuckets.get(key);

  if (!bucket || bucket.resetAt <= nowMs) {
    if (rateBuckets.size >= RATE_BUCKET_LIMIT) pruneRateBuckets(nowMs);
    rateBuckets.set(key, { count: 1, resetAt: nowMs + RATE_LIMIT_WINDOW_MS });
    return null;
  }

  bucket.count += 1;
  if (bucket.count <= RATE_LIMITS[scope]) return null;

  const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - nowMs) / 1000));
  return json(
    { error: "Troppe richieste da questa connessione. Riprova tra poco." },
    429,
    { "Retry-After": String(retryAfter) }
  );
}

function pruneRateBuckets(nowMs: number) {
  for (const [key, bucket] of rateBuckets) {
    if (bucket.resetAt <= nowMs) rateBuckets.delete(key);
  }

  // Se la finestra corrente e' comunque piena (attacco distribuito) svuotiamo
  // tutto: perdere i conteggi e' preferibile a far crescere la mappa senza fine.
  if (rateBuckets.size >= RATE_BUCKET_LIMIT) rateBuckets.clear();
}

function normalizeCode(code?: string) {
  return (code ?? "").trim().toUpperCase();
}

// Caratteri di controllo, zero-width e override bidirezionali: senza questo
// filtro un nome squadra con un RTL-override scompagina il tabellone che il
// docente proietta in aula, e i caratteri invisibili rendono due squadre
// indistinguibili nella lista.
const INVISIBLE_CHARS =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

function cleanName(name?: string, fallback = "Instructor") {
  const cleaned = (name ?? "")
    .replace(INVISIBLE_CHARS, "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 28);
  return cleaned || fallback;
}

function id(prefix: string) {
  return `${prefix}_${crypto.randomUUID()}`;
}

// Seed del mercato: CSPRNG su 32 bit (~4,3 miliardi di valori) invece dei
// 900k di `Math.random()`, che erano enumerabili in meno di un secondo.
// Restare nell'ordine di 2^32 e non salire a 2^53 e' deliberato: `noise()` in
// lib/game.ts calcola `Math.sin(seed * 12.9898 + ...)` e con seed enormi la
// precisione in virgola mobile degraderebbe la qualita' del rumore.
function seed() {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}

// Errore atteso, con un messaggio pensato per essere letto da un docente o da
// una squadra. Tutto cio' che NON e' un GameError e' un bug: al client va un
// messaggio generico, i dettagli finiscono nei log (vedi `failure`).
class GameError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "GameError";
  }
}

// Risposta di errore per le eccezioni inattese: nessun dettaglio interno al
// client (i messaggi grezzi di D1/drizzle citavano nomi di tabella e la
// configurazione del binding), traccia completa nei log del Worker, e un
// requestId breve che il docente puo' riportare in una segnalazione.
function failure(error: unknown, context: string) {
  const requestId = crypto.randomUUID().slice(0, 8);
  console.error(`[${requestId}] ${context}`, error);

  return json(
    {
      error:
        "Si è verificato un errore imprevisto. Riprova tra qualche secondo; se il problema persiste segnala questo codice.",
      requestId,
    },
    500
  );
}

export async function GET(request: Request) {
  try {
    const limited = enforceRateLimit(request, "read");
    if (limited) return limited;

    await ensureGameSchema();

    const url = new URL(request.url);
    const roomCode = normalizeCode(url.searchParams.get("roomCode") ?? undefined);

    if (!roomCode) {
      return json({ error: "Serve il codice della stanza." }, 400);
    }

    if (url.searchParams.has("playerToken") || url.searchParams.has("hostToken")) {
      return json(
        { error: "Per sicurezza i token non si inviano piu nell'URL." },
        400
      );
    }

    return json(await getRoomState(roomCode));
  } catch (error) {
    if (error instanceof GameError) {
      return json({ error: error.message }, error.status);
    }

    return failure(error, "GET /api/game");
  }
}

export async function POST(request: Request) {
  let action = "unknown";

  try {
    const payload = await readActionPayload(request);
    action = payload.action ?? "unknown";

    const limited = enforceRateLimit(request, rateScopeFor(payload.action));
    if (limited) return limited;

    await ensureGameSchema();

    if (payload.action === "getState") {
      return json(
        await getRoomState(
          payload.roomCode,
          payload.playerToken,
          payload.hostToken,
          payload.includeHistory
        )
      );
    }

    if (payload.action === "createRoom") {
      const quota = await enforceRoomCreationLimit(request);
      if (quota.error) {
        return json({ error: quota.error }, 429);
      }

      await cleanupExpiredRooms();
      return json(await createRoom(payload.instructorName, payload.mode));
    }

    if (payload.action === "joinRoom") {
      return json(
        await joinRoom(
          payload.roomCode,
          payload.nickname,
          payload.color,
          payload.emoji
        )
      );
    }

    if (payload.action === "purchaseResearch") {
      return json(
        await purchaseResearch(
          payload.roomCode,
          payload.playerToken,
          payload.researchType
        )
      );
    }

    if (payload.action === "submitDecision") {
      return json(
        await submitDecision(
          payload.roomCode,
          payload.playerToken,
          payload.decision ?? {},
          payload.autoSubmit,
          payload.rationale,
          payload.predictedProfit
        )
      );
    }

    if (payload.action === "advanceQuarter") {
      return json(await advanceQuarter(payload.roomCode, payload.hostToken));
    }

    if (payload.action === "getDebrief") {
      return json(await getDebrief(payload.roomCode, payload.hostToken));
    }

    return json({ error: "Azione non riconosciuta." }, 400);
  } catch (error) {
    if (error instanceof GameError) {
      return json({ error: error.message }, error.status);
    }

    return failure(error, `POST /api/game (${action})`);
  }
}

export async function OPTIONS() {
  return new Response(null, {
    headers: { ...SECURITY_HEADERS, Allow: "GET, POST, OPTIONS" },
    status: 204,
  });
}

export async function DELETE() {
  return methodNotAllowed();
}

export async function PATCH() {
  return methodNotAllowed();
}

export async function PUT() {
  return methodNotAllowed();
}

function methodNotAllowed() {
  return json({ error: "Metodo non consentito." }, 405);
}

async function readActionPayload(request: Request): Promise<ActionPayload> {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    throw new GameError("La richiesta e troppo grande.", 413);
  }

  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new GameError("La richiesta e troppo grande.", 413);
  }

  if (!text.trim()) {
    throw new GameError("Richiesta JSON mancante.", 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GameError("JSON non valido.", 400);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new GameError("Richiesta non valida.", 400);
  }

  return normalizePayload(parsed as Record<string, unknown>);
}

// Il payload arrivava dal client con un semplice `as ActionPayload`: un cast,
// non un controllo. Un `roomCode` non-stringa finiva in `normalizeCode` e
// generava un 500 al posto di un 400. Qui i tipi vengono verificati davvero,
// senza aggiungere dipendenze: la validazione di gioco vera e propria
// (`validateDecision`, whitelist di colori/emoji/modalita') resta in lib/game.ts.
function normalizePayload(raw: Record<string, unknown>): ActionPayload {
  const decision = raw.decision;

  return {
    action: asString(raw.action, 40),
    roomCode: asString(raw.roomCode, 32),
    hostToken: asString(raw.hostToken, 80),
    playerToken: asString(raw.playerToken, 80),
    instructorName: asString(raw.instructorName, 120),
    mode: asString(raw.mode, 40),
    nickname: asString(raw.nickname, 120),
    color: asString(raw.color, 40),
    emoji: asString(raw.emoji, 16),
    researchType: asString(raw.researchType, 40),
    autoSubmit: raw.autoSubmit === true,
    includeHistory: raw.includeHistory === true,
    rationale: asString(raw.rationale, 1000),
    predictedProfit: asFiniteNumber(raw.predictedProfit),
    decision:
      decision && typeof decision === "object" && !Array.isArray(decision)
        ? normalizeDecisionInput(decision as Record<string, unknown>)
        : undefined,
  };
}

function normalizeDecisionInput(raw: Record<string, unknown>) {
  return {
    product: asString(raw.product, 40),
    priceTier: asString(raw.priceTier, 40),
    district: asString(raw.district, 40),
    googleBudget: asFiniteNumber(raw.googleBudget),
    metaBudget: asFiniteNumber(raw.metaBudget),
    influencerBudget: asFiniteNumber(raw.influencerBudget),
  } as Partial<QuarterDecisionInput>;
}

function asString(value: unknown, maxLength: number) {
  if (typeof value !== "string") return undefined;
  return value.slice(0, maxLength);
}

function asFiniteNumber(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value;
}

async function enforceRoomCreationLimit(request: Request) {
  const db = getDb();
  const ipHash = await clientHash(request);
  const nowDate = new Date();
  const hourStart = `${nowDate.toISOString().slice(0, 13)}:00:00.000Z`;
  const dayStart = `${nowDate.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const [existing] = await db
    .select()
    .from(roomCreationLimits)
    .where(eq(roomCreationLimits.ipHash, ipHash))
    .limit(1);

  const hourCount = existing?.hourStart === hourStart ? existing.hourCount : 0;
  const dayCount = existing?.dayStart === dayStart ? existing.dayCount : 0;

  if (hourCount >= MAX_ROOM_CREATES_PER_HOUR) {
    return {
      error:
        "Troppe stanze create da questa connessione. Riprova tra circa un'ora.",
    };
  }

  if (dayCount >= MAX_ROOM_CREATES_PER_DAY) {
    return {
      error:
        "Troppe stanze create oggi da questa connessione. Riprova domani.",
    };
  }

  const values = {
    ipHash,
    hourStart,
    hourCount: hourCount + 1,
    dayStart,
    dayCount: dayCount + 1,
    updatedAt: now(),
  };

  if (existing) {
    await db
      .update(roomCreationLimits)
      .set(values)
      .where(eq(roomCreationLimits.ipHash, ipHash));
  } else {
    try {
      await db.insert(roomCreationLimits).values(values);
    } catch (error) {
      // Due creazioni simultanee dalla stessa rete alla primissima stanza:
      // entrambe non trovano la riga e provano a inserirla. Perdere un
      // conteggio e' irrilevante, dare un 500 al professore no.
      if (!isUniqueViolation(error)) throw error;
      await db
        .update(roomCreationLimits)
        .set(values)
        .where(eq(roomCreationLimits.ipHash, ipHash));
    }
  }

  return {};
}

function clientIp(request: Request) {
  const forwardedFor = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  // `cf-connecting-ip` e' impostato da Cloudflare e non e' spoofabile: gli
  // altri header valgono solo come fallback in sviluppo locale.
  return (
    request.headers.get("cf-connecting-ip") ??
    forwardedFor ??
    request.headers.get("x-real-ip") ??
    "unknown"
  );
}

async function clientHash(request: Request) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(clientIp(request))
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function cleanupExpiredRooms() {
  const nowMs = Date.now();
  if (nowMs - lastCleanupAt < CLEANUP_INTERVAL_MS) return;
  lastCleanupAt = nowMs;

  const cutoff = new Date(nowMs - ROOM_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const db = getDb();

  // I contatori di rate limit non venivano mai cancellati e la tabella cresceva
  // senza limite: le finestre sono orarie e giornaliere, oltre due giorni le
  // righe sono solo zavorra.
  await db
    .delete(roomCreationLimits)
    .where(
      lt(
        roomCreationLimits.updatedAt,
        new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString()
      )
    );

  const expiredRooms = await db
    .select({ id: rooms.id })
    .from(rooms)
    .where(lt(rooms.updatedAt, cutoff))
    .limit(CLEANUP_BATCH_SIZE);
  const roomIds = expiredRooms.map((room) => room.id);

  if (roomIds.length === 0) return;

  await db.delete(quarterResults).where(inArray(quarterResults.roomId, roomIds));
  await db.delete(quarterDecisions).where(inArray(quarterDecisions.roomId, roomIds));
  await db
    .delete(researchPurchases)
    .where(inArray(researchPurchases.roomId, roomIds));
  await db.delete(marketSnapshots).where(inArray(marketSnapshots.roomId, roomIds));
  await db.delete(players).where(inArray(players.roomId, roomIds));
  await db.delete(rooms).where(inArray(rooms.id, roomIds));
}

// Codice libero, indipendente dal seed. Se dopo 5 tentativi tutti i codici
// estratti risultano occupati preferiamo fallire in modo esplicito piuttosto
// che inserire comunque violando `rooms_code_unique` (che darebbe un 500).
async function reserveRoomCode(db: ReturnType<typeof getDb>) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = makeRoomCode();
    const [existing] = await db
      .select({ id: rooms.id })
      .from(rooms)
      .where(eq(rooms.code, candidate))
      .limit(1);

    if (!existing) return candidate;
  }

  throw new GameError(
    "Non riesco a generare un codice stanza libero. Riprova tra qualche secondo.",
    503
  );
}

async function createRoom(instructorName?: string, mode?: string) {
  const db = getDb();
  const roomMode = normalizeMode(mode);
  const roomSeed = seed();
  const code = await reserveRoomCode(db);

  const roomId = id("room");
  const hostToken = id("host");

  await db.insert(rooms).values({
    id: roomId,
    code,
    hostName: cleanName(instructorName),
    hostToken,
    seed: roomSeed,
    mode: roomMode,
    turnDurationSeconds: turnDurationForMode(roomMode),
  });

  return {
    roomCode: code,
    hostToken,
    state: await getRoomState(code, undefined, hostToken, true),
  };
}

async function joinRoom(
  roomCode?: string,
  nickname?: string,
  color?: string,
  emoji?: string
) {
  const db = getDb();
  const room = await requireRoom(roomCode);
  const count = await db
    .select({ id: players.id })
    .from(players)
    .where(eq(players.roomId, room.id));

  if (count.length >= MAX_PLAYERS) {
    return { error: "Questa stanza ha già 10 squadre." };
  }

  if (room.status !== "lobby") {
    return { error: "La partita in questa stanza è già iniziata." };
  }

  const playerToken = id("player");
  const playerId = id("p");

  await db.insert(players).values({
    id: playerId,
    roomId: room.id,
    nickname: cleanName(nickname, "Player"),
    token: playerToken,
    color: normalizeTeamColor(color),
    emoji: normalizeTeamEmoji(emoji),
  });

  // Il conteggio qui sopra e' un check-then-insert: con richieste parallele si
  // superavano le 10 squadre. Ricontiamo dopo l'inserimento e, se siamo finiti
  // oltre il limite, ritiriamo la nostra riga invece di lasciare la stanza in
  // uno stato che il resto del codice non si aspetta.
  const after = await db
    .select({ id: players.id })
    .from(players)
    .where(eq(players.roomId, room.id))
    .orderBy(players.joinedAt);

  if (after.length > MAX_PLAYERS && after.slice(MAX_PLAYERS).some((row) => row.id === playerId)) {
    await db.delete(players).where(eq(players.id, playerId));
    return { error: "Questa stanza ha già 10 squadre." };
  }

  return {
    roomCode: room.code,
    playerToken,
    state: await getRoomState(room.code, playerToken, undefined, true),
  };
}

// Finestra del trimestre. Vive qui e non dentro `getRoomState` perche' la usano
// anche i controlli di scadenza lato server: se le due logiche divergessero, il
// client mostrerebbe un timer diverso da quello che il server fa rispettare.
function turnWindow(room: RoomRow) {
  const turnDurationSeconds = room.turnDurationSeconds ?? TURN_DURATION_SECONDS;
  const turnStartedAt = room.status === "active" ? room.updatedAt : null;
  const turnEndsAt = turnStartedAt
    ? new Date(new Date(turnStartedAt).getTime() + turnDurationSeconds * 1000).toISOString()
    : null;

  return { turnDurationSeconds, turnStartedAt, turnEndsAt };
}

// Il timer viveva solo nel browser: chi disattivava l'auto-invio continuava a
// decidere finche' il professore non avanzava. I 15 secondi di tolleranza
// coprono latenza e clock skew, cosi' una squadra con la connessione lenta non
// perde l'invio.
const TURN_GRACE_MS = 15 * 1000;

function turnExpired(room: RoomRow) {
  const { turnEndsAt } = turnWindow(room);
  if (!turnEndsAt) return false;
  return Date.now() > new Date(turnEndsAt).getTime() + TURN_GRACE_MS;
}

async function purchaseResearch(
  roomCode?: string,
  playerToken?: string,
  researchType?: string
) {
  const db = getDb();
  const room = await requireRoom(roomCode);
  const player = await requirePlayer(room.id, playerToken);
  const quarter = room.currentQuarter;
  const cost = researchCost(researchType ?? "");

  if (room.status !== "active" || quarter < 1 || quarter > TOTAL_QUARTERS) {
    return { error: "Le ricerche si comprano solo durante un trimestre attivo." };
  }

  if (turnExpired(room)) {
    return { error: TURN_EXPIRED_MESSAGE };
  }

  if (cost === null || !researchOptions.some((item) => item.key === researchType)) {
    return { error: "Scegli una ricerca valida." };
  }

  const submitted = await decisionForPlayer(room.id, player.id, quarter);
  if (submitted) {
    return { error: "Questa squadra ha già inviato le scelte per il trimestre." };
  }

  const purchases = await researchForPlayer(room.id, player.id, quarter);
  if (purchases.some((purchase) => purchase.type === researchType)) {
    return { state: await getRoomState(room.code, playerToken, undefined, true) };
  }

  const spent = purchases.reduce((sum, purchase) => sum + purchase.cost, 0);
  const cash = STARTING_CASH + player.cumulativeProfit;
  if (spent + cost > cash) {
    return { error: "La spesa in ricerche supera la cassa disponibile." };
  }

  try {
    await db.insert(researchPurchases).values({
      id: id("research"),
      roomId: room.id,
      playerId: player.id,
      quarter,
      type: researchType!,
      cost,
    });
  } catch (error) {
    // Acquisto identico gia' registrato da una richiesta parallela: l'indice
    // unique ha fatto il suo lavoro, per la squadra il risultato e' lo stesso.
    if (!isUniqueViolation(error)) throw error;
  }

  return { state: await getRoomState(room.code, playerToken, undefined, true) };
}

const TURN_EXPIRED_MESSAGE =
  "Il tempo per questo trimestre è scaduto: attendi che il professore avanzi.";

function isUniqueViolation(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
  return /UNIQUE constraint failed/i.test(`${message} ${cause}`);
}

async function submitDecision(
  roomCode?: string,
  playerToken?: string,
  payload?: Partial<QuarterDecisionInput>,
  autoSubmit = false,
  rationale?: string,
  predictedProfit?: number
) {
  const room = await requireRoom(roomCode);
  const player = await requirePlayer(room.id, playerToken);
  const quarter = room.currentQuarter;

  if (room.status !== "active" || quarter < 1 || quarter > TOTAL_QUARTERS) {
    return { error: "Le scelte si inviano solo durante un trimestre attivo." };
  }

  if (turnExpired(room)) {
    return { error: TURN_EXPIRED_MESSAGE };
  }

  const existing = await decisionForPlayer(room.id, player.id, quarter);
  if (existing) {
    return { error: "Questa squadra ha già inviato le scelte per il trimestre." };
  }

  const researchSpend = (await researchForPlayer(room.id, player.id, quarter)).reduce(
    (sum, purchase) => sum + purchase.cost,
    0
  );
  const cash = STARTING_CASH + player.cumulativeProfit;
  const lockedDistrict = await lockedDistrictForPlayer(room.id, player.id, quarter);
  const validated = validateDecision(payload ?? {}, researchSpend, cash, lockedDistrict);

  if ("error" in validated) {
    return { error: validated.error };
  }

  try {
    await insertDecision(
      room.id,
      player.id,
      quarter,
      validated.decision,
      researchSpend,
      // Il flag del client non fa piu' fede: una squadra poteva dichiarare
      // `false` e nascondere al professore di aver lasciato scadere il timer,
      // dato che il dato finisce nel debrief e nell'export CSV.
      autoSubmit || arrivedAfterDeadline(room),
      cleanRationale(rationale),
      cleanPredictedProfit(predictedProfit)
    );
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return { error: "Questa squadra ha già inviato le scelte per il trimestre." };
  }

  return { state: await getRoomState(room.code, playerToken, undefined, true) };
}

function arrivedAfterDeadline(room: RoomRow) {
  const { turnEndsAt } = turnWindow(room);
  if (!turnEndsAt) return false;
  return Date.now() > new Date(turnEndsAt).getTime();
}

// Strategia dichiarata dalla squadra prima dell'invio (predict-observe-explain):
// stringa breve, niente a capo eccessivi, tetto di lunghezza prudente.
function cleanRationale(value?: string): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim().slice(0, 240);
  return trimmed.length ? trimmed : null;
}

function cleanPredictedProfit(value?: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  // Limita a un intervallo plausibile per evitare valori assurdi salvati.
  return Math.round(Math.max(-1_000_000, Math.min(1_000_000, value)));
}

async function advanceQuarter(roomCode?: string, hostToken?: string) {
  const db = getDb();
  const room = await requireRoom(roomCode);

  if (room.hostToken !== hostToken) {
    return { error: "Solo il professore può far avanzare la partita." };
  }

  if (room.status === "complete") {
    return { state: await getRoomState(room.code, undefined, hostToken, true) };
  }

  if (room.status === "lobby") {
    const roomPlayers = await getRoomPlayers(room.id);
    if (roomPlayers.length < 1) {
      return { error: "Aggiungi almeno una squadra prima di iniziare." };
    }

    await ensureMarketSnapshot(room, 1);
    // Il vincolo su `status` evita che un secondo click faccia ripartire da
    // capo il timer del primo trimestre.
    await db
      .update(rooms)
      .set({ status: "active", currentQuarter: 1, updatedAt: now() })
      .where(and(eq(rooms.id, room.id), eq(rooms.status, "lobby")));

    return { state: await getRoomState(room.code, undefined, hostToken, true) };
  }

  const quarter = room.currentQuarter;
  if (quarter < 1 || quarter > TOTAL_QUARTERS) {
    return { error: "Questa stanza non è in un trimestre attivo." };
  }

  const nextQuarter = quarter + 1;
  const status = nextQuarter > TOTAL_QUARTERS ? "complete" : "active";

  // Lock ottimistico: solo la richiesta che riesce a spostare la stanza fuori
  // dal trimestre `quarter` lo chiude davvero. Prima era un check-then-compute
  // e due click ravvicinati del professore eseguivano `computeQuarter` due
  // volte, duplicando risultati e cassa di ogni squadra.
  const claimed = await db
    .update(rooms)
    .set({
      status,
      currentQuarter: status === "complete" ? TOTAL_QUARTERS : nextQuarter,
      updatedAt: now(),
    })
    .where(
      and(
        eq(rooms.id, room.id),
        eq(rooms.status, "active"),
        eq(rooms.currentQuarter, quarter)
      )
    );

  if (!changedRow(claimed)) {
    return { state: await getRoomState(room.code, undefined, hostToken, true) };
  }

  const existingResults = await db
    .select()
    .from(quarterResults)
    .where(and(eq(quarterResults.roomId, room.id), eq(quarterResults.quarter, quarter)))
    .limit(1);

  if (!existingResults[0]) {
    await computeQuarter(room, quarter);
  }

  if (status === "active") {
    await ensureMarketSnapshot(room, nextQuarter);
  }

  return { state: await getRoomState(room.code, undefined, hostToken, true) };
}

// D1 restituisce `meta.changes` sulle scritture. Se il campo mancasse (driver
// diverso o mock) preferiamo lasciar passare l'operazione: il vincolo unique su
// quarter_results resta come seconda linea di difesa.
function changedRow(result: unknown) {
  const changes = (result as { meta?: { changes?: number } } | undefined)?.meta?.changes;
  return typeof changes === "number" ? changes > 0 : true;
}

async function computeQuarter(room: RoomRow, quarter: number) {
  const db = getDb();
  const roomPlayers = await getRoomPlayers(room.id);
  const existingDecisions = await db
    .select()
    .from(quarterDecisions)
    .where(and(eq(quarterDecisions.roomId, room.id), eq(quarterDecisions.quarter, quarter)));
  const byPlayer = new Map(existingDecisions.map((decision) => [decision.playerId, decision]));

  for (const player of roomPlayers) {
    if (!byPlayer.has(player.id)) {
      const fallback = defaultDecision();
      const lockedDistrict = await lockedDistrictForPlayer(room.id, player.id, quarter);
      if (lockedDistrict) {
        fallback.district = lockedDistrict;
      }
      try {
        await insertDecision(room.id, player.id, quarter, fallback, 0, true);
      } catch (error) {
        // La squadra ha inviato le sue scelte proprio mentre calcolavamo il
        // fallback: la sua decisione vera vince, qui non c'e' niente da fare.
        if (!isUniqueViolation(error)) throw error;
      }
    }
  }

  const decisions = await db
    .select()
    .from(quarterDecisions)
    .where(and(eq(quarterDecisions.roomId, room.id), eq(quarterDecisions.quarter, quarter)));
  const decisionInputs = decisions.map(toDecisionInput);
  const market = await ensureMarketSnapshot(room, quarter);
  const playerById = new Map(roomPlayers.map((item) => [item.id, item]));
  // Una decisione orfana (riga `players` sparita per una pulizia parziale)
  // faceva esplodere l'intera chiusura del trimestre con un TypeError, e la
  // stanza restava bloccata per tutta la classe: meglio saltare quella squadra.
  const evaluated = decisions.flatMap((decision) => {
    const player = playerById.get(decision.playerId);
    if (!player) return [];

    const result = evaluateQuarter(
      player,
      toDecisionInput(decision),
      market,
      decisionInputs,
      decision.researchSpend
    );
    return [
      {
        decision,
        player,
        result: {
          ...result,
          drivers: {
            ...result.drivers,
            autoSubmitted: decision.autoSubmitted,
          },
        },
      },
    ];
  });
  const totalUnits = evaluated.reduce((sum, item) => sum + item.result.units, 0) || 1;

  for (const item of evaluated) {
    const marketShare = item.result.units / totalUnits;

    await db.insert(quarterResults).values({
      id: id("result"),
      roomId: room.id,
      playerId: item.decision.playerId,
      quarter,
      revenue: item.result.revenue,
      profit: item.result.profit,
      units: item.result.units,
      marketShare,
      satisfaction: item.result.satisfaction,
      data: JSON.stringify(item.result.drivers),
    });

    await db
      .update(players)
      .set({
        cumulativeRevenue: item.player.cumulativeRevenue + item.result.revenue,
        cumulativeProfit: item.player.cumulativeProfit + item.result.profit,
        cumulativeSatisfaction:
          item.player.cumulativeSatisfaction + item.result.satisfaction,
      })
      .where(eq(players.id, item.decision.playerId));
  }
}

async function getRoomState(
  roomCode?: string,
  playerToken?: string,
  hostToken?: string,
  includeHistory = false
) {
  const db = getDb();
  const room = await requireRoom(roomCode);
  const isHost = Boolean(hostToken && hostToken === room.hostToken);
  const roomPlayers = await getRoomPlayers(room.id);
  const player =
    playerToken === undefined ? null : await optionalPlayer(room.id, playerToken);
  const quarter = room.currentQuarter || 1;
  const market = await ensureMarketSnapshot(room, quarter);
  const allDecisions = await db
    .select()
    .from(quarterDecisions)
    .where(and(eq(quarterDecisions.roomId, room.id), eq(quarterDecisions.quarter, quarter)));
  const submittedPlayerIds = allDecisions.map((decision) => decision.playerId);
  const playerDecision = player
    ? allDecisions.find((decision) => decision.playerId === player.id) ?? null
    : null;
  const playerResearch =
    player && room.status === "active"
      ? await researchForPlayer(room.id, player.id, quarter)
      : [];
  const latestResults = await db
    .select()
    .from(quarterResults)
    .where(
      and(
        eq(quarterResults.roomId, room.id),
        eq(
          quarterResults.quarter,
          room.status === "complete" ? TOTAL_QUARTERS : Math.max(1, room.currentQuarter - 1)
        )
      )
    )
    .orderBy(desc(quarterResults.revenue));
  // Lo storico completo (fino a 10 squadre × 12 trimestri, ognuno con un blob
  // JSON) veniva riletto a ogni poll, cioe' ogni pochi secondi per ogni client,
  // anche quando non era cambiato nulla. Ora lo chiede il client solo quando il
  // trimestre cambia; il `limit` e' una rete di sicurezza.
  const allResults = includeHistory
    ? await db
        .select()
        .from(quarterResults)
        .where(eq(quarterResults.roomId, room.id))
        .orderBy(desc(quarterResults.quarter), desc(quarterResults.revenue))
        .limit(MAX_PLAYERS * TOTAL_QUARTERS)
    : null;
  const latestResultQuarter = latestResults[0]?.quarter ?? null;
  const latestDecisions = latestResultQuarter
    ? await db
        .select()
        .from(quarterDecisions)
        .where(
          and(
            eq(quarterDecisions.roomId, room.id),
            eq(quarterDecisions.quarter, latestResultQuarter)
          )
        )
    : [];
  const latestDecisionByPlayer = new Map(
    latestDecisions.map((decision) => [decision.playerId, decision])
  );
  const currentPlayerLatestResult = player
    ? latestResults.find((result) => result.playerId === player.id) ?? null
    : null;
  const competitorData = buildCompetitorData(
    roomPlayers,
    allDecisions,
    latestResults,
    latestDecisions
  );
  const lockedDistrict = player
    ? await lockedDistrictForPlayer(room.id, player.id, quarter)
    : null;
  const purchasedTypes = playerResearch.map((purchase) => purchase.type);
  const roomMode = normalizeMode(room.mode);
  const { turnDurationSeconds, turnStartedAt, turnEndsAt } = turnWindow(room);

  const currentPlayerLatestBreakdown =
    currentPlayerLatestResult && player && latestResultQuarter
      ? await buildLatestBreakdown(
          room,
          player,
          currentPlayerLatestResult,
          latestDecisionByPlayer.get(player.id) ?? null,
          latestDecisions,
          latestResultQuarter
        )
      : null;

  return {
    room: {
      code: room.code,
      hostName: room.hostName,
      status: room.status,
      mode: roomMode,
      currentQuarter: room.currentQuarter,
      totalQuarters: TOTAL_QUARTERS,
      startingCash: STARTING_CASH,
      turnStartedAt,
      turnEndsAt,
      turnDurationSeconds,
      serverNow: now(),
    },
    isHost,
    currentPlayer: player
      ? {
          id: player.id,
          nickname: player.nickname,
          color: normalizeTeamColor(player.color),
          emoji: normalizeTeamEmoji(player.emoji),
          cash: STARTING_CASH + player.cumulativeProfit,
        }
      : null,
    players: roomPlayers.map((item) => ({
      id: item.id,
      nickname: item.nickname,
      color: normalizeTeamColor(item.color),
      emoji: normalizeTeamEmoji(item.emoji),
      cash: STARTING_CASH + item.cumulativeProfit,
      cumulativeRevenue: item.cumulativeRevenue,
      cumulativeProfit: item.cumulativeProfit,
      averageSatisfaction:
        room.currentQuarter > 1
          ? item.cumulativeSatisfaction / Math.max(1, room.currentQuarter - 1)
          : 0,
    })),
    leaderboard: roomPlayers
      .map((item) => ({
        id: item.id,
        nickname: item.nickname,
        color: normalizeTeamColor(item.color),
        emoji: normalizeTeamEmoji(item.emoji),
        cash: STARTING_CASH + item.cumulativeProfit,
        cumulativeRevenue: item.cumulativeRevenue,
        cumulativeProfit: item.cumulativeProfit,
      }))
      .sort((a, b) => b.cash - a.cash),
    submittedPlayerIds,
    submittedCount: submittedPlayerIds.length,
    playerDecision,
    lockedDistrict,
    market: publicResearchData(
      market,
      isHost ? researchOptions.map((item) => item.key) : purchasedTypes,
      competitorData
    ),
    purchasedResearch: purchasedTypes,
    researchSpend: playerResearch.reduce((sum, item) => sum + item.cost, 0),
    latestResults: latestResults.map(resultView),
    latestPublicResults: latestResults
      .map((result) => publicResultView(result, roomPlayers))
      .sort((a, b) => b.units - a.units),
    currentPlayerLatestBreakdown,
    // `null` significa "storico non richiesto in questo poll": il client
    // conserva quello che ha gia'. Un array vuoto significa davvero "nessun
    // risultato", e i due casi non vanno confusi.
    allResults: allResults ? allResults.map(resultView) : null,
    options: {
      products,
      priceTiers,
      districts,
      researchOptions,
    },
  };
}

// Report di debrief (solo professore): aggrega l'intera traiettoria di ogni
// squadra (decisioni → risultati → ricerche) e ne ricava "lezioni chiave"
// rule-based, più una sintesi di classe. Tutto in sola lettura: i dati esistono
// già in D1. Le frasi delle lezioni sono in italiano; la sintesi è strutturata
// e viene composta lato client (che ha le etichette IT).
async function getDebrief(roomCode?: string, hostToken?: string) {
  const db = getDb();
  const room = await requireRoom(roomCode);
  if (room.hostToken !== hostToken) {
    return { error: "Solo il professore può vedere il debrief." };
  }

  const roomPlayers = await getRoomPlayers(room.id);
  const decisions = await db
    .select()
    .from(quarterDecisions)
    .where(eq(quarterDecisions.roomId, room.id));
  const results = await db
    .select()
    .from(quarterResults)
    .where(eq(quarterResults.roomId, room.id));
  const research = await db
    .select()
    .from(researchPurchases)
    .where(eq(researchPurchases.roomId, room.id));

  const euro = (value: number) => `${Math.round(value).toLocaleString("it-IT")} €`;

  const teams = roomPlayers.map((player) => {
    const playerDecisions = decisions
      .filter((row) => row.playerId === player.id)
      .sort((a, b) => a.quarter - b.quarter);
    const playerResearch = research.filter((row) => row.playerId === player.id);
    const resultByQuarter = new Map(
      results.filter((row) => row.playerId === player.id).map((row) => [row.quarter, row])
    );
    const researchByQuarter = new Map<number, string[]>();
    for (const purchase of playerResearch) {
      const list = researchByQuarter.get(purchase.quarter) ?? [];
      list.push(purchase.type);
      researchByQuarter.set(purchase.quarter, list);
    }

    const quarters = playerDecisions.map((decision) => {
      const result = resultByQuarter.get(decision.quarter);
      const drivers = result
        ? (JSON.parse(result.data) as Record<string, unknown>)
        : {};
      return {
        quarter: decision.quarter,
        product: decision.product,
        priceTier: decision.priceTier,
        district: decision.district,
        googleBudget: decision.googleBudget,
        metaBudget: decision.metaBudget,
        influencerBudget: decision.influencerBudget,
        research: researchByQuarter.get(decision.quarter) ?? [],
        autoSubmitted: decision.autoSubmitted,
        revenue: result?.revenue ?? null,
        profit: result?.profit ?? null,
        units: result?.units ?? null,
        marketShare: result?.marketShare ?? null,
        satisfaction: result?.satisfaction ?? null,
        crowding: numberFrom(drivers.crowding, 1),
      };
    });

    // --- Lezioni chiave (rule-based) -------------------------------------
    const lessons: string[] = [];
    const played = quarters.filter((item) => item.profit !== null);
    if (played.length) {
      const priceChanges = quarters
        .slice(1)
        .filter((item, index) => item.priceTier !== quarters[index].priceTier).length;
      const boughtSegments = playerResearch.some((p) => p.type === "segments");
      if (priceChanges >= 3 && !boughtSegments) {
        lessons.push(
          `Avete cambiato fascia di prezzo ${priceChanges} volte senza mai studiare le preferenze dei segmenti.`
        );
      }

      const avgCrowding =
        played.reduce((sum, item) => sum + item.crowding, 0) / played.length;
      if (avgCrowding < 0.9) {
        lessons.push(
          `Spesso nello stesso quartiere dei rivali (affollamento medio ${avgCrowding.toFixed(
            2
          )}): l'affollamento ha ridotto le vendite.`
        );
      }

      let concentrated = 0;
      let spending = 0;
      for (const item of quarters) {
        const total = item.googleBudget + item.metaBudget + item.influencerBudget;
        if (total > 0) {
          spending += 1;
          const top = Math.max(item.googleBudget, item.metaBudget, item.influencerBudget);
          if (top / total > 0.7) concentrated += 1;
        }
      }
      if (spending > 0 && concentrated / spending >= 0.6) {
        lessons.push(
          "Budget pubblicitario quasi sempre concentrato su un solo canale: attenzione ai rendimenti decrescenti."
        );
      }

      if (playerResearch.length === 0) {
        lessons.push(
          "Non avete mai comprato ricerche di mercato: molte decisioni prese al buio."
        );
      }

      const autoCount = quarters.filter((item) => item.autoSubmitted).length;
      if (autoCount > 0) {
        lessons.push(
          `${autoCount} ${
            autoCount === 1 ? "trimestre inviato" : "trimestri inviati"
          } automaticamente allo scadere del tempo.`
        );
      }

      const best = [...played].sort((a, b) => (b.profit ?? 0) - (a.profit ?? 0))[0];
      const worst = [...played].sort((a, b) => (a.profit ?? 0) - (b.profit ?? 0))[0];
      if (best && worst && best.quarter !== worst.quarter) {
        lessons.push(
          `Miglior trimestre: Q${best.quarter} (${euro(best.profit ?? 0)}); peggiore: Q${
            worst.quarter
          } (${euro(worst.profit ?? 0)}).`
        );
      }
    }

    return {
      playerId: player.id,
      nickname: player.nickname,
      color: normalizeTeamColor(player.color),
      emoji: normalizeTeamEmoji(player.emoji),
      finalCash: STARTING_CASH + player.cumulativeProfit,
      cumulativeProfit: player.cumulativeProfit,
      quarters,
      lessons: lessons.slice(0, 5),
    };
  });

  teams.sort((a, b) => b.finalCash - a.finalCash);

  // --- Sintesi di classe (dati strutturati, testo composto lato client) ---
  let bestResult: ResultRow | null = null;
  for (const result of results) {
    if (!bestResult || result.profit > bestResult.profit) bestResult = result;
  }
  const bestTeam = bestResult
    ? roomPlayers.find((p) => p.id === bestResult!.playerId)
    : null;

  const districtCounts = new Map<string, number>();
  for (const decision of decisions) {
    districtCounts.set(decision.district, (districtCounts.get(decision.district) ?? 0) + 1);
  }
  let mostCommonDistrictKey: string | null = null;
  let mostCommonDistrictCount = 0;
  for (const [key, count] of districtCounts) {
    if (count > mostCommonDistrictCount) {
      mostCommonDistrictCount = count;
      mostCommonDistrictKey = key;
    }
  }

  const teamsNoResearch = teams.filter((team) =>
    team.quarters.every((quarter) => quarter.research.length === 0)
  ).length;

  return {
    room: {
      code: room.code,
      status: room.status,
      currentQuarter: room.currentQuarter,
      totalQuarters: TOTAL_QUARTERS,
      mode: normalizeMode(room.mode),
    },
    teams,
    classSummary: {
      totalTeams: teams.length,
      winner: teams[0]
        ? {
            nickname: teams[0].nickname,
            emoji: teams[0].emoji,
            finalCash: teams[0].finalCash,
          }
        : null,
      bestQuarter:
        bestResult && bestTeam
          ? {
              nickname: bestTeam.nickname,
              quarter: bestResult.quarter,
              profit: bestResult.profit,
            }
          : null,
      mostCommonDistrictKey,
      teamsNoResearch,
    },
  };
}

async function requireRoom(roomCode?: string) {
  const db = getDb();
  const code = normalizeCode(roomCode);

  if (!code) {
    throw new GameError("Serve il codice della stanza.", 400);
  }

  const [room] = await db
    .select()
    .from(rooms)
    .where(eq(rooms.code, code))
    .limit(1);

  if (!room) {
    throw new GameError("Stanza non trovata.", 404);
  }

  return room;
}

async function requirePlayer(roomId: string, token?: string) {
  const player = await optionalPlayer(roomId, token);

  if (!player) {
    throw new GameError("Identificativo della squadra non valido.", 401);
  }

  return player;
}

async function optionalPlayer(roomId: string, token?: string) {
  if (!token) return null;
  const db = getDb();
  const [player] = await db
    .select()
    .from(players)
    .where(and(eq(players.roomId, roomId), eq(players.token, token)))
    .limit(1);
  return player ?? null;
}

async function getRoomPlayers(roomId: string) {
  return getDb()
    .select()
    .from(players)
    .where(eq(players.roomId, roomId));
}

async function decisionForPlayer(roomId: string, playerId: string, quarter: number) {
  const [decision] = await getDb()
    .select()
    .from(quarterDecisions)
    .where(
      and(
        eq(quarterDecisions.roomId, roomId),
        eq(quarterDecisions.playerId, playerId),
        eq(quarterDecisions.quarter, quarter)
      )
    )
    .limit(1);
  return decision ?? null;
}

// Location bloccata per l'anno in corso: in Q2–Q4 restituisce il quartiere
// scelto nel Q1 dello stesso anno (null in Q1, o se quel Q1 non ha decisioni —
// es. squadra entrata a metà anno: in quel caso la scelta corrente fa testo).
async function lockedDistrictForPlayer(
  roomId: string,
  playerId: string,
  quarter: number
): Promise<DistrictKey | null> {
  const quarterOfYear = ((quarter - 1) % 4) + 1;
  if (quarterOfYear === 1) return null;
  const q1Decision = await decisionForPlayer(roomId, playerId, firstQuarterOfYear(quarter));
  return (q1Decision?.district as DistrictKey | undefined) ?? null;
}

async function researchForPlayer(roomId: string, playerId: string, quarter: number) {
  return getDb()
    .select()
    .from(researchPurchases)
    .where(
      and(
        eq(researchPurchases.roomId, roomId),
        eq(researchPurchases.playerId, playerId),
        eq(researchPurchases.quarter, quarter)
      )
    );
}

async function ensureMarketSnapshot(room: RoomRow, quarter: number) {
  const db = getDb();
  const snapshotId = `${room.id}-${quarter}`;
  const [existing] = await db
    .select()
    .from(marketSnapshots)
    .where(eq(marketSnapshots.id, snapshotId))
    .limit(1);

  if (existing) {
    return JSON.parse(existing.data) as MarketSnapshot;
  }

  const snapshot = buildMarketSnapshot(room.seed, quarter);

  try {
    await db.insert(marketSnapshots).values({
      id: snapshotId,
      roomId: room.id,
      quarter,
      data: JSON.stringify(snapshot),
    });
  } catch (error) {
    // Al cambio di trimestre *tutti* i client della stanza chiamano questa
    // funzione nello stesso istante e prima il perdente della corsa riceveva un
    // 500 proprio nel momento di carico massimo. Lo snapshot e' deterministico
    // da seed + trimestre, quindi quello inserito dal vincitore e' identico a
    // questo: basta ignorare il conflitto.
    if (!isUniqueViolation(error)) throw error;
  }

  return snapshot;
}

async function insertDecision(
  roomId: string,
  playerId: string,
  quarter: number,
  decision: QuarterDecisionInput,
  researchSpend: number,
  autoSubmitted: boolean,
  rationale: string | null = null,
  predictedProfit: number | null = null
) {
  await getDb().insert(quarterDecisions).values({
    id: id("decision"),
    roomId,
    playerId,
    quarter,
    product: decision.product,
    priceTier: decision.priceTier,
    district: decision.district,
    googleBudget: decision.googleBudget,
    metaBudget: decision.metaBudget,
    influencerBudget: decision.influencerBudget,
    researchSpend,
    rationale,
    predictedProfit,
    autoSubmitted,
  });
}

function toDecisionInput(decision: DecisionRow): QuarterDecisionInput {
  return {
    product: decision.product as QuarterDecisionInput["product"],
    priceTier: decision.priceTier as QuarterDecisionInput["priceTier"],
    district: decision.district as QuarterDecisionInput["district"],
    googleBudget: decision.googleBudget,
    metaBudget: decision.metaBudget,
    influencerBudget: decision.influencerBudget,
  };
}

function resultView(result: ResultRow) {
  return {
    id: result.id,
    playerId: result.playerId,
    quarter: result.quarter,
    revenue: result.revenue,
    profit: result.profit,
    units: result.units,
    marketShare: result.marketShare,
    satisfaction: result.satisfaction,
    drivers: JSON.parse(result.data) as Record<string, unknown>,
  };
}

function publicResultView(result: ResultRow, roomPlayers: PlayerDbRow[]) {
  const player = roomPlayers.find((item) => item.id === result.playerId);

  return {
    playerId: result.playerId,
    nickname: player?.nickname ?? "Squadra",
    color: normalizeTeamColor(player?.color),
    emoji: normalizeTeamEmoji(player?.emoji),
    quarter: result.quarter,
    units: result.units,
    revenue: result.revenue,
    profit: result.profit,
    marketShare: result.marketShare,
    satisfaction: result.satisfaction,
  };
}

function breakdownView(result: ResultRow, decision: DecisionRow | null) {
  const drivers = JSON.parse(result.data) as Record<string, unknown>;
  const decisionInput = decision ? toDecisionInput(decision) : null;
  const price = decisionInput
    ? priceTiers.find((item) => item.key === decisionInput.priceTier)
    : null;
  const district = decisionInput
    ? districts.find((item) => item.key === decisionInput.district)
    : null;
  const unitPrice = numberFrom(
    drivers.unitPrice,
    price?.price ?? (result.units > 0 ? result.revenue / result.units : 0)
  );
  const rent = numberFrom(drivers.rent, district?.rent ?? 0);
  const adSpend = numberFrom(
    drivers.adSpend,
    decisionInput
      ? decisionInput.googleBudget +
          decisionInput.metaBudget +
          decisionInput.influencerBudget
      : 0
  );
  const researchSpend = numberFrom(drivers.researchSpend, decision?.researchSpend ?? 0);
  const fallbackProductCost = price
    ? result.units * price.price * (1 - price.margin)
    : Math.max(0, result.revenue - result.profit - rent - adSpend - researchSpend);
  const productCost = numberFrom(drivers.productCost, fallbackProductCost);
  const totalExpenses = numberFrom(
    drivers.totalExpenses,
    productCost + rent + adSpend + researchSpend
  );

  return {
    quarter: result.quarter,
    product: decisionInput?.product ?? null,
    priceTier: decisionInput?.priceTier ?? null,
    district: decisionInput?.district ?? null,
    unitPrice,
    units: result.units,
    revenue: result.revenue,
    productCost,
    rent,
    adSpend,
    researchSpend,
    totalExpenses,
    profit: result.profit,
    factors: {
      productFit: numberFrom(drivers.productFit, 0),
      priceFit: numberFrom(drivers.priceFit, 0),
      traffic: numberFrom(drivers.traffic, 0),
      adLift: numberFrom(drivers.adLift, 0),
      crowding: numberFrom(drivers.crowding, 0),
      autoSubmitted: Boolean(drivers.autoSubmitted),
    },
  };
}

// Estende il breakdown del proprio ultimo trimestre con due elementi didattici:
// il confronto previsto-vs-reale (predict-observe-explain) e il controfattuale
// "la mossa migliore". Async perché serve lo snapshot di mercato e l'eventuale
// vincolo di location di QUEL trimestre (non di quello corrente).
async function buildLatestBreakdown(
  room: RoomRow,
  player: PlayerDbRow,
  result: ResultRow,
  decision: DecisionRow | null,
  quarterDecisionsForQuarter: DecisionRow[],
  quarter: number
) {
  const base = breakdownView(result, decision);
  let alternative: {
    product: string;
    priceTier: string;
    district: string;
    profit: number;
    deltaProfit: number;
  } | null = null;

  if (decision) {
    const market = await ensureMarketSnapshot(room, quarter);
    const otherDecisions = quarterDecisionsForQuarter
      .filter((row) => row.playerId !== player.id)
      .map(toDecisionInput);
    const lockedDistrict = await lockedDistrictForPlayer(room.id, player.id, quarter);
    const best = bestAlternative(
      player,
      toDecisionInput(decision),
      market,
      otherDecisions,
      decision.researchSpend,
      result.profit,
      lockedDistrict
    );
    if (best) {
      alternative = {
        product: best.product,
        priceTier: best.priceTier,
        district: best.district,
        profit: best.profit,
        deltaProfit: best.deltaProfit,
      };
    }
  }

  return {
    ...base,
    prediction: {
      predictedProfit: decision?.predictedProfit ?? null,
      rationale: decision?.rationale ?? null,
      actualProfit: result.profit,
    },
    bestAlternative: alternative,
  };
}

function numberFrom(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function buildCompetitorData(
  roomPlayers: PlayerDbRow[],
  decisions: DecisionRow[],
  latestResults: ResultRow[],
  previousDecisions: DecisionRow[]
) {
  return roomPlayers.map((player) => {
    // Se il rivale non ha ancora inviato in questo trimestre, mostro la sua
    // posizione del trimestre precedente così il benchmark non è mai vuoto.
    const current = decisions.find((item) => item.playerId === player.id);
    const previous = previousDecisions.find((item) => item.playerId === player.id);
    const decision = current ?? previous;
    const result = latestResults.find((item) => item.playerId === player.id);
    const district = districts.find((item) => item.key === decision?.district);

    return {
      nickname: player.nickname,
      color: normalizeTeamColor(player.color),
      emoji: normalizeTeamEmoji(player.emoji),
      product: decision?.product ?? null,
      priceTier: decision?.priceTier ?? null,
      district: district?.label ?? null,
      districtKey: district?.key ?? null,
      revenue: result?.revenue ?? null,
      fromPreviousQuarter: !current && Boolean(previous),
    };
  });
}

function now() {
  return new Date().toISOString();
}
