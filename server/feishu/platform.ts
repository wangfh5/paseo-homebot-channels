import type { WSClient } from "@larksuiteoapi/node-sdk";
import type { BotFeishu, ConnectorStatus } from "../../shared/contract";
import type { Connection } from "../platform";
import { clientOptions, lark } from "./api";

/** One bot's Feishu app: its long connection. Messages are only logged, by ID and type, and dropped. */
export class FeishuPlatform implements Connection {
  readonly source = "feishu";
  readonly name = "Feishu";
  private client: WSClient | null = null;
  private failure: string | null = null;

  constructor(
    public cfg: BotFeishu,
    private readonly onFatal: (detail: string) => void,
  ) {}

  get status(): ConnectorStatus {
    if (this.failure) return { state: "error", detail: this.failure };
    if (!this.client) return { state: "off" };
    return { state: this.client.getConnectionStatus().state === "connected" ? "on" : "connecting" };
  }

  start() {
    const options = clientOptions(this.cfg);
    this.client = new (lark().WSClient)({
      ...options,
      handshakeTimeoutMs: 15_000,
      // Seconds to wait for the answer to a ping: a socket that died while the computer slept is replaced.
      wsConfig: { pingTimeout: 10 },
      // The SDK reconnects by itself; this is a refusal, such as a deleted app.
      onError: (error) => {
        const detail = `Feishu refused the connection: ${error.message.replace(/^pullConnectConfig failed: code=(\d+), msg=(.*)$/, "$2 ($1)")}`;
        this.failure = detail;
        this.onFatal(detail);
      },
    });
    const eventDispatcher = new (lark().EventDispatcher)({ logger: options.logger }).register({
      "im.message.receive_v1": ({ message }) =>
        console.log(`[channels:feishu] dropped message ${message.message_id} (${message.message_type}, ${message.chat_type} ${message.chat_id})`),
    });
    void this.client.start({ eventDispatcher });
  }

  stop() {
    // An open socket would keep the plugin process from ending.
    this.client?.close({ force: true });
    this.client = null;
  }
}
