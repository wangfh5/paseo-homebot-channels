import type { ConnectorStatus } from "../../shared/contract";
import { PERMANENT, SlackError, call, plainError } from "./api";

const HELLO_MS = 10_000;
/** The WHATWG WebSocket hides pings, so a half-open socket is replaced every 15 minutes. */
const ROTATE_MS = 15 * 60_000;
const TICK_MS = 15_000;
const SPLIT_WARNING = "Another computer is also connected to this Slack app, so messages are being split between them";

type Payload = Record<string, unknown>;

/**
 * One Socket Mode connection: open, ack, rotate (new socket first, then close the old one), reconnect with
 * backoff, and stop for good on a permanent error. Events reach `onEvent` after the ack.
 */
export class SlackSocket {
  status: ConnectorStatus = { state: "off" };
  private current: WebSocket | null = null;
  private readonly sockets = new Set<WebSocket>();
  private stopped = true;
  private connecting = false;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private rotateTimer: ReturnType<typeof setTimeout> | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly appToken: string,
    private readonly onEvent: (payload: Payload) => void,
    private readonly onFatal: (detail: string) => void,
  ) {}

  start() {
    this.stopped = false;
    this.status = { state: "connecting" };
    let last = Date.now();
    // A tick that fires far too late means the machine slept: the socket is likely dead.
    this.ticker = setInterval(() => {
      const late = Date.now() - last > 4 * TICK_MS;
      last = Date.now();
      if (late) void this.connect();
    }, TICK_MS);
    void this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.rotateTimer);
    clearInterval(this.ticker);
    for (const ws of this.sockets) ws.close();
    this.sockets.clear();
    this.current = null;
    if (this.status.state !== "error") this.status = { state: "off" };
  }

  private fail(detail: string) {
    this.stop();
    this.status = { state: "error", detail };
    this.onFatal(detail);
  }

  private retry(detail?: string) {
    if (this.stopped || this.retryTimer) return;
    const delay = Math.min(60, 2 ** this.attempt++) * 1000 * (1 + Math.random() * 0.3);
    this.status = { ...this.status, state: this.current ? "on" : "connecting", ...(detail ? { detail } : {}) };
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.connect();
    }, delay);
  }

  /** Opens a socket and, after its hello, retires the previous one. Also used for rotation. */
  private async connect() {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    try {
      const { url } = await call(this.appToken, "apps.connections.open");
      const { ws, warning } = await this.open(String(url));
      if (this.stopped) return void ws.close();
      const old = this.current;
      this.current = ws;
      old?.close();
      this.attempt = 0;
      this.status = { state: "on", ...(warning ? { warning } : {}) };
      if (warning) console.log("[channels:slack]", warning);
      clearTimeout(this.rotateTimer);
      this.rotateTimer = setTimeout(() => void this.connect(), ROTATE_MS);
    } catch (error) {
      if (error instanceof SlackError && PERMANENT.has(error.code)) return this.fail(plainError(error, "app"));
      console.log("[channels:slack] connect failed:", error instanceof Error ? error.message : String(error));
      this.retry(plainError(error, "app"));
    } finally {
      this.connecting = false;
    }
  }

  private open(url: string) {
    return new Promise<{ ws: WebSocket; warning?: string }>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.sockets.add(ws);
      let greeted = false;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("no hello from Slack within 10 s"));
      }, HELLO_MS);
      ws.onmessage = (event) => {
        let msg: Payload;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (typeof msg.envelope_id === "string") ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
        if (msg.type === "hello") {
          greeted = true;
          clearTimeout(timer);
          // Our own other sockets (the one being rotated out) count too.
          const split = Number(msg.num_connections ?? 1) > this.sockets.size;
          resolve({ ws, ...(split ? { warning: SPLIT_WARNING } : {}) });
        } else if (msg.type === "disconnect") {
          if (msg.reason === "link_disabled") this.fail("Socket Mode was turned off for this app");
          else if (ws === this.current) void this.connect();
        } else if (msg.type === "events_api" && msg.payload && typeof msg.payload === "object") {
          this.onEvent(msg.payload as Payload);
        }
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        clearTimeout(timer);
        this.sockets.delete(ws);
        if (!greeted) return reject(new Error("Slack closed the socket before hello"));
        if (ws !== this.current || this.stopped) return;
        this.current = null;
        this.retry();
      };
    });
  }
}
