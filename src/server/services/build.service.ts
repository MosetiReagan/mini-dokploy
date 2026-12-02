import fs from "fs";
import path from "path";
import { execFile, spawn } from "child_process";
import readline from "readline";
import util from "util";
import { db } from "../db";
import { deployments } from "../db/schema";
import { eq } from "drizzle-orm";
import { dockerService } from "./docker.service";
import { logService } from "./log.service";

const execFileAsync = util.promisify(execFile);

export interface BuildOptions {
  deploymentId: string;
  name: string;
  repoUrl: string;
  dockerfilePath: string;
  branch?: string;
  exposedPort: number;
  subdomain: string;
  customLabels?: Record<string, string>;
  envVars?: Record<string, string>;
  isRedeploy?: boolean;
}

export class BuildService {
  private baseWorkspaceDir: string;

  constructor() {
    this.baseWorkspaceDir = path.resolve("./build_workspace");
    if (!fs.existsSync(this.baseWorkspaceDir)) {
      fs.mkdirSync(this.baseWorkspaceDir, { recursive: true });
    }
  }

  /**
   * Sanitizes and verifies path traversal safety
   */
  private validateDockerfilePath(workspaceDir: string, relativePath: string): string {
    if (path.isAbsolute(relativePath)) {
      throw new Error(`Security Violation: Absolute Dockerfile path '${relativePath}' is not allowed.`);
    }

    const normalized = path.normalize(relativePath);
    if (normalized.startsWith("..") || normalized.split(path.sep).includes("..")) {
      throw new Error(`Security Violation: Dockerfile path '${relativePath}' attempts path traversal.`);
    }

    const resolvedPath = path.resolve(workspaceDir, normalized);
    const expectedPrefix = workspaceDir.endsWith(path.sep) ? workspaceDir : workspaceDir + path.sep;

    if (!resolvedPath.startsWith(expectedPrefix) && resolvedPath !== workspaceDir) {
      throw new Error(`Security Violation: Dockerfile path '${relativePath}' attempts path traversal.`);
    }

    return resolvedPath;
  }

  /**
   * Executes the full build & deploy pipeline with real-time log streaming
   */
  public async executeBuild(options: BuildOptions): Promise<void> {
    const {
      deploymentId,
      name,
      repoUrl,
      dockerfilePath,
      branch = "main",
      exposedPort,
      subdomain,
      customLabels,
      envVars,
      isRedeploy,
    } = options;
    const workDir = path.join(this.baseWorkspaceDir, deploymentId);
    const imageTag = `mini-dokploy/${name.toLowerCase().replace(/[^a-z0-9]/g, "-")}:${deploymentId.slice(0, 8)}`;

    try {
      // 1. Mark as building
      db.update(deployments)
        .set({ status: "building", imageTag, updatedAt: new Date() })
        .where(eq(deployments.id, deploymentId))
        .run();

      await logService.emitLog(deploymentId, `[Build Pipeline] Starting build for '${name}'...`, "info");
      await logService.emitLog(deploymentId, `[Git] Repository: ${repoUrl} (branch: ${branch})`, "info");

      // 2. Prepare workspace
      if (fs.existsSync(workDir)) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
      fs.mkdirSync(workDir, { recursive: true });

      // 3. Clone repository safely using execFile
      await logService.emitLog(deploymentId, `[Git] Cloning repository shallowly...`, "info");

      let commitHash: string | null = null;
      let commitMessage: string | null = null;

      try {
        await execFileAsync("git", ["clone", "--depth", "1", "-b", branch, repoUrl, workDir], {
          timeout: 60000,
        });
        await logService.emitLog(deploymentId, `[Git] Successfully cloned repository.`, "success");

        try {
          const hashRes = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd: workDir });
          commitHash = hashRes.stdout.trim();
          const msgRes = await execFileAsync("git", ["log", "-1", "--format=%s"], { cwd: workDir });
          commitMessage = msgRes.stdout.trim();
          await logService.emitLog(deploymentId, `[Git] Head commit: ${commitHash} ("${commitMessage}")`, "info");

          // Update commit metadata in DB
          db.update(deployments)
            .set({ commitHash, commitMessage })
            .where(eq(deployments.id, deploymentId))
            .run();
        } catch {}
      } catch (err: any) {
        throw new Error(`Git clone failed: ${err.message}`);
      }

      // 4. Validate Dockerfile
      const resolvedDockerfilePath = this.validateDockerfilePath(workDir, dockerfilePath || "./Dockerfile");
      if (!fs.existsSync(resolvedDockerfilePath) || !fs.statSync(resolvedDockerfilePath).isFile()) {
        throw new Error(`Dockerfile not found at '${dockerfilePath}'.`);
      }
      const realWorkspace = fs.realpathSync(workDir);
      const realDockerfile = fs.realpathSync(resolvedDockerfilePath);
      if (!realDockerfile.startsWith(realWorkspace + path.sep)) {
        throw new Error("Security Violation: Dockerfile resolves outside the build workspace.");
      }

      // 5. Build Docker image with real-time line-by-line log streaming
      await logService.emitLog(deploymentId, `[Docker Build] Building image tag: ${imageTag}...`, "info");

      await this.runDockerBuildStreaming(workDir, resolvedDockerfilePath, imageTag, deploymentId);

      // 6. Deploy to Docker Swarm
      db.update(deployments)
        .set({ status: "deploying", updatedAt: new Date() })
        .where(eq(deployments.id, deploymentId))
        .run();

      await logService.emitLog(deploymentId, `[Orchestrator] Provisioning Swarm service with Traefik ingress...`, "info");

      let serviceId: string;
      const current = db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();

      if (isRedeploy && current?.dockerServiceId) {
        await dockerService.updateService(current.dockerServiceId, {
          deploymentId,
          name,
          imageTag,
          subdomain,
          exposedPort,
          customLabels,
          envVars,
        });
        serviceId = current.dockerServiceId;
      } else {
        serviceId = await dockerService.createService({
          deploymentId,
          name,
          imageTag,
          subdomain,
          exposedPort,
          customLabels,
          envVars,
        });
      }

      // 7. Mark as running
      db.update(deployments)
        .set({
          status: "running",
          dockerServiceId: serviceId,
          errorMessage: null,
          updatedAt: new Date(),
        })
        .where(eq(deployments.id, deploymentId))
        .run();

      await logService.emitLog(
        deploymentId,
        `[Deployment Submitted] Swarm service accepted for http://${subdomain}. Check task health before routing traffic.`,
        "success"
      );
    } catch (error: any) {
      console.error("[BuildService] Pipeline failed:", error);
      const errMsg = error.message || "Unknown build error";

      db.update(deployments)
        .set({
          status: "failed",
          errorMessage: errMsg,
          updatedAt: new Date(),
        })
        .where(eq(deployments.id, deploymentId))
        .run();

      await logService.emitLog(deploymentId, `[Build Failed] ${errMsg}`, "error");
    } finally {
      // Clean up workspace files to conserve disk space
      try {
        if (fs.existsSync(workDir)) {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      } catch {}
    }
  }

  /**
   * Executes docker build with real-time line-by-line output streaming
   */
  private async runDockerBuildStreaming(
    workDir: string,
    dockerfilePath: string,
    imageTag: string,
    deploymentId: string
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn("docker", ["build", "-t", imageTag, "-f", dockerfilePath, workDir]);
      child.on("error", (error) => reject(new Error(`Docker build could not start: ${error.message}`)));

      const rlOut = readline.createInterface({ input: child.stdout });
      rlOut.on("line", (line) => {
        if (line.trim()) void logService.emitLog(deploymentId, line.trim(), "info");
      });
      const rlErr = readline.createInterface({ input: child.stderr });
      rlErr.on("line", (line) => {
        if (line.trim()) void logService.emitLog(deploymentId, line.trim(), "warn");
      });
      child.on("close", (code, signal) => {
        if (code !== 0) {
          reject(new Error(`Docker build failed (${signal ? `signal ${signal}` : `exit code ${code}`}).`));
          return;
        }
        void logService.emitLog(deploymentId, `[Docker Build] Image ${imageTag} built successfully.`, "success")
          .then(() => resolve(), reject);
      });
    });
  }
}

export const buildService = new BuildService();
