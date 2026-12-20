// A fake Home Assistant for tests: a real WebSocket server on loopback, on a random port, speaking the
// subset of Home Assistant's WebSocket API the connector uses (auth, subscribe_events, get_config,
// get_states, the registries, get_services, call_service). It lets a test run the connector's real
// start() and the real HaWsClient over a real socket, so the order of frames is the socket's, and lets
// several connector instances (several "processes") hold their own sockets to one home. All data that
// tests put in it is invented. Never reaches a real Home Assistant.

import { WebSocketServer, type WebSocket } from "ws";

export interface FakeState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
}

export interface FakeEvent {
  event_type: string;
  data: unknown;
}

interface Sub {
  id: number;
  eventType: string | undefined;
}

/** One connected client socket, as the fake sees it. */
export interface FakeClient {
  socket: WebSocket;
  subs: Sub[];
  /** Write the given frames to this client in ONE write (corked), so they arrive in one TCP read. */
  together(frames: unknown[]): void;
}

export interface FakeHome {
  /** The base URL to hand to the connector as `haUrl`. */
  url: string;
  states: FakeState[];
  registry: { entity_id: string; device_id: null; area_id: null; disabled_by?: string | null }[];
  coreState: string;
  /** Commands received, by type, over every socket. */
  asked: Record<string, number>;
  clients: FakeClient[];
  /**
   * Called for a get_states instead of answering at once: `answer` is the result frame for that client.
   * The hook decides what is written around it (for example events before and after, in one write).
   */
  onList?: (client: FakeClient, answer: unknown, home: FakeHome) => void;
  /** An event frame for one subscription, as Home Assistant writes it. */
  eventFrame(client: FakeClient, ev: FakeEvent): unknown | null;
  /** Send events to every subscribed client, in order, each in its own write. */
  emit(...events: FakeEvent[]): void;
  /** Close every client socket (a restart, or the network dropping them). */
  dropAll(): void;
  close(): Promise<void>;
}

/** Start a fake Home Assistant on 127.0.0.1 at a random port. */
export async function startFakeHome(init?: Partial<Pick<FakeHome, "states" | "registry" | "coreState">>): Promise<FakeHome> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const port = (wss.address() as { port: number }).port;

  const home: FakeHome = {
    url: `http://127.0.0.1:${port}`,
    states: init?.states ?? [],
    registry: init?.registry ?? [],
    coreState: init?.coreState ?? "RUNNING",
    asked: {},
    clients: [],
    eventFrame(client, ev) {
      const sub = client.subs.find((s) => s.eventType === undefined || s.eventType === ev.event_type);
      if (!sub) return null;
      return { id: sub.id, type: "event", event: { event_type: ev.event_type, data: ev.data, origin: "LOCAL" } };
    },
    emit(...events) {
      for (const c of home.clients) {
        for (const ev of events) {
          const f = home.eventFrame(c, ev);
          if (f) c.socket.send(JSON.stringify(f));
        }
      }
    },
    dropAll() {
      for (const c of home.clients) c.socket.terminate();
      home.clients = [];
    },
    async close() {
      home.dropAll();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };

  wss.on("connection", (socket) => {
    const client: FakeClient = {
      socket,
      subs: [],
      together(frames) {
        const raw = (socket as unknown as { _socket?: { cork(): void; uncork(): void } })._socket;
        raw?.cork();
        for (const f of frames) socket.send(JSON.stringify(f));
        raw?.uncork();
      },
    };
    let authed = false;
    socket.send(JSON.stringify({ type: "auth_required", ha_version: "2026.4.0" }));
    socket.on("message", (data) => {
      const msg = JSON.parse(String(data)) as { type: string; id?: number; access_token?: string; event_type?: string };
      if (msg.type === "auth") {
        if (!msg.access_token) {
          socket.send(JSON.stringify({ type: "auth_invalid", message: "invalid" }));
          return;
        }
        authed = true;
        home.clients.push(client);
        socket.send(JSON.stringify({ type: "auth_ok", ha_version: "2026.4.0" }));
        return;
      }
      if (!authed) return;
      home.asked[msg.type] = (home.asked[msg.type] ?? 0) + 1;
      const result = (r: unknown) => ({ id: msg.id, type: "result", success: true, result: r });
      switch (msg.type) {
        case "subscribe_events":
          client.subs.push({ id: msg.id as number, eventType: msg.event_type });
          socket.send(JSON.stringify(result(null)));
          return;
        case "get_config":
          socket.send(JSON.stringify(result({ state: home.coreState, version: "2026.4.0" })));
          return;
        case "get_states": {
          const answer = result(JSON.parse(JSON.stringify(home.states)));
          if (home.onList) home.onList(client, answer, home);
          else socket.send(JSON.stringify(answer));
          return;
        }
        case "config/entity_registry/list":
          socket.send(JSON.stringify(result(home.registry)));
          return;
        case "get_services":
          socket.send(JSON.stringify(result({})));
          return;
        case "call_service":
          socket.send(JSON.stringify(result({ context: { id: "01J0000000000000000000ACTN" } })));
          return;
        default:
          socket.send(JSON.stringify(result([])));
      }
    });
    socket.on("close", () => {
      home.clients = home.clients.filter((c) => c !== client);
    });
  });
  return home;
}
