import { bootstrapAdmin, rotateLegacyAdmin } from "../src/server/auth/bootstrap";

async function main() {
  const credentials = {
    email: process.env.BOOTSTRAP_ADMIN_EMAIL,
    password: process.env.BOOTSTRAP_ADMIN_PASSWORD,
  };

  if (process.env.ROTATE_LEGACY_ADMIN === "true") {
    const rotated = await rotateLegacyAdmin(credentials);
    console.log(
      rotated
        ? "Updated the legacy administrator account and revoked its sessions."
        : "No legacy administrator account was found."
    );
    return;
  }

  const created = await bootstrapAdmin(credentials);

  if (created) {
    console.log("Created the initial administrator account.");
  } else {
    console.log("An account already exists; bootstrap was skipped.");
  }
}

main().catch((error: unknown) => {
  console.error("Administrator bootstrap failed:", error instanceof Error ? error.message : "Unknown error");
  process.exitCode = 1;
});
