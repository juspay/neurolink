/**
 * Downloads for signed-in people: the Vaani Mac app, read from a release
 * directory (its `latest.json` names the file, version, size and SHA-256),
 * so a new build is offered as soon as it is written there.
 *
 *   GET <base>/dashboard/downloads/vaani       the release, checked against its manifest
 *   GET <base>/dashboard/downloads/vaani/file  the file itself
 *
 * The directory comes from `NEUROLINK_DASHBOARD_VAANI_DIST`; unset, there is
 * nothing to offer and the release says so. A file whose size or SHA-256 does
 * not match the manifest is never served.
 */

import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import type {
  DashboardAppRelease,
  DashboardAppReleaseCheck,
  DashboardAppReleaseManifest,
  RouteGroup,
  ServerContext,
  ServerDashboardRuntime,
} from "../../types/index.js";
import { isErrorResult, sessionUser } from "./dashboardRoutes.js";

const DIST_ENV = "NEUROLINK_DASHBOARD_VAANI_DIST";

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

export function createDashboardDownloadRoutes(
  basePath: string,
  _deps: ServerDashboardRuntime,
): RouteGroup {
  const base = basePath.replace(/\/+$/, "");
  const prefix = `${base}/dashboard/downloads/vaani`;
  /** SHA-256 by (path, size, mtime): hashed once per build, not per request. */
  let hashCache: { key: string; sha256: string } | undefined;

  function check(): DashboardAppReleaseCheck {
    const dir = process.env[DIST_ENV]?.trim();
    if (!dir) {
      return {
        ok: false,
        release: {
          available: false,
          reason: "No Mac build is configured on this server yet.",
        },
      };
    }
    let manifest: DashboardAppReleaseManifest;
    try {
      manifest = JSON.parse(
        readFileSync(join(dir, "latest.json"), "utf8"),
      ) as DashboardAppReleaseManifest;
    } catch {
      return {
        ok: false,
        release: {
          available: false,
          reason: "No Mac build has been published yet.",
        },
      };
    }
    const file = str(manifest.file);
    // Only a plain file name inside the directory: a manifest cannot point elsewhere.
    if (
      !file ||
      basename(file) !== file ||
      !file.toLowerCase().endsWith(".dmg")
    ) {
      return {
        ok: false,
        release: {
          available: false,
          reason: "The published build is not a disk image.",
        },
      };
    }
    const path = join(dir, file);
    let size: number;
    let mtime: number;
    try {
      const stats = statSync(path);
      size = stats.size;
      mtime = stats.mtimeMs;
    } catch {
      return {
        ok: false,
        release: {
          available: false,
          reason: "The published build file is missing.",
        },
      };
    }
    const key = `${path}\n${size}\n${mtime}`;
    if (hashCache?.key !== key) {
      hashCache = {
        key,
        sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
      };
    }
    const expectedSha = str(manifest.sha256)?.toLowerCase();
    if (
      (typeof manifest.size === "number" && manifest.size !== size) ||
      (expectedSha && expectedSha !== hashCache.sha256)
    ) {
      return {
        ok: false,
        release: {
          available: false,
          reason:
            "The build file does not match its manifest; it is being republished.",
        },
      };
    }
    const release: DashboardAppRelease = {
      available: true,
      name: str(manifest.name) ?? "Vaani",
      ...(str(manifest.version) ? { version: str(manifest.version) } : {}),
      ...(str(manifest.build) ? { build: str(manifest.build) } : {}),
      size,
      sha256: hashCache.sha256,
      ...(str(manifest.minimumSystemVersion)
        ? { minimumSystemVersion: str(manifest.minimumSystemVersion) }
        : {}),
      ...(Array.isArray(manifest.architectures)
        ? {
            architectures: manifest.architectures.filter(
              (a): a is string => typeof a === "string",
            ),
          }
        : {}),
      notarized: manifest.notarized === true,
      ...(str(manifest.builtAt) ? { builtAt: str(manifest.builtAt) } : {}),
      downloadUrl: `${prefix}/file`,
    };
    return { ok: true, path, release };
  }

  async function handleRelease(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    return check().release;
  }

  async function handleFile(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const checked = check();
    if (!checked.ok) {
      return new Response(
        JSON.stringify({
          error: {
            code: "DASHBOARD_NOT_FOUND",
            message: checked.release.reason,
          },
        }),
        {
          status: 404,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        },
      );
    }
    const name = basename(checked.path);
    const body = Readable.toWeb(
      createReadStream(checked.path),
    ) as ReadableStream<Uint8Array>;
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "application/x-apple-diskimage",
        "content-length": String(checked.release.size),
        "content-disposition": `attachment; filename="${name}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  return {
    prefix: base,
    routes: [
      {
        method: "GET",
        path: prefix,
        handler: handleRelease,
        description:
          "The Vaani Mac app release on offer (version, size, SHA-256), checked against its manifest",
        tags: ["dashboard", "downloads"],
      },
      {
        method: "GET",
        path: `${prefix}/file`,
        handler: handleFile,
        description:
          "Download the Vaani Mac app (.dmg) — signed-in people only",
        tags: ["dashboard", "downloads"],
      },
    ],
  };
}
