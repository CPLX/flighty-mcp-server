import { fields, integer, message, string, timestamp } from "./protobuf.js";

export type ServerFlight = {
  record_type: "commercial" | "manual";
  id: string;
  flight_number: string;
  airline_iata: string;
  airline_name: string;
  departure_airport_iata: string;
  arrival_airport_iata: string;
  departure_timezone: string;
  departureScheduleGateOriginal: string | null;
  arrivalScheduleGateOriginal: string | null;
  is_cancelled: number;
  user_id: string;
  is_my_flight: boolean;
  is_archived: boolean;
  deleted_at: string | null;
  server_updated_at: string | null;
};

export type References = { airports: Map<string, Buffer>; airlines: Map<string, Buffer> };

export function decodeFlight(data: Buffer, references?: References) {
  const departure = message(data, 2, 1);
  const arrival = message(data, 3, 1);
  const airline = message(data, 4);
  const depReference = references?.airports.get(string(departure, 1) || string(data, 2, 11)) ?? Buffer.alloc(0);
  const arrReference = references?.airports.get(string(arrival, 1) || string(data, 3, 13)) ?? Buffer.alloc(0);
  const airlineReference = references?.airlines.get(string(airline, 1) || string(data, 21)) ?? Buffer.alloc(0);
  return {
    id: string(data, 1),
    flight_number: string(data, 16),
    airline_iata: string(airline, 3) || string(airlineReference, 3),
    airline_name: string(airline, 2) || string(airlineReference, 2),
    departure_airport_iata: string(departure, 3) || string(depReference, 3),
    arrival_airport_iata: string(arrival, 3) || string(arrReference, 3),
    departure_timezone: string(departure, 5) || string(depReference, 5),
    departureScheduleGateOriginal: timestamp(data, 2, 4, 1),
    arrivalScheduleGateOriginal: timestamp(data, 3, 7, 1),
    is_cancelled: integer(data, 5),
  };
}

export function decodeUserFlight(data: Buffer, references?: References): ServerFlight {
  const flight = decodeFlight(message(data, 2), references);
  const id = string(data, 1);
  if (!id || (flight.id && flight.id !== id)) throw new Error("Invalid server flight identity");
  return {
    ...flight,
    record_type: "commercial",
    id,
    user_id: string(data, 9),
    is_my_flight: integer(data, 5) === 1,
    is_archived: integer(data, 3) === 1,
    deleted_at: timestamp(data, 13),
    server_updated_at: timestamp(data, 12),
  };
}

export function decodeManualFlight(data: Buffer, references: References): ServerFlight {
  const dep = message(data, 9, 1);
  const arr = message(data, 10, 1);
  const airline = message(data, 11);
  const depReference = references.airports.get(string(dep, 1) || string(data, 9, 6)) ?? Buffer.alloc(0);
  const arrReference = references.airports.get(string(arr, 1) || string(data, 10, 9)) ?? Buffer.alloc(0);
  const alReference = references.airlines.get(string(airline, 1) || string(data, 20)) ?? Buffer.alloc(0);
  return {
    record_type: "manual", id: string(data, 1), user_id: string(data, 2),
    flight_number: string(data, 8),
    airline_iata: string(airline, 3) || string(alReference, 3),
    airline_name: string(airline, 2) || string(alReference, 2),
    departure_airport_iata: string(dep, 3) || string(depReference, 3),
    arrival_airport_iata: string(arr, 3) || string(arrReference, 3),
    departure_timezone: string(dep, 5) || string(depReference, 5),
    departureScheduleGateOriginal: timestamp(data, 9, 4, 1),
    arrivalScheduleGateOriginal: timestamp(data, 10, 6, 1),
    is_my_flight: integer(data, 4) === 1,
    is_archived: integer(data, 3) === 1,
    is_cancelled: integer(data, 19),
    deleted_at: timestamp(data, 17), server_updated_at: timestamp(data, 16),
  };
}

export function departureDate(flight: Pick<ServerFlight, "departureScheduleGateOriginal" | "departure_timezone">): string | null {
  if (!flight.departureScheduleGateOriginal || !flight.departure_timezone) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: flight.departure_timezone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(flight.departureScheduleGateOriginal));
  return ["year", "month", "day"].map((type) => parts.find((part) => part.type === type)!.value).join("-");
}

export function searchFlightUuid(
  data: Buffer,
  airlineUuid: string,
  flightNumber: string,
  date: string,
  route: { departure_airport?: string; arrival_airport?: string } = {},
): string | null {
  const candidates = fields(data).filter((field) => field.number === 2).flatMap((field) => {
    if (!Buffer.isBuffer(field.value)) throw new Error("Invalid search result");
    return fields(field.value).filter((candidate) => candidate.number === 1).map((candidate) => {
      if (!Buffer.isBuffer(candidate.value)) throw new Error("Invalid search flight");
      return candidate.value;
    });
  });
  const matches = candidates.flatMap((raw) => {
    const flight = decodeFlight(raw);
    const airlineMatches = string(raw, 4, 1) === airlineUuid && flight.flight_number === flightNumber;
    const codeshareMatches = fields(raw).some((field) => field.number === 6 && Buffer.isBuffer(field.value)
      && string(field.value, 1, 1) === airlineUuid && string(field.value, 2) === flightNumber);
    if ((!airlineMatches && !codeshareMatches) || departureDate(flight) !== date) return [];
    if (route.departure_airport && flight.departure_airport_iata !== route.departure_airport.toUpperCase()) return [];
    if (route.arrival_airport && flight.arrival_airport_iata !== route.arrival_airport.toUpperCase()) return [];
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(flight.id)) throw new Error("Invalid flight UUID");
    return [flight.id];
  });
  const unique = [...new Set(matches)];
  if (unique.length > 1) throw new Error("Multiple matching flights. Specify departure_airport and arrival_airport.");
  return unique[0] ?? null;
}
