import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  REQUIRED_ADMIN_BUILD_ARGS,
  type ServerImage,
  adminBuildArgs,
  declaredBuildArgs,
  imageName,
  isMissingManifest,
  marketingHosts,
  newDeployment,
  parseArgs,
  parseDockerDate,
  parseImageSize,
  pruneOldImages,
  rolloutProgress,
  selectImagesToPrune,
  supersededAction,
} from "./dokploy-release";

describe("dokploy release", () => {
  it("parses the commit, tag and flags", () => {
    expect(parseArgs([])).toEqual({ environment: "production", allowOlder: false, buildOnly: false, skipSuperseded: false, prune: true, help: false });
    expect(parseArgs(["abc", "--build-only", "--skip-superseded"])).toMatchObject({ ref: "abc", buildOnly: true, skipSuperseded: true });
    expect(parseArgs(["--no-prune"]).prune).toBe(false);
    expect(parseArgs(["--env=staging"]).environment).toBe("staging");
    expect(parseArgs(["911ca1f9", "--tag", "911ca1f9-r2", "--allow-older", "--env", "production"])).toEqual({
      ref: "911ca1f9",
      tag: "911ca1f9-r2",
      environment: "production",
      allowOlder: true,
      buildOnly: false,
      skipSuperseded: false,
      prune: true,
      help: false,
    });
    expect(parseArgs(["--tag=v2"]).tag).toBe("v2");
    expect(() => parseArgs(["--tag", "bad tag"])).toThrow("not a valid image tag");
    expect(() => parseArgs(["--tag"])).toThrow("--tag needs a value");
    expect(() => parseArgs(["--tag="])).toThrow("not a valid image tag");
    expect(() => parseArgs(["a", "b"])).toThrow("Pass one commit");
    expect(() => parseArgs(["--force"])).toThrow("Unknown option");
    expect(() => parseArgs(["--env=nowhere"])).toThrow("Unknown environment nowhere");
    expect(() => parseArgs(["--env"])).toThrow("--env needs a value");
  });

  it("purges the marketing hosts the admin serves", () => {
    expect(marketingHosts({ MARKETING_HOSTS: " lobbystack.com, WWW.lobbystack.com ," })).toEqual(["lobbystack.com", "www.lobbystack.com"]);
    expect(marketingHosts({})).toEqual([]);
  });

  it("names images in the registry, with an admin per environment", () => {
    const registry = "ghcr.io/lobbystack/lobbystack";
    expect(imageName(registry, "admin", "911ca1f9", "production")).toBe(`${registry}/admin:911ca1f9`);
    expect(imageName(registry, "admin", "911ca1f9", "staging")).toBe(`${registry}/admin:911ca1f9-staging`);
    expect(imageName(registry, "worker", "911ca1f9", "staging")).toBe(`${registry}/worker:911ca1f9`);
  });

  it("treats only a not-found answer from the registry as a missing image", () => {
    expect(isMissingManifest("docker manifest exited with 1: no such manifest: ghcr.io/x/admin:abc")).toBe(true);
    expect(isMissingManifest("manifest unknown: manifest unknown")).toBe(true);
    expect(isMissingManifest("unauthorized: authentication required")).toBe(false);
    expect(isMissingManifest("Get \"https://ghcr.io/v2/\": net/http: TLS handshake timeout")).toBe(false);
  });

  it("releases the tip of main and skips or refuses anything older", () => {
    const strict = { allowOlder: false, skipSuperseded: false };
    expect(supersededAction("a", "a", true, strict)).toBe("release");
    expect(supersededAction("a", "b", true, strict)).toBe("refuse");
    expect(supersededAction("a", "b", true, { ...strict, skipSuperseded: true })).toBe("skip");
    expect(supersededAction("a", "b", true, { ...strict, allowOlder: true })).toBe("release");
    // A commit that never reached main is refused whatever the flags say.
    expect(supersededAction("a", "b", false, { allowOlder: true, skipSuperseded: true })).toBe("refuse");
  });

  it("takes the admin build arguments the Dockerfile declares from the Dokploy environment", () => {
    const declared = declaredBuildArgs(readFileSync(new URL("../Dockerfile.admin", import.meta.url), "utf8"));
    for (const name of REQUIRED_ADMIN_BUILD_ARGS) expect(declared).toContain(name);

    const env = Object.fromEntries(REQUIRED_ADMIN_BUILD_ARGS.map((name) => [name, `${name}-value`]));
    const { values, missing } = adminBuildArgs(declared, { ...env, SERVICE_VERSION: "runtime", DATABASE_URL: "postgres://secret", BRAND_APP_NAME: "" });
    expect(missing).toEqual([]);
    expect(values.S3_ENDPOINT).toBe("S3_ENDPOINT-value");
    // SERVICE_VERSION comes from the commit, and runtime-only or empty values stay out of the build.
    expect(values).not.toHaveProperty("SERVICE_VERSION");
    expect(values).not.toHaveProperty("DATABASE_URL");
    expect(values).not.toHaveProperty("BRAND_APP_NAME");

    expect(adminBuildArgs(declared, { ...env, S3_BUCKET: "" }).missing).toEqual(["S3_BUCKET"]);
  });

  it("finds the deployment the release started", () => {
    const deployments = [
      { deploymentId: "old", status: "done", createdAt: "2026-10-21T03:00:00.000Z" },
      { deploymentId: "new", status: "running", createdAt: "2026-10-21T04:00:00.000Z" },
      { deploymentId: "newer", status: "done", createdAt: "2026-10-21T04:01:00.000Z" },
    ];
    expect(newDeployment(deployments, new Set(["old"]))?.deploymentId).toBe("newer");
    expect(newDeployment(deployments, new Set(["old", "new", "newer"]))).toBeUndefined();
  });

  describe("image prune", () => {
    const registry = "ghcr.io/lobbystack/lobbystack";
    const now = Date.parse("2026-12-06T12:00:00Z");
    // The shape Dokploy's dockerImage.getImages returns, one `docker images --format json` line each.
    const image = (service: string, tag: string, daysAgo: number, extra: Partial<ServerImage> = {}): ServerImage => {
      const created = new Date(now - daysAgo * 24 * 60 * 60_000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " +0000 UTC");
      return {
        Containers: "0",
        CreatedAt: created,
        CreatedSince: `${daysAgo} days ago`,
        Digest: "<none>",
        ID: `${service}-${tag}`,
        Repository: `${registry}/${service}`,
        SharedSize: "N/A",
        Size: "1.53GB",
        Tag: tag,
        UniqueSize: "N/A",
        VirtualSize: "1.53GB",
        ...extra,
      } as ServerImage;
    };
    const refs = (images: ServerImage[]) => images.map((entry) => `${entry.Repository.split("/").pop()}:${entry.Tag}`).sort();
    const select = (images: readonly unknown[], current: string[] = []) => selectImagesToPrune(images, { registry, current, now });

    it("reads Docker's dates and sizes", () => {
      expect(parseDockerDate("2026-12-06 10:35:43 +0000 UTC")).toBe(Date.parse("2026-12-06T10:35:43Z"));
      expect(parseDockerDate("2026-12-06 10:35:43 -0500 EST")).toBe(Date.parse("2026-12-06T15:35:43Z"));
      expect(parseDockerDate("yesterday")).toBeUndefined();
      expect(parseDockerDate("")).toBeUndefined();
      expect(parseImageSize("1.53GB")).toBe(1.53e9);
      expect(parseImageSize("812MB")).toBe(812e6);
      expect(parseImageSize("0B")).toBe(0);
      expect(parseImageSize("N/A")).toBe(0);
      expect(parseImageSize(undefined)).toBe(0);
    });

    it("removes unused release images older than a week beyond the newest three", () => {
      const images = [0, 2, 4, 6, 8, 10].map((days) => image("worker", `w${days}`, days));
      const { remove, keep } = select(images);
      expect(refs(remove)).toEqual(["worker:w10", "worker:w8"]);
      // w0, w2 and w4 are the newest three; w6 is less than a week old.
      expect(refs(keep)).toEqual(["worker:w0", "worker:w2", "worker:w4", "worker:w6"]);
    });

    it("keeps images a container uses, the release's own, and recent ones", () => {
      const images = [
        ...[0, 1, 2].map((days) => image("admin", `a${days}`, days)),
        image("admin", "inuse", 20, { Containers: "1" }),
        image("admin", "unknown", 20, { Containers: "N/A" }),
        image("admin", "current", 21),
        image("admin", "recent", 6),
        image("admin", "old", 30),
      ];
      const { remove, keep } = select(images, [`${registry}/admin:current`, `${registry}/worker:current`]);
      expect(refs(remove)).toEqual(["admin:old"]);
      expect(keep).toHaveLength(7);
    });

    it("keeps the newest three of each repository and environment", () => {
      const images = [
        ...["m1", "m2", "m3", "m4"].map((tag, index) => image("migrator", tag, 10 + index)),
        ...["p1", "p2", "p3", "p4"].map((tag, index) => image("admin", tag, 10 + index)),
        // Staging admins are newer, but don't push the production admins out.
        ...["s1", "s2", "s3", "s4"].map((tag, index) => image("admin", `${tag}-staging`, 8 + index)),
      ];
      expect(refs(select(images).remove)).toEqual(["admin:p4", "admin:s4-staging", "migrator:m4"]);
    });

    it("never touches other repositories, untagged images or unreadable dates", () => {
      const images = [
        ...[1, 2, 3].map((days) => image("worker", `w${days}`, days)),
        image("worker", "old", 40),
        image("worker", "nodate", 40, { CreatedAt: "not a date" }),
        image("worker", "<none>", 40),
        image("postgres", "18", 40, { Repository: "postgres" }),
        image("admin", "x", 40, { Repository: "ghcr.io/someone-else/admin" }),
        image("dokploy", "latest", 40, { Repository: "dokploy/dokploy" }),
      ];
      const { remove, keep } = select(images);
      expect(refs(remove)).toEqual(["worker:old"]);
      // Only our tagged release images count as kept.
      expect(refs(keep)).toEqual(["worker:nodate", "worker:w1", "worker:w2", "worker:w3"]);
    });

    // Items as an unexpected Dokploy answer could list them: old and ours, but not readable as an image.
    const malformed = (): unknown[] => [
      null,
      "ghcr.io/lobbystack/lobbystack/admin:bad",
      42,
      { ...image("admin", "numeric-containers", 30), Containers: 0 },
      { ...image("admin", "null-containers", 30), Containers: null },
      { ...image("admin", "numeric-size", 30), Size: 1.5e9 },
      { ...image("admin", "no-tag", 30), Tag: undefined },
      { ...image("admin", "numeric-tag", 30), Tag: 12345678 },
      { ...image("worker", "no-date", 30), CreatedAt: undefined },
      { ...image("worker", "no-id", 30), ID: undefined },
    ];

    it("skips listed items it can't read and never removes them", () => {
      const images = [...malformed(), ...[0, 1, 2].map((days) => image("admin", `a${days}`, days)), image("admin", "old", 30)];
      const { remove, keep } = select(images);
      expect(refs(remove)).toEqual(["admin:old"]);
      expect(refs(keep)).toEqual(["admin:a0", "admin:a1", "admin:a2"]);
    });

    describe("against Dokploy", () => {
      type Call = { method: string; path: string; query: Record<string, string>; body: unknown; apiKey: string | null };
      let calls: Call[];
      const config = { dokployUrl: "https://deploy.example.test", apiKey: "test-key", registry };
      const listed = [
        ...[0, 1, 2].map((days) => image("admin", `a${days}`, days, { Containers: days === 0 ? "1" : "0" })),
        image("admin", "old1", 20, { Size: "1.5GB" }),
        image("admin", "old2", 25, { Size: "1.5GB" }),
        image("worker", "w0", 0),
        image("redis", "8", 90, { Repository: "redis" }),
      ];

      const fakeDokploy = (handle: (call: Call) => Response) => {
        calls = [];
        vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit = {}) => {
          const url = new URL(String(input));
          const headers = new Headers(init.headers);
          const call = {
            method: init.method ?? "GET",
            path: url.pathname,
            query: Object.fromEntries(url.searchParams),
            body: init.body ? JSON.parse(String(init.body)) : undefined,
            apiKey: headers.get("x-api-key"),
          };
          calls.push(call);
          return handle(call);
        });
      };
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

      beforeEach(() => {
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
      });
      afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      });

      it("lists the images on the application's server and removes the old ones", async () => {
        fakeDokploy((call) => (call.path.endsWith("getImages") ? json({ success: true, message: "", data: listed }) : json(null)));
        const summary = await pruneOldImages(config, { serverId: "server-1", current: [`${registry}/admin:a0`], now });

        expect(summary).toEqual({ removed: 2, freedBytes: 3e9, kept: 4, failed: 0 });
        expect(calls[0]).toMatchObject({ method: "GET", path: "/api/dockerImage.getImages", query: { serverId: "server-1" }, apiKey: "test-key" });
        expect(calls.slice(1)).toEqual([
          { method: "POST", path: "/api/dockerImage.removeImage", query: {}, body: { repository: `${registry}/admin`, tag: "old1", id: "admin-old1", serverId: "server-1" }, apiKey: "test-key" },
          { method: "POST", path: "/api/dockerImage.removeImage", query: {}, body: { repository: `${registry}/admin`, tag: "old2", id: "admin-old2", serverId: "server-1" }, apiKey: "test-key" },
        ]);
        expect(console.log).toHaveBeenCalledWith("    Removed 2 images, freed about 3.0 GB, kept 4.");
      });

      it("takes a bare list and sends no serverId for the Dokploy host", async () => {
        fakeDokploy((call) => (call.path.endsWith("getImages") ? json(listed) : json(null)));
        await pruneOldImages(config, { current: [], now });
        expect(calls[0]!.query).toEqual({});
        expect(calls[1]!.body).not.toHaveProperty("serverId");
      });

      it("warns instead of failing when it can't list the images", async () => {
        fakeDokploy(() => json({ code: "UNAUTHORIZED", message: "Authorization not provided" }, 401));
        await expect(pruneOldImages(config, { current: [], now })).resolves.toBeUndefined();
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Couldn't list the server's images, so none were removed: Dokploy dockerImage.getImages answered 401"));

        fakeDokploy(() => json({ success: false, message: "no access" }));
        await expect(pruneOldImages(config, { current: [], now })).resolves.toBeUndefined();
        expect(calls).toHaveLength(1);
      });

      it("counts and reports the images it couldn't remove", async () => {
        fakeDokploy((call) => {
          if (call.path.endsWith("getImages")) return json(listed);
          return (call.body as { tag: string }).tag === "old1" ? json({ message: "image is being used by stopped container" }, 500) : json(null);
        });
        const summary = await pruneOldImages(config, { current: [], now });
        expect(summary).toEqual({ removed: 1, freedBytes: 1.5e9, kept: 5, failed: 1 });
        expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/^ {4}Couldn't remove 1 image: .*admin:old1 \(Dokploy dockerImage\.removeImage answered 500: .*being used/));
        expect(console.log).toHaveBeenCalledWith("    Removed 1 image, freed about 1.5 GB, kept 5.");
      });

      it("resolves and warns when Dokploy lists items it can't read, removing only readable images", async () => {
        fakeDokploy((call) => (call.path.endsWith("getImages") ? json({ success: true, message: "", data: [...malformed(), ...listed] }) : json(null)));
        // The release's exit path awaits this promise, so resolving is what keeps a shipped release at exit 0.
        const summary = await pruneOldImages(config, { current: [], now });

        expect(summary).toEqual({ removed: 2, freedBytes: 3e9, kept: 4, failed: 0 });
        expect(calls.slice(1).map((call) => (call.body as { tag: string }).tag)).toEqual(["old1", "old2"]);
        expect(console.warn).toHaveBeenCalledWith("    Left 10 listed images alone: Dokploy described them in an unexpected shape.");
      });

      it("resolves and warns when anything after the list call fails", async () => {
        fakeDokploy((call) => (call.path.endsWith("getImages") ? json(listed) : json(null)));
        vi.mocked(console.log).mockImplementation(() => {
          throw new Error("stdout closed");
        });
        await expect(pruneOldImages(config, { current: [], now })).resolves.toBeUndefined();
        expect(console.warn).toHaveBeenCalledWith("    The prune stopped early: stdout closed");
      });
    });
  });

  describe("rollout", () => {
    const old = { containerId: "old", state: "running", currentState: "Running 9 minutes ago", error: "" };
    const previousIds = new Set(["old"]);
    const worker = { requireOldGone: false };
    const migrator = { requireOldGone: true };

    it("waits until Swarm reports the new task running, which means healthy", () => {
      expect(rolloutProgress([old], previousIds, worker)).toEqual({ state: "waiting", reason: "no new container yet" });
      const starting = { containerId: "new", state: "running", currentState: "Starting 5 seconds ago", error: "" };
      expect(rolloutProgress([starting, old], previousIds, worker)).toEqual({ state: "waiting", reason: "new container is Starting 5 seconds ago" });
      const running = { ...starting, currentState: "Running 2 seconds ago" };
      expect(rolloutProgress([running, old], previousIds, worker).state).toBe("done");
    });

    it("waits for the old migrator to stop", () => {
      const fresh = { containerId: "new", state: "running", currentState: "Running 3 seconds ago", error: "" };
      expect(rolloutProgress([fresh, { ...old, state: "shutdown" }], previousIds, migrator).state).toBe("waiting");
      const stopped = { ...old, state: "shutdown", currentState: "Shutdown 1 second ago" };
      expect(rolloutProgress([fresh, stopped], previousIds, migrator).state).toBe("done");
    });

    it("fails when a new task fails, even after Swarm starts the old image again", () => {
      const failed = { containerId: "new", state: "shutdown", currentState: "Failed 20 seconds ago", error: "task: non-zero exit (1)" };
      const rolledBack = { containerId: "again", state: "running", currentState: "Running 5 seconds ago", error: "" };
      expect(rolloutProgress([rolledBack, failed, old], previousIds, worker)).toEqual({
        state: "failed",
        reason: "the new container failed (Failed 20 seconds ago: task: non-zero exit (1))",
      });
    });
  });
});
