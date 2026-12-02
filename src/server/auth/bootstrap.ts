import bcrypt from "bcryptjs";
import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db, sqlite } from "../db";
import { sessions, users } from "../db/schema";

const MIN_PASSWORD_LENGTH = 12;
const MAX_BCRYPT_PASSWORD_BYTES = 72;
const LEGACY_ADMIN_EMAIL = "admin@dokploy.local";

export interface BootstrapAdminInput {
  email?: string;
  password?: string;
}

interface BootstrapAdminDependencies {
  hasUsers: () => boolean;
  createAdmin: (email: string, passwordHash: string) => boolean;
  hashPassword?: (password: string) => Promise<string>;
}

function validateCredentials(input: BootstrapAdminInput): { email: string; password: string } {
  const email = input.email?.trim().toLowerCase();
  const password = input.password;

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("BOOTSTRAP_ADMIN_EMAIL must be a valid email address when creating the first account.");
  }
  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`BOOTSTRAP_ADMIN_PASSWORD must contain at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (Buffer.byteLength(password, "utf8") > MAX_BCRYPT_PASSWORD_BYTES) {
    throw new Error(`BOOTSTRAP_ADMIN_PASSWORD must be at most ${MAX_BCRYPT_PASSWORD_BYTES} UTF-8 bytes.`);
  }
  return { email, password };
}

export function createBootstrapAdmin(dependencies: BootstrapAdminDependencies) {
  return async (input: BootstrapAdminInput): Promise<boolean> => {
    if (dependencies.hasUsers()) return false;
    const { email, password } = validateCredentials(input);

    const passwordHash = await (dependencies.hashPassword ?? ((value) => bcrypt.hash(value, 12)))(password);
    return dependencies.createAdmin(email, passwordHash);
  };
}

export const bootstrapAdmin = createBootstrapAdmin({
  hasUsers: () => Boolean(db.select({ id: users.id }).from(users).limit(1).get()),
  createAdmin: (email, passwordHash) =>
    sqlite.transaction(() => {
      // Recheck inside the transaction so two concurrent first starts cannot create
      // separate bootstrap administrators.
      const currentUser = db.select({ id: users.id }).from(users).limit(1).get();
      if (currentUser) return false;

      db.insert(users)
        .values({
          id: `usr_${crypto.randomUUID()}`,
          email,
          passwordHash,
          role: "admin",
          createdAt: new Date(),
        })
        .run();
      return true;
    })(),
});

export async function rotateLegacyAdmin(input: BootstrapAdminInput): Promise<boolean> {
  const legacyAdmin = db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, LEGACY_ADMIN_EMAIL))
    .get();
  if (!legacyAdmin) return false;

  const { email, password } = validateCredentials(input);
  const passwordHash = await bcrypt.hash(password, 12);
  return sqlite.transaction(() => {
    const currentLegacyAdmin = db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, LEGACY_ADMIN_EMAIL))
      .get();
    if (!currentLegacyAdmin) return false;

    db.update(users)
      .set({ email, passwordHash })
      .where(eq(users.id, currentLegacyAdmin.id))
      .run();
    db.delete(sessions).where(eq(sessions.userId, currentLegacyAdmin.id)).run();
    return true;
  })();
}
