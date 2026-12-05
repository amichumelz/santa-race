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
    return JSON.stringify({ t: "state", racers, race: this.state.race });
  }

  broadcast() {
    const msg = this.snapshot();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch (e) {}
    }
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
          st.race = null;
        } else if (m.t === "start") {
          const now = Date.now();
          const r = st.race;
          if (r && now < r.startAt + r.dur * 1000 * 1.2 + 1000) {
            return reply({ t: "error", msg: "A race is already running." });
          }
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
          st.race = { startAt: now + 5000, dur, seed, roster, out };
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
