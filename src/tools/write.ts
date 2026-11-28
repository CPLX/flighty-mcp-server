import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { FlightyDatabase } from "../services/database.js";
import { FlightyApi, parseFlightCode } from "../services/flighty-api.js";
import { departureDate } from "../services/server-state.js";

type Airline = { id: string; name: string; iata: string };

async function findFlight(
  db: FlightyDatabase,
  api: FlightyApi,
  airlineIata: string,
  flightNumber: string,
  date: string,
  route: { departure_airport?: string; arrival_airport?: string } = {},
): Promise<{
  candidates: Airline[];
  match: { airline: Airline; serverUuid: string } | null;
}> {
  const candidates = db.lookupAirlines(airlineIata);
  for (const airline of candidates) {
    const serverUuid = await api.searchFlight(
      airline.id,
      flightNumber,
      date,
      route,
    );
    if (serverUuid) return { candidates, match: { airline, serverUuid } };
  }
  return { candidates, match: null };
}

function notFoundMessage(
  flightCode: string,
  date: string,
  candidates: Airline[]
): string {
  const airlineNames = candidates.map((candidate) => candidate.name).join(", ");
  return `No flight found for ${flightCode} on ${date} (tried ${airlineNames}). Check the flight number and date.`;
}

export function registerWriteTools(
  server: McpServer,
  db: FlightyDatabase,
  api: FlightyApi
): void {
  server.registerTool(
    "flighty_add_flight",
    {
      title: "Add Flight",
      description: `Add a flight to the user's Flighty account by flight code and local departure date. Validates the search result and reads saved membership back from Flighty's server. Device sync is reported separately and is not guaranteed.

The airline is detected from the flight code prefix (e.g. "DL" from "DL10"). The Flighty API provides full enrichment: gate assignments, weather, equipment, delay forecast, codeshare partners.

This tool calls the Flighty API — it requires the Flighty app to be installed and signed in.

Returns the server-side flight UUID and server verification. Use airport filters when a flight number has multiple segments on the same date.`,
      inputSchema: {
        flight_code: z
          .string()
          .describe(
            'Flight code, e.g. "DL10", "UA194", "BA930". The 2-character airline prefix is parsed automatically.'
          ),
        date: z
          .string()
          .date()
          .describe(
            'Departure date in YYYY-MM-DD format, e.g. "2026-04-15"'
          ),
        departure_airport: z.string().regex(/^[A-Za-z]{3}$/).optional().describe("Expected departure IATA code; resolves multi-segment flight numbers"),
        arrival_airport: z.string().regex(/^[A-Za-z]{3}$/).optional().describe("Expected arrival IATA code"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const { airlineIata, flightNumber } = parseFlightCode(
          params.flight_code
        );

        const { candidates, match } = await findFlight(db, api, airlineIata, flightNumber, params.date, params);
        if (!match) {
          return {
            content: [
              {
                type: "text",
                text: notFoundMessage(params.flight_code, params.date, candidates),
              },
            ],
            isError: true,
          };
        }

        const { airline, serverUuid } = match;
        const before = await api.verifyFlight(serverUuid, true);
        if (!before.verified) await api.subscribeFlight(serverUuid);
        const verification = before.verified ? before : await api.verifyFlight(serverUuid, true);
        const saved = verification.flight;
        const verified = verification.verified && !!saved && departureDate(saved) === params.date;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: verified ? (before.verified ? "already_added" : "added") : "verification_failed",
                  flight_code: params.flight_code,
                  date: params.date,
                  airline: airline.name,
                  server_flight_uuid: serverUuid,
                  verified_on_server: verified,
                  device_sync_verified: false,
                  saved_flight: saved,
                  message:
                    verified ? "Saved flight verified on Flighty's server. Device display and the Mac cache may lag."
                      : "Request completed but saved membership could not be verified. Do not assume the flight was added.",
                },
                null,
                2
              ),
            },
          ],
          isError: verified ? undefined : true,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error adding flight: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "flighty_follow_flight",
    {
      title: "Follow Flight",
      description: `Follow a flight without being a passenger — use this to track someone else's flight (e.g., a family member or friend). Saved server membership is verified separately from device display. It will appear in flighty_list_friend_flights results (with friend_name as null, since no Flighty friend connection is involved).

The airline is detected from the flight code prefix (e.g. "DL" from "DL10"). The Flighty API provides full enrichment: gate assignments, weather, equipment, delay forecast, codeshare partners.

This tool calls the Flighty API — it requires the Flighty app to be installed and signed in.

Returns the server-side flight UUID on success.`,
      inputSchema: {
        flight_code: z
          .string()
          .describe(
            'Flight code, e.g. "DL10", "UA194", "BA930". The 2-character airline prefix is parsed automatically.'
          ),
        date: z
          .string()
          .date()
          .describe(
            'Departure date in YYYY-MM-DD format, e.g. "2026-04-15"'
          ),
        departure_airport: z.string().regex(/^[A-Za-z]{3}$/).optional().describe("Expected departure IATA code"),
        arrival_airport: z.string().regex(/^[A-Za-z]{3}$/).optional().describe("Expected arrival IATA code"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const { airlineIata, flightNumber } = parseFlightCode(
          params.flight_code
        );

        const { candidates, match } = await findFlight(
          db,
          api,
          airlineIata,
          flightNumber,
          params.date,
          params,
        );

        if (!match) {
          return {
            content: [
              {
                type: "text",
                text: notFoundMessage(
                  params.flight_code,
                  params.date,
                  candidates
                ),
              },
            ],
            isError: true,
          };
        }

        const before = await api.verifyFlight(match.serverUuid, true, "any");
        if (!before.verified) await api.followFlight(match.serverUuid);
        const verification = before.verified ? before : await api.verifyFlight(match.serverUuid, true, "any");
        const verified = verification.verified && !!verification.flight && departureDate(verification.flight) === params.date;

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: verified ? (before.verified ? (verification.flight?.is_my_flight ? "already_saved" : "already_followed") : "followed") : "verification_failed",
                  verified_on_server: verified,
                  device_sync_verified: false,
                  flight_code: params.flight_code,
                  date: params.date,
                  airline: match.airline.name,
                  server_flight_uuid: match.serverUuid,
                  message:
                    verified ? "Flight saved on the server. Existing passenger membership is preserved; device display is not verified." : "Follow request completed but saved membership could not be verified.",
                },
                null,
                2
              ),
            },
          ],
          isError: verified ? undefined : true,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error following flight: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    "flighty_remove_flight",
    {
      title: "Remove Flight",
      description: `Remove a flight from the user's Flighty account and verify its absence on the server. Device sync is not guaranteed.

Provide the flight UUID (from flighty_list_flights or flighty_add_flight results). This is the server-side UUID, not the flight number.

WARNING: This permanently removes the flight from your Flighty account across all devices. This cannot be undone — you would need to re-add the flight.`,
      inputSchema: {
        flight_id: z
          .string()
          .uuid()
          .describe("The flight UUID to remove (from list_flights results)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const before = await api.verifyFlight(params.flight_id, false, "any");
        if (!before.flight) throw new Error("Flight is not in the server snapshot. No deletion sent; local-only manual flights require the native app.");
        if (before.flight.record_type === "manual") throw new Error("Manual-flight deletion requires the native app. No deletion sent.");
        if (!before.verified) await api.deleteFlight(params.flight_id);
        const verification = before.verified ? before : await api.verifyFlight(params.flight_id, false, "any");

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: verification.verified ? (before.verified ? "already_removed" : "removed") : "verification_failed",
                  flight_id: params.flight_id,
                  verified_on_server: verification.verified,
                  device_sync_verified: false,
                  server_deleted_at: verification.flight?.deleted_at ?? null,
                  message:
                    verification.verified ? "Flight is absent from your active server flights. Device display and the Mac cache may lag."
                      : "Deletion request completed but the flight is still active on the server. Do not assume it was removed.",
                },
                null,
                2
              ),
            },
          ],
          isError: verification.verified ? undefined : true,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Error removing flight: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
