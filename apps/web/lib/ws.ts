"use client";

/** 实时通道客户端：对接后端 SSE（GET /api/events），保持原 WebSocket 版的订阅 API 不变。 */
const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? "";

export type WsHandler = (data: unknown) => void;

/** 后端推送体（worker NotifyMessage） */
type NotifyPayload = {
  type?: string;
  title?: string;
  lines?: string[];
  url?: string;
  ts?: number;
};

function stableId(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h) || 1;
}

export class WsClient {
  private es: EventSource | null = null;
  private handlers = new Map<string, Set<WsHandler>>();
  private token: string;
  private reconnectTimer: number | null = null;
  private closed = false;
  private reconnectDelay = 2000;

  constructor(token: string) {
    this.token = token;
  }

  isOpen(): boolean {
    return this.es?.readyState === EventSource.OPEN;
  }

  connect() {
    if (this.closed || this.es) return;
    const url = `${API_BASE}/api/events?token=${encodeURIComponent(this.token)}`;
    try {
      this.es = new EventSource(url, { withCredentials: true });
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.es.onopen = () => {
      this.reconnectDelay = 2000;
    };
    this.es.addEventListener("ready", () => {
      this.reconnectDelay = 2000;
    });
    this.es.addEventListener("notify", (ev) => {
      this.onNotify((ev as MessageEvent).data);
    });
    this.es.onerror = () => {
      // EventSource 自带重连；只有被彻底关闭（如 401）时才需要我们重建
      if (this.es?.readyState === EventSource.CLOSED) {
        this.teardown();
        if (!this.closed) this.scheduleReconnect();
      }
    };
  }

  subscribe(channel: string, handler: WsHandler): () => void {
    if (!this.handlers.has(channel)) this.handlers.set(channel, new Set());
    this.handlers.get(channel)!.add(handler);
    return () => {
      this.handlers.get(channel)?.delete(handler);
    };
  }

  close() {
    this.closed = true;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.teardown();
  }

  private teardown() {
    try {
      this.es?.close();
    } catch {
      /* noop */
    }
    this.es = null;
  }

  /** SSE 只推 NotifyMessage：映射成站内消息 + 信号流两个频道 */
  private onNotify(raw: string) {
    let msg: NotifyPayload;
    try {
      msg = JSON.parse(raw) as NotifyPayload;
    } catch {
      return;
    }
    const title = typeof msg.title === "string" ? msg.title : "";
    const body = Array.isArray(msg.lines) ? msg.lines.join("\n") : "";
    const ts = typeof msg.ts === "number" ? msg.ts : Date.now();
    const type = (msg.type ?? "SYSTEM").toLowerCase();

    // 通知铃铛（Nav.tsx 依赖 id 为数字）
    this.dispatch("notification.new", {
      id: stableId(`${title}|${ts}`),
      type,
      title,
      body,
      is_read: false,
      created_at: new Date(ts).toISOString(),
    });
    // 通知设置页的实时信号流
    this.dispatch("signal.notify", { type, title, lines: msg.lines ?? [], url: msg.url ?? null, ts });
  }

  private dispatch(channel: string, data: unknown) {
    this.handlers.get(channel)?.forEach((h) => {
      try {
        h(data);
      } catch {
        /* handler 异常不影响其他 */
      }
    });
  }

  private scheduleReconnect() {
    if (this.reconnectTimer || this.closed) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 1.5, 15_000);
  }
}
