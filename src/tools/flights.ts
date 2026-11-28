import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { FlightyDatabase } from "../services/database.js";
import type { FlightyApi } from "../services/flighty-api.js";
import { departureDate } from "../services/server-state.js";

export function registerFlightTools(
  server: McpServer,
  db: FlightyDatabase,
  api: FlightyApi,
): void {
  server.registerTool("flighty_sync_status", {
    title: "Check Flighty Server vs Mac Cache",
    description: "Compare authoritative saved server flights with the Mac cache. Identifies server-only additions, deleted flights still cached locally, and local-only entries that have not been proven synced. Does not verify an iPhone display.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async () => {
    if (db.getOwnerId() !== api.getOwnerId()) {
      return { isError: true, content: [{ type: "text", text: "The configured local flight owner differs from the signed-in server account. No cache comparison performed. Use source=local for friend-share or owner-override installs." }] };
    }
    const remote = await api.serverFlights(true);
    const active = remote.filter((flight) => flight.is_my_flight && !flight.deleted_at);
    const local = db.listFlights({ limit: 20_000 });
    const remoteById = new Map(remote.map((flight) => [flight.id, flight]));
    const activeIds = new Set(active.map((flight) => flight.id));
    const localIds = new Set(local.map((flight) => flight.id));
    const summary = (flight: { id: string; airline_iata: string; flight_number: string; departure_airport_iata: string; arrival_airport_iata: string; departureScheduleGateOriginal: string | null }) => ({
      id: flight.id, flight_code: flight.airline_iata + flight.flight_number,
      route: `${flight.departure_airport_iata} → ${flight.arrival_airport_iata}`,
      departure: flight.departureScheduleGateOriginal,
    });
    const localOnly = local.filter((flight) => !activeIds.has(flight.id));
    return { content: [{ type: "text", text: JSON.stringify({
      checked_at: new Date().toISOString(), server_active_flights: active.length, mac_cached_flights: local.length,
      server_only: active.filter((flight) => !localIds.has(flight.id)).map(summary),
      server_deleted_but_still_cached: localOnly.filter((flight) => remoteById.get(flight.id)?.deleted_at).map(summary),
      local_only_unverified: localOnly.filter((flight) => !remoteById.has(flight.id)).map(summary),
      note: "Only server membership is authoritative. Local-only manual records are not proof of device sync. This tool makes no changes to the app database.",
    }, null, 2) }] };
  });
  server.registerTool(
    "flighty_list_flights",
    {
      title: "List My Flights",
      description: `List the user's flights from the local Mac cache by default, preserving offline and owner-override behavior. Use source="server" to verify the signed-in account's saved membership independently of the cache; server results contain core flight fields. Local records do not prove server or iOS state.

Filtering:
- No filter: returns ALL flights (upcoming + past), sorted by departure date descending (most recent first)
- upcoming_only=true: only flights with future departures, sorted soonest first — the first result is the user's next flight
- year=2025: only flights from that year, sorted descending (matches the app's past-by-year view)

NOTE: upcoming_only only returns flights that have not yet departed. For the user's current travel context (in-progress flights, recently landed, about to depart), use flighty_current_flights instead.

All timestamps are UTC.`,
      inputSchema: {
        source: z.enum(["server", "local"]).default("local").describe("Local preserves detailed offline and owner-override behavior; server reads the signed-in account's saved membership"),
        upcoming_only: z
          .boolean()
          .default(false)
          .describe("Only return flights departing in the future (sorted soonest first)"),
        year: z
          .number()
          .int()
          .optional()
          .describe("Filter to a specific year (e.g. 2025). Shows past flights from that year, matching the Flighty app's year view."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .describe("Maximum number of flights to return"),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("Number of flights to skip for pagination"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      if (params.source === "server") {
        let flights = (await api.serverFlights(true)).filter((flight) => flight.is_my_flight && !flight.deleted_at);
        const now = Date.now();
        flights = flights.filter((flight) => params.upcoming_only
          ? !!flight.departureScheduleGateOriginal && Date.parse(flight.departureScheduleGateOriginal) >= now
          : !params.year || departureDate(flight)?.startsWith(`${params.year}-`));
        flights.sort((a, b) => (Date.parse(a.departureScheduleGateOriginal ?? "") || 0) - (Date.parse(b.departureScheduleGateOriginal ?? "") || 0));
        if (!params.upcoming_only) flights.reverse();
        const results = flights.slice(params.offset ?? 0, (params.offset ?? 0) + (params.limit ?? 50));
        return { content: [{ type: "text", text: JSON.stringify({
          source: "flighty_server", checked_at: new Date().toISOString(),
          note: "Authoritative saved server flights; timestamps are UTC, year uses departure airport local date. Local-only manual flights are absent. Device display is not verified. Use source=local for detailed Mac records.",
          total_matching: flights.length, count: results.length, results,
        }, null, 2) }] };
      }
      const flights = db.listFlights(params);
      const note = params.upcoming_only
        ? "Sorted soonest first. The first result is the next flight. All timestamps are UTC."
        : "Sorted most recent departure first. All timestamps are UTC.";
      const wrapped = {
        source: "mac_local_cache",
        warning: "Offline Mac cache. May omit saved server flights or include flights already deleted on the server. Does not verify iOS state.",
        note,
        count: flights.length,
        results: flights,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(wrapped, null, 2) }],
      };
    }
  );

  server.registerTool(
    "flighty_get_flight",
    {
      title: "Get Flight Details",
      description: `Get detailed information about a single specific flight from the Mac's local cache, which may be stale. Use flighty_list_flights with source="server" to verify saved membership. Look up by either internal flight ID (UUID) or by flight number (e.g. "UA194").

Provide exactly one of flight_id or flight_number. If flight_number is provided and the user has flown that route multiple times, returns only the MOST RECENT instance. To see all instances, use flighty_search_flights with the airline filter instead.

All timestamps are UTC. Returns a single flight object, or null if not found.`,
      inputSchema: {
        flight_id: z
          .string()
          .optional()
          .describe("Internal Flighty flight UUID"),
        flight_number: z
          .string()
          .optional()
          .describe(
            'Flight number, e.g. "UA194". Spaces, hyphens, and case are normalized.'
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      if (Boolean(params.flight_id) === Boolean(params.flight_number)) {
        return {
          content: [
            {
              type: "text",
              text: "Error: Provide exactly one of flight_id or flight_number.",
            },
          ],
          isError: true,
        };
      }
      const flight = db.getFlight(params);
      if (!flight) {
        return {
          content: [
            {
              type: "text",
              text: `No flight found. ${params.flight_number ? `Check the flight number format (e.g. 'UA194') or use flighty_search_flights to browse.` : "Check the flight ID."}`,
            },
          ],
        };
      }
      const wrapped = {
        source: "mac_local_cache",
        warning: "This cached detail does not verify current server membership or iOS sync.",
        note: "All timestamps are UTC.",
        result: flight,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(wrapped, null, 2) }],
      };
    }
  );

  server.registerTool(
    "flighty_search_flights",
    {
      title: "Search Flights",
      description: `Search the user's flight history by airline, departure/arrival airports, or date range. All filters are optional and combine with AND logic.

Results sorted by departure date descending (most recent first). All timestamps are UTC.

Airport filters match by IATA code (exact, case-insensitive) OR by city name (partial, case-insensitive). Airline filter matches by IATA code (exact) OR airline name (partial).`,
      inputSchema: {
        airline: z
          .string()
          .optional()
          .describe(
            'Airline IATA code (e.g. "UA") or partial name (e.g. "United")'
          ),
        departure_airport: z
          .string()
          .optional()
          .describe(
            'Departure airport IATA code (e.g. "SFO") or city (e.g. "San Francisco")'
          ),
        arrival_airport: z
          .string()
          .optional()
          .describe(
            'Arrival airport IATA code (e.g. "LHR") or city (e.g. "London")'
          ),
        after: z
          .string()
          .date()
          .optional()
          .describe(
            'Only flights departing on or after this date (e.g. "2025-01-01")'
          ),
        before: z
          .string()
          .date()
          .optional()
          .describe(
            'Only flights departing on or before this date (e.g. "2025-12-31")'
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .describe("Maximum results"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      const flights = db.searchFlights(params);
      const wrapped = {
        note: "Sorted most recent departure first. All timestamps are UTC.",
        count: flights.length,
        results: flights,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(wrapped, null, 2) }],
      };
    }
  );

  server.registerTool(
    "flighty_current_flights",
    {
      title: "Current Flights",
      description: `Get the user's current travel context — flights departing within 24 hours in either direction from now. This captures in-progress flights, flights about to depart, and recently landed flights.

Use this when the user asks about their current flight, current trip, what gate they arrive at, baggage claim, layovers, or anything related to active travel. Use flighty_list_flights with upcoming_only=true for future travel planning instead.

Sorted by departure time ascending (earliest first). All timestamps are UTC.`,
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const flights = db.currentFlights();
      const wrapped = {
        note: "Flights departing within ±24 hours of now, sorted earliest first. All timestamps are UTC.",
        count: flights.length,
        results: flights,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(wrapped, null, 2) }],
      };
    }
  );
}
