import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { eq } from "drizzle-orm";
import { db } from "../src/server/db";
import { deployments, users } from "../src/server/db/schema";
import { buildService } from "../src/server/services/build.service";
import { dockerService } from "../src/server/services/docker.service";

const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "mini-build-tests-"));
const userId = `build-user-${crypto.randomUUID()}`;

beforeAll(() => {
  db.insert(users).values({ id: userId, email: `${userId}@example.com`, passwordHash: "unused" }).run();
  fs.writeFileSync(path.join(binDir, "git"), `#!/bin/sh
case "$1" in
  clone)
    if [ "$MINI_TEST_GIT_FAIL" = "true" ]; then echo 'clone rejected' >&2; exit 17; fi
    for target do :; done
    if [ "$MINI_TEST_NO_DOCKERFILE" != "true" ]; then printf 'FROM scratch\\n' > "$target/Dockerfile"; fi
    ;;
  rev-parse) echo test-commit ;;
  log) echo test-commit-message ;;
esac
`, { mode: 0o700 });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(path.join(binDir, "docker"), { force: true });
});

afterAll(() => {
  db.delete(users).where(eq(users.id, userId)).run();
  fs.rmSync(binDir, { recursive: true, force: true });
});

function fixture() {
  vi.stubEnv("PATH", binDir);
  const deploymentId = `build-${crypto.randomUUID()}`;
  const options = {
    deploymentId, name: "fixture", repoUrl: "https://example.com/fixture.git",
    dockerfilePath: "Dockerfile", exposedPort: 80, subdomain: `${deploymentId}.local`,
  };
  db.insert(deployments).values({
    id: deploymentId, userId, name: options.name,
    repoUrl: options.repoUrl, subdomain: options.subdomain,
  }).run();
  const create = vi.spyOn(dockerService, "createService").mockResolvedValue("real-test-service");
  return { options, create, current: () => db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()! };
}

describe("Build pipeline failure reporting", () => {
  it("fails a rejected clone without creating a replacement app", async () => {
    const test = fixture();
    vi.stubEnv("MINI_TEST_GIT_FAIL", "true");
    await buildService.executeBuild(test.options);
    expect(test.current().status).toBe("failed");
    expect(test.current().errorMessage).toContain("Git clone failed");
    expect(test.create).not.toHaveBeenCalled();
  });

  it("fails when the requested Dockerfile is absent", async () => {
    const test = fixture();
    vi.stubEnv("MINI_TEST_NO_DOCKERFILE", "true");
    await buildService.executeBuild(test.options);
    expect(test.current().status).toBe("failed");
    expect(test.current().errorMessage).toContain("Dockerfile not found");
    expect(test.create).not.toHaveBeenCalled();
  });

  it("fails when the Docker executable is unavailable", async () => {
    const test = fixture();
    await buildService.executeBuild(test.options);
    expect(test.current().status).toBe("failed");
    expect(test.current().errorMessage).toContain("Docker build could not start");
    expect(test.create).not.toHaveBeenCalled();
  });

  it("fails a nonzero Docker build before requesting a Swarm service", async () => {
    const test = fixture();
    fs.writeFileSync(path.join(binDir, "docker"), "#!/bin/sh\necho 'build rejected' >&2\nexit 23\n", { mode: 0o700 });
    await buildService.executeBuild(test.options);
    expect(test.current().status).toBe("failed");
    expect(test.current().errorMessage).toContain("exit code 23");
    expect(test.create).not.toHaveBeenCalled();
  });

  it("records a service only after a successful build and Swarm request", async () => {
    const test = fixture();
    fs.writeFileSync(path.join(binDir, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await buildService.executeBuild(test.options);
    expect(test.current().status).toBe("running");
    expect(test.current().dockerServiceId).toBe("real-test-service");
    expect(test.create).toHaveBeenCalledOnce();
  });
});
