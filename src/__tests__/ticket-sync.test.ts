import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeTicketUpdate,ticketSync } from "../services/ticket-sync.js";
import { layout as f } from "../services/ticket-wire-layout.js";

const origin="https://api.flightyapp.com", ownerId="synthetic-user", id="00000000-0000-0000-0000-000000000001";
const x={id,flight:"synthetic-flight",pnr:"EXAMPL",seat:"10A"};
const enc=(...xs:Buffer[]) => Buffer.concat(xs);
function vi(n:number) { const out:number[]=[]; while(n>127){out.push(128|(n&127));n>>>=7;}out.push(n);return Buffer.from(out); }
const n=(tag:number,v:number) => enc(vi(tag*8),vi(v));
const b=(tag:number,v:Buffer) => enc(vi(tag*8+2),vi(v.length),v);
const s=(tag:number,v:string) => b(tag,Buffer.from(v));
const mem=(owner=ownerId, yes=true)=>b(2,b(15,enc(s(1,id),b(2,s(1,id)),n(5,yes?1:0),s(9,owner))));
const ticket=(pnr:string,seat:string,owner=ownerId)=>b(2,b(f.remoteTicket,enc(s(f.remote.flightID,id),s(f.remote.userID,owner),s(f.remote.pnr,pnr),s(f.remote.seat,seat))));
const page=(next:string,more:boolean, ...entries:Buffer[])=>enc(b(1,enc(s(1,next),more?n(2,1):Buffer.alloc(0))),...entries);
const cur=(n:number)=>origin+"/v1/sync/full?fixture="+n;
test("sends only the wanted action, then uses a separate empty request to verify",async()=>{
  const bodies:Buffer[]=[];
  const result=await ticketSync({origin,ownerId,targets:[x],edit:true,request:async(_,body)=>{
    bodies.push(body);
    return [
      page(cur(1),true),
      page(cur(2),false,mem(),ticket("OTHER1","1F","different-owner")),
      page(cur(3),false),
      page(cur(4),false,ticket(x.pnr,x.seat)),
    ][bodies.length-1];
  }});
  assert.equal(result.status,"updated_and_verified");
  assert.deepEqual(bodies.map(b=>Boolean(b.length)),[false,false,true,false]);
});
test("preserves an existing seat if only the locator was requested",async()=>{
  const calls:Buffer[]=[];
  const result=await ticketSync({origin,ownerId,targets:[{id,flight:x.flight,pnr:x.pnr}],edit:true,request:async(_,body)=>{
    calls.push(body);
    return [page(cur(1),false,mem(),ticket("",x.seat)),page(cur(2),false),page(cur(2),false,ticket(x.pnr,x.seat))][calls.length-1];
  }});
  assert.equal(result.status,"updated_and_verified");
  assert.ok(calls[1].includes(Buffer.from(x.seat)));
});
test("does not resend or report success if Flighty accepted but returned stale data",async()=>{
  let writes=0, calls=0;
  const result=await ticketSync({origin,ownerId,targets:[x],edit:true,request:async(_,body)=>{
    calls++; if(body.length) writes++;
    return page(cur(calls),false,mem());
  }});
  assert.equal(result.status,"write_not_confirmed"); assert.equal(writes,1);
});
test("a failed write transport gets read-back, not a second write",async()=>{
  let reads=0, writes=0;
  const result=await ticketSync({origin,ownerId,targets:[x],edit:true,request:async(_,body)=>{
    if(body.length){writes++;throw new Error("synthetic timeout");}
    reads++;
    return reads===1?page(cur(1),false,mem()):page(cur(2),false,ticket(x.pnr,x.seat));
  }});
  assert.equal(result.status,"updated_and_verified"); assert.equal(writes,1);
});
test("rejects conflicts, malformed cursor and a non-passenger before writing", async ()=>{
  for (const [fixture,error] of [
    [page(cur(1),false,mem(),ticket("OTHER1","2F")),/different reservation/],
    [page("https://invalid.example/v1/sync/full",false,mem()),/Unexpected Flighty/],
    [page(cur(1),false,mem(ownerId,false)),/not an active passenger/],
  ] as const) {
    await assert.rejects(ticketSync({origin,ownerId,targets:[x],edit:true,request:async(_,body)=>{
      assert.equal(body.length,0);return fixture;
    }}),error);
  }
});
test("fixture for the missing-seat case omits the optional seat field", ()=>{
  const body=encodeTicketUpdate([{id,pnr:x.pnr}],100,1);
  assert.deepEqual(body,b(1,enc(b(1,enc(n(1,100),n(2,1))),b(f.ticketInfoAction,enc(s(f.action.flightID,id),s(f.action.pnr,x.pnr))))));
});
