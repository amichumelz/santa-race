// Santa Race Live — Cloudflare Worker + Durable Object
// Static files come from ./public. Live race traffic goes over a WebSocket at /ws,
// to one Durable Object per room (?room=name, default "main").
import { DurableObject } from "cloudflare:workers";

const MAX_RACERS = 150;
const SUIT_COUNT = 9;

const cleanName = (v) =>
  String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 20);
const cleanC = (v) => {
  v = Number(v);
  return Number.isInteger(v) && v >= 0 && v < SUIT_COUNT ? v : 0;
};
const cleanId = (v) => String(v ?? "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
const DEFAULT_PRIZES = [
  "JBL speaker wireless",
  "Sony headphone wireless",
  "Ogawa neck massage",
  "Polaroid Instax",
  "Montigo bottle",
  "Ogawa U-shape travel pillow",
  "Air fryer",
];

// Same race maths as the page, so the server knows the winner too.
function rng(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function winnerIndex(race) {
  let best = -1, bf = 2;
  race.roster.forEach((r, i) => {
    const f = rng(race.seed + i * 7919)();
    if (f < bf) { bf = f; best = i; }
  });
  return best;
}
const winnerAt = (race) => race.startAt + race.dur * 1000;

const roomName = (v) =>
  String(v || "main").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40) || "main";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected a WebSocket upgrade", { status: 426 });
      }
      const id = env.RACE.idFromName(roomName(url.searchParams.get("room")));
      return env.RACE.get(id).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};

export class RaceRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = null; // { racers: {id: {name, c}}, race: {...} | null }
  }

  async load() {
    if (!this.state) {
      this.state = (await this.ctx.storage.get("s")) || { racers: {}, race: null };
      if (!Array.isArray(this.state.prizes)) {
        this.state.prizes = DEFAULT_PRIZES.map((name) => ({ name, winner: "" }));
      }
    }
    return this.state;
  }

  async save() {
    await this.ctx.storage.put("s", this.state);
  }

  async fetch() {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Hibernation API: the object can sleep while sockets stay open.
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id: null, host: false });
    return new Response(null, { status: 101, webSocket: client });
  }

  snapshot() {
    const racers = Object.entries(this.state.racers).map(([k, v]) => ({
      k,
      name: v.name,
      c: v.c,
    }));
    let race = null;
    const r = this.state.race;
    if (r) {
      // The prize stays secret until the envelope is opened.
      const { prizeIdx, ...pub } = r;
      race = {
        ...pub,
        hasPrize: prizeIdx != null,
        prize: r.opened && prizeIdx != null ? this.state.prizes[prizeIdx]?.name || null : null,
      };
    }
    const prizes = this.state.prizes.map((p) => ({ name: p.name, winner: p.winner }));
    return JSON.stringify({ t: "state", racers, race, prizes });
  }

  broadcast() {
    const msg = this.snapshot();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch (e) {}
    }
  }

  // Give the current race's prize to its winner (once the winner has crossed the line).
  award() {
    const st = this.state, r = st.race;
    if (!r || r.prizeIdx == null || r.awarded || Date.now() < winnerAt(r)) return false;
    const w = r.roster[winnerIndex(r)];
    const p = st.prizes[r.prizeIdx];
    if (w && p && !p.winner) p.winner = w.name;
    r.awarded = true;
    return true;
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 4000) return;
    let m;
    try {
      m = JSON.parse(raw);
    } catch (e) {
      return;
    }
    const st = await this.load();
    const att = ws.deserializeAttachment() || { id: null, host: false };
    const reply = (o) => ws.send(JSON.stringify(o));

    switch (m.t) {
      case "hello": {
        att.id = cleanId(m.id) || crypto.randomUUID();
        const key = this.env.HOST_KEY;
        att.host = !!key && typeof m.key === "string" && m.key === key;
        ws.serializeAttachment(att);
        reply({ t: "welcome", host: att.host, now: Date.now(), echo: m.ts });
        ws.send(this.snapshot());
        return;
      }
      case "ping":
        reply({ t: "pong", now: Date.now(), echo: m.ts });
        return;
      case "join": {
        if (!att.id) return;
        const name = cleanName(m.name);
        if (!name) return;
        if (!st.racers[att.id] && Object.keys(st.racers).length >= MAX_RACERS) {
          return reply({ t: "error", msg: "The race is full." });
        }
        st.racers[att.id] = { name, c: cleanC(m.c) };
        break;
      }
      case "open": {
        const r = st.race;
        if (!r || r.prizeIdx == null || r.opened) return;
        if (Date.now() < winnerAt(r)) return;
        const w = r.roster[winnerIndex(r)];
        if (!att.host && (!w || w.k !== att.id)) {
          return reply({ t: "error", msg: "Only the winner can open the envelope." });
        }
        this.award();
        r.opened = true;
        break;
      }
      case "leave":
        if (!att.id || !st.racers[att.id]) return;
        delete st.racers[att.id];
        break;
      default: {
        // Everything below is host-only.
        if (!att.host) return reply({ t: "error", msg: "Only the host can do that." });
        if (m.t === "add") {
          const name = cleanName(m.name);
          if (!name) return;
          if (Object.keys(st.racers).length >= MAX_RACERS) return reply({ t: "error", msg: "The race is full." });
          st.racers["m-" + crypto.randomUUID().slice(0, 8)] = {
            name,
            c: Math.floor(Math.random() * SUIT_COUNT),
          };
        } else if (m.t === "remove") {
          delete st.racers[cleanId(m.k)];
        } else if (m.t === "clear") {
          st.racers = {};
        } else if (m.t === "reset") {
          this.award();
          st.race = null;
        } else if (m.t === "prizes") {
          if (!Array.isArray(m.list)) return;
          const old = st.prizes;
          st.prizes = m.list
            .map((n) => String(n ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 80))
            .filter(Boolean)
            .slice(0, 40)
            .map((name) => ({ name, winner: old.find((p) => p.name === name)?.winner || "" }));
          if (st.race) st.race.prizeIdx = null;
        } else if (m.t === "prizereset") {
          st.prizes.forEach((p) => (p.winner = ""));
        } else if (m.t === "start") {
          const now = Date.now();
          const r = st.race;
          if (r && now < r.startAt + r.dur * 1000 * 1.2 + 1000) {
            return reply({ t: "error", msg: "A race is already running." });
          }
          this.award();
          const out = (r?.out || []).slice(0, 300);
          if (m.rm) out.push(cleanId(m.rm));
          const roster = Object.entries(st.racers)
            .filter(([k]) => !out.includes(k))
            .map(([k, v]) => ({ k, name: v.name, c: v.c }))
            .sort((a, b) => a.name.localeCompare(b.name));
          if (!roster.length) {
            return reply({ t: "error", msg: "No racers left. Press Clear race to bring everyone back." });
          }
          const dur = Math.min(60, Math.max(3, Number(m.dur) || 8));
          const seed = crypto.getRandomValues(new Int32Array(1))[0];
          const left = st.prizes.map((p, i) => (p.winner ? -1 : i)).filter((i) => i >= 0);
          const prizeIdx = left.length ? left[Math.floor(Math.random() * left.length)] : null;
          st.race = { startAt: now + 5000, dur, seed, roster, out, prizeIdx, opened: false, awarded: false };
        } else {
          return;
        }
      }
    }
    await this.save();
    this.broadcast();
  }

  async webSocketClose(ws, code) {
    try {
      ws.close(code, "bye");
    } catch (e) {}
  }
}
