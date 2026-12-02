import { describe, it, expect, vi } from "vitest";
import Docker from "dockerode";
import {
  DockerService,
  dockerOptionsFromEnvironment,
  dockerService,
} from "../src/server/services/docker.service";

describe("DockerService & Traefik Label Engine", () => {
  it("uses the private Docker API proxy when DOCKER_HOST is configured", () => {
    expect(dockerOptionsFromEnvironment({ DOCKER_HOST: "tcp://docker-socket-proxy-control:2375" })).toEqual({
      host: "docker-socket-proxy-control",
      port: 2375,
      protocol: "http",
    });
  });

  it("keeps the local Unix socket fallback for development", () => {
    expect(dockerOptionsFromEnvironment({ DOCKER_SOCKET: "/tmp/docker.sock" })).toEqual({
      socketPath: "/tmp/docker.sock",
    });
  });

  it("rejects non-TCP or credential-bearing Docker proxy endpoints", () => {
    expect(() => dockerOptionsFromEnvironment({ DOCKER_HOST: "tcp://user:pass@docker-proxy:2375" }))
      .toThrow("DOCKER_HOST must be a valid tcp:// endpoint");
    expect(() => dockerOptionsFromEnvironment({ DOCKER_HOST: "unix:///var/run/docker.sock" }))
      .toThrow("DOCKER_HOST must be a valid tcp:// endpoint");
  });

  it("generates deterministic Traefik routing labels", () => {
    const labels = dockerService.generateTraefikLabels({
      serviceName: "dokploy-app-1",
      subdomain: "app-test-123.127.0.0.1.sslip.io",
      exposedPort: 8080,
    });

    expect(labels["traefik.enable"]).toBe("true");
    expect(labels["traefik.docker.network"]).toBe("mini-dokploy-net");
    expect(labels["traefik.http.routers.dokploy-app-1.rule"]).toBe("Host(`app-test-123.127.0.0.1.sslip.io`)");
    expect(labels["traefik.http.routers.dokploy-app-1.entrypoints"]).toBe("web");
    expect(labels["traefik.http.services.dokploy-app-1.loadbalancer.server.port"]).toBe("8080");
  });

  it("merges custom user Docker labels without overriding Traefik system invariants", () => {
    const customLabels = {
      "app.environment": "staging",
      "monitoring.prometheus": "true",
      "team": "core",
    };

    const labels = dockerService.generateTraefikLabels({
      serviceName: "api-backend",
      subdomain: "app-api-999.127.0.0.1.sslip.io",
      exposedPort: 3000,
      customLabels,
    });

    expect(labels["app.environment"]).toBe("staging");
    expect(labels["monitoring.prometheus"]).toBe("true");
    expect(labels["team"]).toBe("core");
    expect(labels["traefik.enable"]).toBe("true");
    expect(labels["traefik.http.services.api-backend.loadbalancer.server.port"]).toBe("3000");
  });

  it("generates valid and sanitized sslip.io subdomains", () => {
    const subdomain = dockerService.generateSubdomain("My Awesome App! @2026", "dep_7e35ca42-ef34-4c54");
    expect(subdomain).toMatch(/^app-my-awesome-app-.*\.127\.0\.0\.1\.sslip\.io$/);
    expect(subdomain).not.toContain("!");
    expect(subdomain).not.toContain("@");
    expect(subdomain).not.toContain(" ");
  });

  it("rejects deployment when the Docker daemon is unavailable", async () => {
    const unavailableDocker = {
      info: vi.fn().mockRejectedValue(new Error("Docker daemon unavailable")),
    } as unknown as Docker;
    const service = new DockerService(unavailableDocker);
    await expect(service.createService({
      deploymentId: "dep_test_123",
      name: "test-app",
      imageTag: "mini-dokploy/test-app:latest",
      subdomain: "app-test-123.127.0.0.1.sslip.io",
      exposedPort: 80,
    })).rejects.toThrow("Docker daemon is unavailable");

    expect(unavailableDocker.info).toHaveBeenCalledOnce();
  });

  it("does not report legacy simulated services as running", async () => {
    const details = await dockerService.getServiceDetails("mock-srv-dokploy-12345");
    expect(details.id).toBe("mock-srv-dokploy-12345");
    expect(details.error).toContain("no Docker workload");
    expect(details.replicas).toBeUndefined();
    expect(details.tasks).toBeUndefined();
  });
  it("rejects creation when Swarm is inactive", async () => {
    const docker = {
      info: vi.fn().mockResolvedValue({ Swarm: { LocalNodeState: "inactive" } }),
      createService: vi.fn(),
    } as unknown as Docker;
    const service = new DockerService(docker);
    await expect(service.createService({
      deploymentId: "dep-inactive", name: "app", imageTag: "image:latest",
      subdomain: "test.local", exposedPort: 80,
    })).rejects.toThrow("Docker Swarm is not active");
    expect(docker.createService).not.toHaveBeenCalled();
  });

  it("does not silently update a legacy simulated deployment", async () => {
    await expect(dockerService.updateService("mock-srv-legacy", {
      deploymentId: "dep-legacy", name: "app", imageTag: "image:latest",
      subdomain: "test.local", exposedPort: 80,
    })).rejects.toThrow("no Docker workload");
  });

});
