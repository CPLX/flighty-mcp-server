// Flighty ticket metadata via the native sync request; no writes to app storage.
import { randomInt } from "node:crypto";
import { layout } from "./ticket-wire-layout.js";

type Field = { tag: number; wire: number; value: Buffer | bigint };
type Ticket = { pnr?: string; seat?: string; other: Map<number, Field> };
type Target = { id: string; pnr?: string; seat?: string; flight: unknown };
type Result = { reservations: Map<string, boolean>; tickets: Map<string, Ticket>; cursor: URL };
type Request = (url: URL, body: Buffer) => Promise<Buffer>;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const bad = () => new Error("Unrecognized Flighty ticket sync response.");
function readFields(data: Buffer): Field[] {
  let pos = 0;
  function readVarint() {
    let value = 0n;
    for (let i = 0n; i < 10n && pos < data.length; i++) {
      const b = data[pos++];
      if (i === 9n && b > 1) throw bad();
      value |= BigInt(b & 127) << (i * 7n);
      if (b < 128) return value;
    }
    throw bad();
  }
  const out: Field[] = [];
  while (pos < data.length) {
    const key = readVarint();
    if (key < 8n || key >= (1n << 32n)) throw bad();
    const tag = Number(key >> 3n), wire = Number(key & 7n);
    if (wire === 0) { out.push({tag, wire, value:readVarint()}); continue; }
    const size = wire === 2 ? readVarint() : wire === 1 ? 8n : wire === 5 ? 4n : -1n;
    if (size < 0n || size > BigInt(data.length - pos)) throw bad();
    const end = pos + Number(size);
    out.push({tag, wire, value:data.subarray(pos,end)});
    pos = end;
  }
  return out;
}
function optional(fields: Field[], tag: number, wire?: number) {
  const out = fields.filter(f => f.tag === tag);
  if (out.length > 1 || (out.length && wire !== undefined && out[0].wire !== wire)) throw bad();
  return out[0];
}
const asBytes = (f: Field) => { if (f.wire !== 2 || !Buffer.isBuffer(f.value)) throw bad(); return f.value; };
const child = (f: Field) => readFields(asBytes(f));
const string = (f: Field|undefined) => f ? utf8.decode(asBytes(f)) : undefined;

function int(v: number|bigint) {
  let n = BigInt(v);
  const out: number[] = [];
  while (n > 127n) { out.push(Number(n & 127n) | 128); n >>= 7n; }
  out.push(Number(n));
  return Buffer.from(out);
}
function bytes(tag: number, value: Buffer) { return Buffer.concat([int(tag*8+2),int(value.length),value]); }
function small(tag: number, value: number|bigint) { return Buffer.concat([int(tag*8),int(value)]); }
function word(tag:number, value:string) { return bytes(tag,Buffer.from(value,"utf-8")); }

function cursorUrl(raw: string, origin: string) {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Invalid Flighty sync continuation."); }
  if (url.origin !== origin || url.username || url.password || url.hash ||
      !/^\/v1\/sync\/(?:full|incremental)$/.test(url.pathname))
    throw new Error("Unexpected Flighty sync continuation.");
  return url;
}

function consume(data: Buffer, result: Result, wanted: Set<string>, owner: string, origin: string) {
  const outer=readFields(data);
  for (const entry of outer.filter(f=>f.tag===2)) {
    const fields=child(entry);
    // Each row in the envelope is a protobuf oneof. Only consume the relevant records.
    const membership=optional(fields,15,2);
    const ticket=optional(fields,layout.remoteTicket,2);
    if (membership && ticket) throw bad();
    if (membership) {
      const row=child(membership);
      const id=string(optional(row,1,2))?.toLowerCase();
      if (id && wanted.has(id) && string(optional(row,9,2))===owner) {
        const flight=optional(row,2,2);
        if (flight && string(optional(child(flight),1,2))?.toLowerCase()!==id) throw bad();
        result.reservations.set(id, optional(row,5,0)?.value===1n && !optional(row,13) && optional(row,3,0)?.value!==1n);
      }
    }
    if (ticket) {
      const fields=child(ticket), t=layout.remote;
      const id=string(optional(fields,t.flightID,2))?.toLowerCase();
      if (!id || !wanted.has(id) || string(optional(fields,t.userID,2))!==owner) continue;
      if (optional(fields,t.deleted,2)) { result.tickets.delete(id); continue; }
      const pnr=string(optional(fields,t.pnr,2))||undefined, seat=string(optional(fields,t.seat,2))||undefined;
      const other=new Map<number,Field>();
      for (const tag of [t.seatPosition,t.cabinClass,t.flightReason]) {
        const value=optional(fields,tag,0);
        if (value) other.set(tag,value);
      }
      result.tickets.set(id,{pnr,seat,other});
    }
  }
  const pagination=optional(outer,1,2);
  if (!pagination) throw bad();
  const fields=child(pagination);
  const next=string(optional(fields,1,2));
  if (!next) throw bad();
  result.cursor=cursorUrl(next,origin);
  return optional(fields,2,0)?.value===1n;
}

async function snapshot({origin, ownerId, wanted, request, initial}: {
  origin:string; ownerId:string; wanted:Set<string>; request:Request; initial?: Result;
}) {
  const result: Result=initial ? {reservations:new Map(initial.reservations),tickets:new Map(initial.tickets),cursor:initial.cursor} :
    {reservations:new Map(),tickets:new Map(),cursor:cursorUrl(origin+"/v1/sync/full?fast_flight_sync=true",origin)};
  const visited=new Set<string>();
  const deadline=Date.now()+35_000;
  for (let i=0;i<40&&Date.now()<deadline;i++) {
    if (visited.has(result.cursor.href)) throw new Error("Flighty sync repeated a cursor.");
    visited.add(result.cursor.href);
    const read=await request(result.cursor,Buffer.alloc(0));
    if (!consume(read,result,wanted,ownerId,origin)) return result;
  }
  throw new Error("Flighty sync did not return a complete snapshot.");
}

export function encodeTicketUpdate(records: { id:string; pnr?:string; seat?:string }[], seconds=Math.floor(Date.now()/1000), sequence=randomInt(1,999999990)) {
  const t=layout.action;
  return Buffer.concat(records.map(({id,pnr,seat},i) => {
    const time=Buffer.concat([small(1,seconds),small(2,sequence+i)]);
    const action=Buffer.concat([word(t.flightID,id),...(pnr!==undefined?[word(t.pnr,pnr)]:[]),...(seat!==undefined?[word(t.seat,seat)]:[])]);
    return bytes(1,Buffer.concat([bytes(1,time),bytes(layout.ticketInfoAction,action)]));
  }));
}

// Fill only missing values: if a ticket has unrelated metadata or a requested
// field conflicts, don't assume what omitting native fields does on the server.
export async function ticketSync({origin,ownerId,targets,edit,request}: {origin:string;ownerId:string;targets:Target[];edit:boolean;request:Request;}) {
  const wanted=new Set(targets.map(t=>t.id.toLowerCase()));
  if (targets.some(t=>!uuid.test(t.id)) || wanted.size!==targets.length || !ownerId) throw new Error("Invalid or duplicate Flighty ticket targets.");
  const before=await snapshot({origin,ownerId,wanted,request});
  if (targets.some(t=>before.reservations.get(t.id.toLowerCase())!==true)) throw new Error("At least one flight is not an active passenger flight on your Flighty account. No updates sent.");
  const get=(result:Result,t:Target) => result.tickets.get(t.id.toLowerCase());
  const summarize=(result:Result)=>targets.map(t=>{
    const ticket=get(result,t);
    return {flight:t.flight, reservation_code:ticket?.pnr || null, seat:ticket?.seat || null};
  });
  if (!edit) return {status:"server_read",tickets:summarize(before)};
  const changes=targets.flatMap(t=>{
    const old=get(before,t);
    if ((old?.pnr && t.pnr && old.pnr!==t.pnr) || (old?.seat && t.seat && old.seat!==t.seat))
      throw new Error("A Flighty ticket already has a different reservation code or seat. No updates sent.");
    const pnr=t.pnr??old?.pnr, seat=t.seat??old?.seat;
    if (pnr===old?.pnr && seat===old?.seat) return [];
    if (old?.other.size) throw new Error("A Flighty ticket has other metadata that this connector cannot safely preserve. No updates sent.");
    return [{id:t.id,pnr,seat}];
  });
  if (!changes.length) return {status:"already_verified",tickets:summarize(before)};
  let accepted=false;
  try {
    const body=encodeTicketUpdate(changes);
    const writeUrl=new URL(before.cursor.href);
    if (!writeUrl.searchParams.has("fast_flight_sync")) writeUrl.search += (writeUrl.search ? "&" : "?")+"fast_flight_sync=true";
    await request(writeUrl,body);
    accepted=true;
  } catch { /* The request may have reached Flighty. Only read back; never resend. */ }
  try {
    const after=await snapshot({origin,ownerId,wanted,request,initial:before});
    const changedById=new Map(changes.map(t=>[t.id.toLowerCase(),t]));
    const verified=targets.map(t=>{
      const expected=changedById.get(t.id.toLowerCase());
      const actual=get(after,t);
      const ok=after.reservations.get(t.id.toLowerCase())===true &&
        (expected ? ((actual?.pnr || undefined)===expected.pnr && (actual?.seat || undefined)===expected.seat) :
          ((!t.pnr || actual?.pnr===t.pnr) && (!t.seat || actual?.seat===t.seat)));
      return {flight:t.flight, verified:ok};
    });
    if (verified.every(t=>t.verified)) return {status:"updated_and_verified",tickets:summarize(after)};
    return {status:"write_not_confirmed", accepted, flights:verified, message:"Flighty server read-back did not confirm every edit. Read tickets again before retrying."};
  } catch {
    return {status:"write_not_confirmed", accepted, message:"Could not read the Flighty tickets back. Read tickets again before retrying."};
  }
}
