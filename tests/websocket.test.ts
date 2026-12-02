import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "http";
import { once } from "events";
import crypto from "crypto";
import WebSocket from "ws";
import { eq } from "drizzle-orm";
import { db } from "../src/server/db";
import { deployments, sessions, users } from "../src/server/db/schema";
import { createSession, SESSION_COOKIE_NAME } from "../src/server/auth/session";
import { logService } from "../src/server/services/log.service";
import { setupWebSocketServer } from "../src/server/websocket/server";

const id = crypto.randomUUID();
const userId = `ws-user-${id}`;
const otherUserId = `ws-other-${id}`;
const ownDeployment = `ws-owned-${id}`;
const foreignDeployment = `ws-foreign-${id}`;
const server = createServer();
const wss = setupWebSocketServer(server);
let address = "";
let token = "";

beforeAll(async () => {
  db.insert(users).values([
    { id: userId, email: `${userId}@example.com`, passwordHash: "unused" },
    { id: otherUserId, email: `${otherUserId}@example.com`, passwordHash: "unused" },
  ]).run();
  db.insert(deployments).values([
    { id: ownDeployment, userId, name: "owned", repoUrl: "https://example.com/repo", subdomain: ownDeployment },
    { id: foreignDeployment, userId: otherUserId, name: "foreign", repoUrl: "https://example.com/repo", subdomain: foreignDeployment },
  ]).run();
  token = await createSession(userId);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const listening = server.address();
  if (!listening || typeof listening === "string") throw new Error("No test listener");
  address = `127.0.0.1:${listening.port}`;
});

afterAll(async () => {
  for (const client of wss.clients) client.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.delete(users).where(eq(users.id, userId)).run();
  db.delete(users).where(eq(users.id, otherUserId)).run();
});

function connect(query = "", cookie = token, origin?: string) {
  return new WebSocket(`ws://${address}/ws${query}`, {
    headers: { ...(cookie ? { Cookie: `${SESSION_COOKIE_NAME}=${cookie}` } : {}), ...(origin ? { Origin: origin } : {}) },
  });
}

function rejectedStatus(client: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    client.on("error", () => {});
    client.on("open", () => { client.close(); reject(new Error("Unexpected authenticated connection")); });
    client.on("unexpected-response", (_request, response) => {
      const status = response.statusCode || 0;
      response.resume();
      client.terminate();
      resolve(status);
    });
  });
}

describe("WebSocket log access", () => {
  it("rejects absent, invalid, and malformed session cookies", async () => {
    for (const cookie of ["", "invalid", "%invalid"]) {
      expect(await rejectedStatus(connect("", cookie))).toBe(401);
    }
  });

  it("rejects cross-origin browser upgrades", async () => {
    expect(await rejectedStatus(connect("", token, "https://attacker.example"))).toBe(403);
  });

  it("rejects another tenant's initial deployment subscription", async () => {
    expect(await rejectedStatus(connect(`?deploymentId=${foreignDeployment}`))).toBe(403);
  });

  it("streams logs only to the authenticated owner", async () => {
    const client = connect(`?deploymentId=${ownDeployment}`, token, `http://${address}`);
    await once(client, "open");
    const received = once(client, "message");
    await logService.emitLog(ownDeployment, "owner-only test log");
    const [data] = await received;
    expect(JSON.parse(data.toString()).data.message).toBe("owner-only test log");
    client.close();
    await once(client, "close");
  });

  it("rejects a cross-tenant subscribe frame", async () => {
    const client = connect();
    await once(client, "open");
    const closed = once(client, "close");
    client.send(JSON.stringify({ type: "subscribe", deploymentId: foreignDeployment }));
    expect((await closed)[0]).toBe(1008);
  });

  it("stops streaming when the existing session is revoked", async () => {
    const revocableToken = await createSession(userId);
    const client = connect(`?deploymentId=${ownDeployment}`, revocableToken);
    await once(client, "open");
    let delivered = false;
    client.on("message", () => { delivered = true; });
    db.delete(sessions).where(eq(sessions.token, revocableToken)).run();
    const closed = once(client, "close");
    await logService.emitLog(ownDeployment, "must not be delivered");
    expect((await closed)[0]).toBe(1008);
    expect(delivered).toBe(false);
  });
});
