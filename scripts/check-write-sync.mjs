import assert from "node:assert/strict";
import { fields, string } from "../build/services/protobuf.js";
import { decodeManualFlight, decodeUserFlight, departureDate, searchFlightUuid } from "../build/services/server-state.js";
import { FlightyApi } from "../build/services/flighty-api.js";
import { registerWriteTools } from "../build/tools/write.js";
import { registerFlightTools } from "../build/tools/flights.js";

// Synthetic wire fixtures; no credentials or personal flight records.
const vi = (n) => { const bytes = []; do { let byte = n % 128; n = Math.floor(n / 128); bytes.push(byte | (n ? 128 : 0)); } while (n); return Buffer.from(bytes); };
const str = (n, value) => { const b = Buffer.isBuffer(value) ? value : Buffer.from(value); return Buffer.concat([vi(n * 8 + 2), vi(b.length), b]); };
const num = (n, value) => Buffer.concat([vi(n * 8), vi(value)]);
const msg = (...parts) => Buffer.concat(parts);
const id = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const airline = "33333333-3333-4333-8333-333333333333";
const airport = (id, iata, tz) => msg(str(1, id), str(3, iata), str(5, tz));
const dep = airport("dep", "ORD", "America/Chicago");
const arr = airport("arr", "TPE", "Asia/Taipei");
const al = msg(str(1, airline), str(2, "Example Air"), str(3, "BR"));
const ts = str(1, num(1, Date.parse("2019-08-15T05:30:00Z") / 1000));
const flight = (uuid = id, embedded = true) => msg(str(1, uuid), str(16, "55"),
  str(2, msg(embedded ? str(1, dep) : str(11, "dep"), str(4, ts))),
  str(3, embedded ? str(1, arr) : str(13, "arr")),
  embedded ? str(4, al) : str(21, airline));
const saved = (deleted = false, owner = "owner") => msg(str(1, id), str(2, flight(id, false)), num(5, 1), str(9, owner),
  deleted ? str(13, num(1, 1795900000)) : Buffer.alloc(0));
const search = (...flights) => msg(str(1, second), str(2, msg(...flights.map((f) => str(1, f)))));

assert.equal(searchFlightUuid(search(flight()), airline, "55", "2019-08-15"), id, "ignore unrelated first UUID");
assert.equal(searchFlightUuid(search(flight()), airline, "55", "2019-08-14"), null, "use airport local date");
assert.equal(searchFlightUuid(search(flight()), airline, "55", "2019-08-15", { departure_airport: "LAX" }), null);
assert.equal(searchFlightUuid(search(flight()), second, "55", "2019-08-15"), null);
assert.throws(() => searchFlightUuid(search(flight(), flight(second)), airline, "55", "2019-08-15"), /Multiple/);
const wrongRoute = Buffer.from(flight().toString("hex").replace(Buffer.from("ORD").toString("hex"), Buffer.from("LAX").toString("hex")), "hex");
assert.equal(searchFlightUuid(search(wrongRoute, flight(second)), airline, "55", "2019-08-15", { departure_airport: "ORD" }), second, "inspect every flight in the response");
assert.throws(() => fields(Buffer.from([0x12, 0xff])), /Truncated/);
assert.throws(() => fields(Buffer.from([0x12, 0x03, 0x01])), /Malformed/);
const refs = { airports: new Map([["dep", dep], ["arr", arr]]), airlines: new Map([[airline, al]]) };
const decoded = decodeUserFlight(saved(), refs);
assert.equal(decoded.departure_airport_iata, "ORD");
assert.equal(decoded.airline_iata, "BR");
assert.equal(departureDate(decoded), "2019-08-15");
assert.ok(decodeUserFlight(saved(true), refs).deleted_at);
const manual = decodeManualFlight(msg(str(1, second), str(2, "owner"), num(4, 1), str(8, "55"),
  str(9, msg(str(6, "dep"), str(4, ts))), str(10, str(9, "arr")), str(20, airline)), refs);
assert.equal(manual.record_type, "manual");
assert.equal(manual.is_my_flight, true);
assert.equal(manual.departure_airport_iata, "ORD");
assert.equal(departureDate(manual), "2019-08-15");

const api = new FlightyApi();
api.getOwnerId = () => "owner";
let requests = 0;
const page = (next, more, ...entries) => msg(str(1, msg(str(1, next), num(2, more ? 1 : 0))), ...entries.map((e) => str(2, e)));
api.request = async () => {
  requests++;
  if (requests === 1) return page("https://api.flightyapp.com/page2", true, str(1, dep), str(1, arr), str(2, al));
  return page("https://api.flightyapp.com/page3", false, str(15, saved()));
};
assert.equal((await api.serverFlights()).length, 1, "follow reference-only pages before saved flights");
assert.equal(requests, 2, "terminal page can contain saved flights");
assert.equal((await api.serverFlights())[0].airline_iata, "BR");
assert.equal(requests, 2, "cache complete snapshot");
api.request = async () => page("https://api.flightyapp.com/page5", true, str(15, saved(true)));
await assert.rejects(api.serverFlights(true), /repeated/, "reject incomplete looping snapshots");
assert.equal((await api.serverFlights())[0].deleted_at, null, "failed refresh cannot corrupt snapshot");
const trackingApi = new FlightyApi();
trackingApi.serverFlights = async () => [{ ...decoded, is_my_flight: false }];
assert.equal((await trackingApi.verifyFlight(id, true)).verified, false, "followed flight is not a passenger flight");
assert.equal((await trackingApi.verifyFlight(id, true, "any")).verified, true);
assert.equal((await trackingApi.verifyFlight(id, false, "any")).verified, false, "removal must check followed membership too");
const safeApi = new FlightyApi();
await assert.rejects(safeApi.request("https://example.com/v1/sync/full"), /Untrusted/, "never forward sync credentials to another origin");
const switchingApi = new FlightyApi();
let currentOwner = "owner";
let releaseFirst;
const firstResponse = new Promise((resolve) => { releaseFirst = resolve; });
let switchRequests = 0;
switchingApi.getOwnerId = () => currentOwner;
switchingApi.request = async () => ++switchRequests === 1 ? firstResponse
  : page("https://api.flightyapp.com/done", false, str(1, dep), str(1, arr), str(2, al), str(15, saved(false, "other-owner")));
const firstAccount = switchingApi.serverFlights();
const changedAccount = assert.rejects(firstAccount, /account changed/);
currentOwner = "other-owner";
const secondAccount = switchingApi.serverFlights();
releaseFirst(page("https://api.flightyapp.com/done", false, str(1, dep), str(1, arr), str(2, al), str(15, saved())));
await changedAccount;
assert.equal((await secondAccount)[0].user_id, "other-owner", "account switch must not reuse another account's in-flight snapshot");

const registered = new Map();
const server = { registerTool: (name, config, handler) => registered.set(name, { config, handler }) };
let subscribes = 0, deletes = 0, present = false;
const fakeApi = {
  getOwnerId: () => "owner",
  searchFlight: async () => id,
  subscribeFlight: async () => { subscribes++; },
  deleteFlight: async () => { deletes++; },
  verifyFlight: async (_id, expected) => ({ verified: present === expected, flight: decoded }),
  serverFlights: async () => [decoded, { ...decoded, id: second, deleted_at: "2026-01-01T00:00:00Z" }],
};
const db = { getOwnerId: () => "owner", lookupAirlines: () => [{ id: airline, name: "Example Air", iata: "BR" }], listFlights: () => [] };
registerWriteTools(server, db, fakeApi);
registerFlightTools(server, db, fakeApi);
const add = registered.get("flighty_add_flight");
assert.equal(add.config.inputSchema.date.safeParse("2025-02-30").success, false);
let response = await add.handler({ flight_code: "BR55", date: "2019-08-15" });
assert.equal(response.isError, true, "HTTP success alone is not a verified addition");
assert.equal(JSON.parse(response.content[0].text).status, "verification_failed");
present = true;
response = await add.handler({ flight_code: "BR55", date: "2019-08-15" });
assert.equal(JSON.parse(response.content[0].text).status, "already_added");
assert.equal(subscribes, 1, "do not resubscribe already saved flights");
let followWrites = 0;
fakeApi.followFlight = async () => { followWrites++; };
const follow = registered.get("flighty_follow_flight");
response = await follow.handler({ flight_code: "BR55", date: "2019-08-15" });
assert.equal(JSON.parse(response.content[0].text).status, "already_saved");
assert.equal(followWrites, 0, "following must not demote an existing passenger flight");
present = false;
response = await follow.handler({ flight_code: "BR55", date: "2019-08-15" });
assert.equal(response.isError, true, "follow also needs read-back after an accepted write");
assert.equal(followWrites, 1);
const remove = registered.get("flighty_remove_flight");
fakeApi.verifyFlight = async () => ({ verified: false, flight: decoded });
assert.equal((await remove.handler({ flight_id: id })).isError, true, "deletion needs server read-back");
assert.equal(deletes, 1);
fakeApi.verifyFlight = async () => ({ verified: false, flight: null });
assert.equal((await remove.handler({ flight_id: id })).isError, true);
assert.equal(deletes, 1, "never delete unknown/local-only flight IDs");
const list = registered.get("flighty_list_flights");
response = await list.handler({ source: "server", year: 2019, limit: 50 });
const result = JSON.parse(response.content[0].text);
assert.equal(result.source, "flighty_server");
assert.equal(result.count, 1, "exclude server tombstones and filter by local departure year");
assert.equal(result.results[0].id, id);
assert.equal(list.config.inputSchema.source.parse(undefined), "local", "preserve offline defaults");
db.getOwnerId = () => "friend-owner";
assert.equal((await registered.get("flighty_sync_status").handler({})).isError, true, "do not compare different owners");
assert.equal(string(str(1, "ok"), 1), "ok");
console.error("Flighty wire parsing, pagination, cache isolation, live reads and write verification checks passed");
