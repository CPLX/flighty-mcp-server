import {
  AUTH_DB_PATH,
  MAIN_DB_PATH,
  FLIGHTY_API_BASE,
  FLIGHTY_USER_AGENT,
  FLIGHTY_BUILD_TOKEN,
} from "../constants.js";
import { readFlightyAuthToken, readJwtSubject } from "./auth-token.js";
import { readFlightySyncUrl } from "./sync-token.js";
import { fields, integer, message, string } from "./protobuf.js";
import { decodeManualFlight, decodeUserFlight, searchFlightUuid, type ServerFlight, type References } from "./server-state.js";

// --- Protobuf encoding helpers ---
// These construct tiny, well-understood protobuf messages without a library dependency.

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  while (value > 0x7f) {
    bytes.push(0x80 | (value & 0x7f));
    value >>>= 7;
  }
  bytes.push(value & 0x7f);
  return Buffer.from(bytes);
}

function encodeStringField(fieldNum: number, value: string): Buffer {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const data = Buffer.from(value, "utf-8");
  const len = encodeVarint(data.length);
  return Buffer.concat([tag, len, data]);
}

function encodeVarintField(fieldNum: number, value: number): Buffer {
  const tag = encodeVarint((fieldNum << 3) | 0);
  return Buffer.concat([tag, encodeVarint(value)]);
}

function encodeMessageField(fieldNum: number, data: Buffer): Buffer {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(data.length);
  return Buffer.concat([tag, len, data]);
}

// --- API Client ---

export class FlightyApi {
  private snapshot: Map<string, ServerFlight> | null = null;
  private snapshotOwner: string | null = null;
  private nextSyncUrl: string | null = null;
  private checkedAt = 0;
  private refreshing: { owner: string; promise: Promise<ServerFlight[]> } | null = null;
  private references: References = { airports: new Map(), airlines: new Map() };

  private getJwt(): string {
    // Re-read migrated credentials so a sign-in change cannot reuse an old JWT.
    const token = readFlightyAuthToken();
    if (!token) {
      throw new Error(
        `Could not read Flighty auth token from ${MAIN_DB_PATH} (Account.authToken) or ${AUTH_DB_PATH} (ZUSER.ZTOKEN). ` +
          "Is the Flighty app installed and logged in? If you just signed in, give the app a moment to persist the session."
      );
    }
    return token;
  }

  getOwnerId(): string {
    const owner = readJwtSubject(this.getJwt());
    if (!owner) throw new Error("Flighty token has no account identity");
    return owner;
  }

  private async request(url: string, body: Buffer = Buffer.alloc(0)): Promise<Buffer> {
    // Sync cursors are credentials. Never forward them to another origin or log
    // response bodies/URLs in errors. Redirects also must not receive the JWT.
    const target = new URL(url);
    if (target.origin !== FLIGHTY_API_BASE) throw new Error("Untrusted Flighty endpoint");
    const resp = await fetch(target, {
      method: "POST", headers: this.getHeaders(), body, redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) throw new Error(`Flighty request failed (${resp.status})`);
    return Buffer.from(await resp.arrayBuffer());
  }

  private getHeaders(): Record<string, string> {
    if (!FLIGHTY_BUILD_TOKEN) {
      throw new Error(
        "Could not read Flighty build token. Is the Flighty app installed at /Applications/Flighty.app?"
      );
    }
    return {
      Authorization: `Bearer ${this.getJwt()}`,
      "x-flighty-build-token": FLIGHTY_BUILD_TOKEN,
      "Content-Type": "application/x-protobuf",
      Accept: "application/x-protobuf",
      "user-agent": FLIGHTY_USER_AGENT,
      "x-flighty-locale": "en_US",
    };
  }

  /**
   * Search for a flight by airline UUID, flight number, and date.
   * Returns the server-side flight UUID, or null if not found.
   */
  async searchFlight(
    airlineUuid: string,
    flightNumber: string,
    date: string,
    route: { departure_airport?: string; arrival_airport?: string } = {},
  ): Promise<string | null> {
    // Build protobuf: { 1: { 1: airlineUuid, 2: flightNumber }, 3: date, 4: "FLIGHT_NUMBER" }
    const innerMsg = Buffer.concat([
      encodeStringField(1, airlineUuid),
      encodeStringField(2, flightNumber),
    ]);
    const body = Buffer.concat([
      encodeMessageField(1, innerMsg),
      encodeStringField(3, date),
      encodeStringField(4, "FLIGHT_NUMBER"),
    ]);

    const data = await this.request(`${FLIGHTY_API_BASE}/v1/search`, body);
    return searchFlightUuid(data, airlineUuid, flightNumber, date, route);
  }

  /**
   * Subscribe to a flight — adds it to the user's account and triggers cross-device sync.
   */
  async subscribeFlight(serverFlightUuid: string): Promise<void> {
    await this.request(`${FLIGHTY_API_BASE}/v1/flight/${encodeURIComponent(serverFlightUuid)}/subscribe?is_passenger=true&source`);
    this.checkedAt = 0;
  }

  async followFlight(serverFlightUuid: string): Promise<void> {
    await this.request(`${FLIGHTY_API_BASE}/v1/flight/${encodeURIComponent(serverFlightUuid)}/subscribe?is_passenger=false&source`);
    this.checkedAt = 0;
  }

  /**
   * Delete a flight from the user's account via sync/full.
   */
  async deleteFlight(flightUuid: string): Promise<void> {
    const syncUrl = this.readSyncTokenUrl();
    if (!syncUrl) {
      throw new Error(
        "Could not read Flighty sync token. Is the Flighty app installed?"
      );
    }

    // Build protobuf: { 1: { 1: { 1: timestamp, 2: seqId }, 11: { 1: flightUuid } } }
    const tsMsg = Buffer.concat([
      encodeVarintField(1, Math.floor(Date.now() / 1000)),
      encodeVarintField(2, Math.floor(Math.random() * 1000000000)),
    ]);
    const delMsg = encodeStringField(1, flightUuid);
    const entryMsg = Buffer.concat([
      encodeMessageField(1, tsMsg),
      encodeMessageField(11, delMsg),
    ]);
    const body = encodeMessageField(1, entryMsg);

    const url = syncUrl.includes("?")
      ? `${syncUrl}&fast_flight_sync=true`
      : `${syncUrl}?fast_flight_sync=true`;

    await this.request(url, body);
    this.checkedAt = 0;
  }

  /**
   * Preserve upstream's migration-aware cursor lookup: current database first,
   * with the legacy preference reader retained for older Flighty installs.
   */
  private readSyncTokenUrl(): string | null {
    return readFlightySyncUrl();
  }

  /** Server snapshots are paginated: the first pages contain only reference
   * data. Reading just the first response silently misses all saved flights.
   * Keep a private in-memory cursor; never advance the app's SQLite cursor. */
  async serverFlights(force = false): Promise<ServerFlight[]> {
    const owner = this.getOwnerId();
    if (this.refreshing) {
      const pending = this.refreshing;
      if (pending.owner === owner) return pending.promise;
      // Do not hand a new account the preceding account's in-flight response.
      // Wait before changing snapshot ownership, then resolve identity again.
      try { await pending.promise; } catch { /* a failed old-account read is discarded */ }
      return this.serverFlights(force);
    }
    if (this.snapshotOwner !== owner) {
      this.snapshot = null;
      this.nextSyncUrl = null;
      this.checkedAt = 0;
      this.references = { airports: new Map(), airlines: new Map() };
      this.snapshotOwner = owner;
    }
    if (!force && this.snapshot && Date.now() - this.checkedAt < 15_000) return [...this.snapshot.values()];
    const pending = { owner, promise: this.refreshServerFlights(owner) };
    this.refreshing = pending;
    try { return await pending.promise; } finally {
      if (this.refreshing === pending) this.refreshing = null;
    }
  }

  private async refreshServerFlights(owner: string): Promise<ServerFlight[]> {
    const snapshot = new Map(this.snapshot ?? []);
    const references = { airports: new Map(this.references.airports), airlines: new Map(this.references.airlines) };
    let url = this.nextSyncUrl ?? `${FLIGHTY_API_BASE}/v1/sync/full?fast_flight_sync=true`;
    const visited = new Set<string>();
    for (let page = 0; page < 40; page++) {
      if (visited.has(url)) throw new Error("Flighty sync pagination repeated a cursor");
      visited.add(url);
      const data = await this.request(url);
      const entries = fields(data).filter((field) => field.number === 2);
      for (const entry of entries) {
        if (!Buffer.isBuffer(entry.value)) throw new Error("Invalid Flighty sync entry");
        for (const field of fields(entry.value)) {
          if ((field.number === 1 || field.number === 2) && Buffer.isBuffer(field.value)) {
            const target = field.number === 1 ? references.airports : references.airlines;
            target.set(string(field.value, 1), field.value);
          }
          if (field.number === 15 || field.number === 23) {
            if (!Buffer.isBuffer(field.value)) throw new Error("Invalid saved flight");
            if (string(field.value, field.number === 15 ? 9 : 2) !== owner) continue;
            const flight = field.number === 15 ? decodeUserFlight(field.value, references) : decodeManualFlight(field.value, references);
            if (flight.user_id === owner) snapshot.set(flight.id, flight);
          }
        }
      }
      const pagination = message(data, 1);
      const next = string(pagination, 1);
      if (!next) throw new Error("Flighty sync response has no continuation cursor");
      // moreData=false ends this snapshot even when the final page contains
      // records. Waiting for an empty page loops forever during live updates.
      if (integer(pagination, 2) === 0) {
        if (this.getOwnerId() !== owner) throw new Error("Flighty account changed during sync; retry the read");
        this.snapshot = snapshot;
        this.references = references;
        this.nextSyncUrl = next;
        this.checkedAt = Date.now();
        return [...snapshot.values()];
      }
      url = next;
    }
    throw new Error("Flighty sync pagination exceeded its safety limit; no partial snapshot returned");
  }

  async verifyFlight(id: string, expectedPresent: boolean, membership: "passenger" | "any" = "passenger"): Promise<{ verified: boolean; flight: ServerFlight | null }> {
    const flights = await this.serverFlights(true);
    const flight = flights.find((flight) => flight.id === id) ?? null;
    const present = !!flight && !flight.deleted_at && (membership === "any" || flight.is_my_flight);
    return { verified: present === expectedPresent, flight };
  }
}

/**
 * Parse a flight code like "UA194" into { airlineIata: "UA", flightNumber: "194" }.
 */
export function parseFlightCode(flightCode: string): {
  airlineIata: string;
  flightNumber: string;
} {
  const code = flightCode.trim().toUpperCase().replace(/[-\s]/g, "");
  const m = code.match(/^([A-Z]{2}|\d[A-Z]|[A-Z]\d)(\d+)$/);
  if (!m) {
    throw new Error(
      `Invalid flight code '${flightCode}'. Expected format like 'UA194' or 'BA930'.`
    );
  }
  return { airlineIata: m[1], flightNumber: m[2] };
}
