import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { getDefaultAutoSelectFamily, getDefaultAutoSelectFamilyAttemptTimeout, isIP, type Socket } from "node:net";
import { performance } from "node:perf_hooks";
import type { TLSSocket } from "node:tls";

type Metadata = { endpointHost: string; telemetryId?: string; model: string; operation: string };
type Event = { event: string; elapsedMs: number; [key: string]: unknown };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Socket events have different positional arguments.
type SocketListener = (...args: any[]) => void;
const scope = new AsyncLocalStorage<object>();
const socketIds = new WeakMap<Socket, string>();

// Observe actual fetch sockets without changing DNS, dispatchers, address
// selection, pooling, timeouts or retries.
export async function observeAiConnection<T>(metadata: Metadata, run: () => Promise<T>): Promise<T> {
  const context = {};
  const startedAt = performance.now();
  const events: Event[] = [];
  const requests = new WeakSet<object>();
  const sockets = new Map<Socket, [string, SocketListener][]>();
  let stage = "connection_pool", outcome = "transport_error";
  const record = (event: string, fields: Record<string, unknown> = {}) => {
    events.push({ event, elapsedMs: Math.round(performance.now() - startedAt), ...fields });
  };
  const errorCode = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // Never copy messages, credentials, headers, bodies, paths or URLs.
    return typeof code === "string" && /^(?:E[A-Z0-9_]+|UND_ERR_[A-Z_]+|CERT_[A-Z_]+|DEPTH_[A-Z_]+|UNABLE_[A-Z_]+)$/.test(code) ? code : undefined;
  };
  const address = (socket: Socket) => ({ remoteAddress: socket.remoteAddress, remotePort: socket.remotePort, remoteFamily: socket.remoteFamily });
  const socketId = (socket: Socket) => {
    if (!socketIds.has(socket)) socketIds.set(socket, randomUUID());
    return socketIds.get(socket)!;
  };
  const onSocket = ({ socket }: { socket: Socket }) => {
    if (scope.getStore() !== context) return;
    const id = socketId(socket);
    stage = "dns";
    record("socket_created", { socketId: id });
    const listeners: [string, SocketListener][] = [];
    const on = (name: string, listener: SocketListener) => {
      listeners.push([name, listener]);
      socket.on(name, listener);
    };
    sockets.set(socket, listeners);
    on("lookup", (error: Error | null, ip: string, family: number, host: string) => {
      record("dns_lookup", { socketId: id, hostname: host === metadata.endpointHost ? host : undefined,
        address: typeof ip === "string" && isIP(ip) ? ip : undefined, family, code: errorCode(error) });
    });
    on("connectionAttempt", (ip: string, port: number, family: number) => {
      stage = "tcp";
      record("tcp_attempt", { socketId: id, address: ip, port, family });
    });
    on("connectionAttemptFailed", (ip: string, port: number, family: number, error: Error) => {
      record("tcp_attempt_failed", { socketId: id, address: ip, port, family, code: errorCode(error) });
    });
    on("connectionAttemptTimeout", (ip: string, port: number, family: number) => {
      record("tcp_attempt_timeout", { socketId: id, address: ip, port, family });
    });
    on("connect", () => {
      stage = "tls";
      record("tcp_connected", { socketId: id, ...address(socket) });
    });
    on("secureConnect", () => {
      const tls = socket as TLSSocket;
      stage = "http";
      record("tls_connected", { socketId: id, ...address(socket), protocol: tls.getProtocol(), authorized: tls.authorized });
    });
    on("error", (error: Error) => record("socket_error", { socketId: id, stage, code: errorCode(error) }));
  };
  const onRequest = ({ request }: { request: object }) => {
    if (scope.getStore() === context) requests.add(request);
  };
  const onSend = ({ request, socket }: { request: object; socket: Socket }) => {
    if (!requests.has(request)) return;
    stage = "http";
    record("request_sent", { socketId: socketId(socket), newConnectionObserved: sockets.has(socket), ...address(socket) });
  };
  const channels = [
    ["net.client.socket", onSocket],
    ["undici:request:create", onRequest],
    ["undici:client:sendHeaders", onSend],
  ] as const;
  for (const [name, handler] of channels) subscribe(name, handler as (message: unknown) => void);
  try {
    const result = await scope.run(context, run);
    outcome = "response_headers";
    return result;
  } finally {
    for (const [name, handler] of channels) unsubscribe(name, handler as (message: unknown) => void);
    for (const [socket, listeners] of sockets) for (const [name, listener] of listeners) socket.off(name, listener);
    console.info("AI network transport", JSON.stringify({ ...metadata, networkTraceId: randomUUID(),
      region: process.env.VERCEL_REGION, node: process.version, undici: process.versions.undici,
      autoSelectFamily: getDefaultAutoSelectFamily(), familyAttemptTimeoutMs: getDefaultAutoSelectFamilyAttemptTimeout(),
      durationMs: Math.round(performance.now() - startedAt), stage, outcome, events }));
  }
}
