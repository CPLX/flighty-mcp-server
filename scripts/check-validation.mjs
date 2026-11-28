import assert from "node:assert/strict";
import { registerFlightTools } from "../build/tools/flights.js";

const tools = new Map();
let lookups = 0;
registerFlightTools(
  { registerTool: (name, config, handler) => tools.set(name, { config, handler }) },
  { getFlight: () => { lookups++; return null; } },
);

const lookup = tools.get("flighty_get_flight");
for (const params of [{}, { flight_id: "id", flight_number: "AA1" }]) {
  assert.equal((await lookup.handler(params)).isError, true);
}
assert.equal(lookups, 0, "ambiguous requests must not query the database");
for (const params of [{ flight_id: "id" }, { flight_number: "AA1" }]) {
  assert.notEqual((await lookup.handler(params)).isError, true);
}
assert.equal(lookups, 2);

const search = tools.get("flighty_search_flights");
for (const field of ["after", "before"]) {
  const schema = search.config.inputSchema[field];
  for (const date of [undefined, "2024-02-29", "2026-10-02"]) {
    assert.equal(schema.safeParse(date).success, true);
  }
  for (const date of ["not-a-date", "2026-02-29", "2026-13-01", ""]) {
    assert.equal(schema.safeParse(date).success, false);
  }
}
console.error("Flighty input validation checks passed");
