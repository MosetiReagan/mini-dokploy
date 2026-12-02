import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage, Server } from "http";
import { parse } from "url";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { deployments } from "../db/schema";
import { getUserFromSession, parseCookies, SESSION_COOKIE_NAME } from "../auth/session";
import { logService, LogEntry } from "../services/log.service";

export function setupWebSocketServer(httpServer: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const subscriptions = new Map<string, Set<WebSocket>>();
  const credentials = new WeakMap<WebSocket, { token: string; userId: string }>();

  function ownsDeployment(deploymentId: string, userId: string): boolean {
    const deployment = db.select({ userId: deployments.userId }).from(deployments)
      .where(eq(deployments.id, deploymentId)).get();
    return deployment?.userId === userId;
  }

  async function isAuthorized(ws: WebSocket, deploymentId: string): Promise<boolean> {
    const auth = credentials.get(ws);
    const user = await getUserFromSession(auth?.token);
    return !!user && user.id === auth?.userId && ownsDeployment(deploymentId, user.id);
  }

  async function upgrade(request: IncomingMessage, socket: any, head: Buffer) {
    const { pathname, query } = parse(request.url || "", true);
    if (pathname !== "/ws" && pathname !== "/ws/logs") return;

    function reject(status: number, reason: string) {
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
    }

    // Browser clients must share the control-plane origin; non-browser clients
    // without an Origin header still need an explicit authenticated cookie.
    if (request.headers.origin) {
      try {
        const origin = new URL(request.headers.origin);
        if (!["http:", "https:"].includes(origin.protocol) || origin.host !== request.headers.host) {
          reject(403, "Forbidden");
          return;
        }
      } catch {
        reject(403, "Forbidden");
        return;
      }
    }

    let token: string | undefined;
    try {
      token = parseCookies(request)[SESSION_COOKIE_NAME];
    } catch {
      reject(401, "Unauthorized");
      return;
    }
    const user = await getUserFromSession(token);
    if (!user || !token) {
      reject(401, "Unauthorized");
      return;
    }
    if (query.deploymentId !== undefined &&
        (typeof query.deploymentId !== "string" || !ownsDeployment(query.deploymentId, user.id))) {
      reject(403, "Forbidden");
      return;
    }
    if (socket.destroyed) return;
    wss.handleUpgrade(request, socket, head, (ws) => {
      credentials.set(ws, { token, userId: user.id });
      wss.emit("connection", ws, request);
    });
  }

  const onUpgrade = (request: IncomingMessage, socket: any, head: Buffer) => {
    void upgrade(request, socket, head).catch(() => {
      socket.end("HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n");
    });
  };
  httpServer.on("upgrade", onUpgrade);

  // Recheck the session and ownership for every delivery, including connections
  // opened before a session expired or was revoked.
  const onLog = (entry: LogEntry) => {
    const clients = subscriptions.get(entry.deploymentId);
    if (!clients) return;
    for (const client of clients) {
      void isAuthorized(client, entry.deploymentId).then((allowed) => {
        if (!allowed) {
          client.close(1008, "Access denied");
        } else if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: "log", data: entry }));
        }
      }).catch(() => client.close(1011, "Authorization failed"));
    }
  };
  logService.on("log", onLog);

  wss.on("connection", (ws: WebSocket, request) => {
    const { query } = parse(request.url || "", true);
    let subscribedDeploymentId = typeof query.deploymentId === "string" ? query.deploymentId : null;
    if (subscribedDeploymentId) addSubscription(subscribedDeploymentId, ws);

    ws.on("message", (raw) => {
      void (async () => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (msg?.type !== "subscribe" || typeof msg.deploymentId !== "string" || !msg.deploymentId) return;
        if (!(await isAuthorized(ws, msg.deploymentId))) {
          ws.close(1008, "Access denied");
          return;
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        if (subscribedDeploymentId) removeSubscription(subscribedDeploymentId, ws);
        subscribedDeploymentId = msg.deploymentId;
        addSubscription(msg.deploymentId, ws);
        ws.send(JSON.stringify({ type: "subscribed", deploymentId: msg.deploymentId }));
      })().catch(() => ws.close(1011, "Authorization failed"));
    });
    ws.on("close", () => {
      if (subscribedDeploymentId) removeSubscription(subscribedDeploymentId, ws);
    });
    ws.on("error", (err) => console.warn("[WebSocket] Client socket error:", err.message));
  });

  wss.on("close", () => {
    httpServer.off("upgrade", onUpgrade);
    logService.off("log", onLog);
    subscriptions.clear();
  });

  function addSubscription(deploymentId: string, ws: WebSocket) {
    let clients = subscriptions.get(deploymentId);
    if (!clients) {
      clients = new Set();
      subscriptions.set(deploymentId, clients);
    }
    clients.add(ws);
  }

  function removeSubscription(deploymentId: string, ws: WebSocket) {
    const clients = subscriptions.get(deploymentId);
    clients?.delete(ws);
    if (clients?.size === 0) subscriptions.delete(deploymentId);
  }

  return wss;
}
