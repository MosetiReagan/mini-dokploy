import { describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db } from "../src/server/db";
import { sessions, users } from "../src/server/db/schema";
import { createBootstrapAdmin, rotateLegacyAdmin } from "../src/server/auth/bootstrap";

describe("initial administrator bootstrap", () => {
  it("does nothing once any account exists, even without bootstrap credentials", async () => {
    const createAdmin = vi.fn(() => true);
    const bootstrap = createBootstrapAdmin({
      hasUsers: () => true,
      createAdmin,
    });

    await expect(bootstrap({})).resolves.toBe(false);
    expect(createAdmin).not.toHaveBeenCalled();
  });

  it("requires a valid email and a strong password for an empty database", async () => {
    const bootstrap = createBootstrapAdmin({
      hasUsers: () => false,
      createAdmin: vi.fn(() => true),
      hashPassword: vi.fn(async () => "hash"),
    });

    await expect(bootstrap({})).rejects.toThrow("BOOTSTRAP_ADMIN_EMAIL");
    await expect(bootstrap({ email: "admin@example.com" })).rejects.toThrow("BOOTSTRAP_ADMIN_PASSWORD");
    await expect(
      bootstrap({ email: "not-an-email", password: "this-password-is-long-enough" })
    ).rejects.toThrow("BOOTSTRAP_ADMIN_EMAIL");
    await expect(
      bootstrap({ email: "admin@example.com", password: "short" })
    ).rejects.toThrow("at least 12 characters");
  });

  it("creates one normalized admin account without logging or returning the password", async () => {
    const createAdmin = vi.fn(() => true);
    const hashPassword = vi.fn(async () => "hashed-password");
    const bootstrap = createBootstrapAdmin({
      hasUsers: () => false,
      createAdmin,
      hashPassword,
    });

    const created = await bootstrap({
      email: " Admin@Example.com ",
      password: "long-enough-password",
    });

    expect(created).toBe(true);
    expect(hashPassword).toHaveBeenCalledWith("long-enough-password");
    expect(createAdmin).toHaveBeenCalledWith("admin@example.com", "hashed-password");
  });

  it("rejects passwords bcrypt would silently truncate", async () => {
    const bootstrap = createBootstrapAdmin({
      hasUsers: () => false,
      createAdmin: vi.fn(() => true),
      hashPassword: vi.fn(async () => "hash"),
    });

    await expect(
      bootstrap({ email: "admin@example.com", password: "é".repeat(37) })
    ).rejects.toThrow("72 UTF-8 bytes");
  });

  it("can explicitly rotate the old demo account and invalidates existing sessions", async () => {
    const email = "admin@dokploy.local";
    const current = db.select().from(users).where(eq(users.email, email)).get();
    if (!current) {
      db.insert(users)
        .values({
          id: `legacy_${crypto.randomUUID()}`,
          email,
          passwordHash: "legacy-hash",
          role: "admin",
          createdAt: new Date(),
        })
        .run();
    }
    const legacyAdmin = db.select().from(users).where(eq(users.email, email)).get()!;
    const sessionId = `legacy_sess_${crypto.randomUUID()}`;
    db.insert(sessions)
      .values({
        id: sessionId,
        userId: legacyAdmin.id,
        token: crypto.randomBytes(32).toString("hex"),
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: new Date(),
      })
      .run();

    const replacementEmail = `replacement_${crypto.randomUUID()}@example.com`;
    const rotated = await rotateLegacyAdmin({
      email: replacementEmail,
      password: "replacement-password-long-enough",
    });

    expect(rotated).toBe(true);
    expect(db.select().from(users).where(eq(users.email, email)).get()).toBeUndefined();
    expect(db.select().from(users).where(eq(users.email, replacementEmail)).get()?.role).toBe("admin");
    expect(db.select().from(sessions).where(eq(sessions.id, sessionId)).get()).toBeUndefined();
  });
});
