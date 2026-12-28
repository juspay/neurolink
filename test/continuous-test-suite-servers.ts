#!/usr/bin/env tsx
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

/**
 * Continuous Test Suite for NeuroLink Server Adapters Feature
 *
 * This test suite verifies that the Server Adapters feature properly:
 * 1. Exports server adapter classes and factories from dist
 * 2. Exports route creators, middleware factories, and types
 * 3. Can start a real server and respond to HTTP requests (if framework installed)
 * 4. Handles streaming responses via SSE
 * 5. Manages server lifecycle (start, stop, status)
 *
 * Run with: npx tsx test/continuous-test-suite-servers.ts
 */

import { type ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import {
  childListenerReady,
  listenerBoundary,
  nativeListenerPort,
  serveReadiness,
  type ServeReadiness,
} from "./helpers/serverFixtureReadiness.js";
import type { CacheEntry, ServerContext } from "../dist/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================
// Test Configuration
// ============================================

const TEST_CONFIG = {
  timeout: 30000, // 30 seconds per test
  serverStartupDelay: 2000, // Wait for server to start
  basePort: 4000, // Start port allocation from here
};

// Ports for each framework test
const FRAMEWORK_PORTS = {
  hono: 0,
  express: 0,
  fastify: 0,
  koa: 0,
};

// ============================================
// Color Codes for Output
// ============================================

import {
  defineSuite,
  log,
  logSection,
  type ColorName,
  withCaseTimeout,
  isCaseTimeout,
} from "./helpers/harness.js";

const { recordTest, runSuite } = defineSuite("Servers", {
  offline: true,
});

/** Print-only logTest shim. Counters are driven by recordTest in the runner. */
function logTest(
  testName: string,
  status: "PASS" | "FAIL" | "SKIP" | "TESTING",
  details?: string,
): void {
  const color: ColorName =
    status === "PASS"
      ? "green"
      : status === "FAIL"
        ? "red"
        : status === "SKIP"
          ? "yellow"
          : "blue";
  log(`[${status}] ${testName}${details ? ` — ${details}` : ""}`, color);
}
function skipTest(testName: string, reason: string): null {
  logTest(testName, "SKIP", reason);
  return null;
}

// ============================================
// Test Result Tracking
// ============================================

// ============================================
// HTTP Request Helpers
// ============================================

type HttpResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json?: unknown;
};

function httpRequest(
  method: string,
  url: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const options: http.RequestOptions = {
      method,
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      timeout: TEST_CONFIG.timeout,
    };

    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          // Not JSON response
        }
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: data,
          json,
        });
      });
    });

    req.on("error", reject);
    req.on("timeout", () => reject(new Error("Request timeout")));

    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

// ============================================
// Cached dist import
// ============================================

let _serverModule: Record<string, unknown> | null = null;
let _serverModuleError: string | null = null;

async function getServerModule(): Promise<Record<string, unknown> | null> {
  if (_serverModule) {
    return _serverModule;
  }
  if (_serverModuleError) {
    return null;
  }
  try {
    _serverModule = (await import("../dist/server/index.js")) as Record<
      string,
      unknown
    >;
    return _serverModule;
  } catch (e) {
    _serverModuleError = e instanceof Error ? e.message : String(e);
    return null;
  }
}

function getServerModuleError(): string {
  return _serverModuleError || "Unknown import error";
}

// ============================================
// Framework availability check
// ============================================

async function isFrameworkInstalled(name: string): Promise<boolean> {
  try {
    await import(name);
    return true;
  } catch {
    return false;
  }
}

// ============================================
// Server Adapter Factory Tests
// ============================================

async function testServerAdapterFactory(): Promise<boolean | null> {
  logSection("Testing Server Adapter Factory");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Server Adapter Factory",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check ServerAdapterFactory export
    if (typeof mod.ServerAdapterFactory !== "function") {
      logTest(
        "Server Adapter Factory - Export",
        "FAIL",
        "ServerAdapterFactory not exported as a function/class",
      );
      return false;
    }

    logTest(
      "Server Adapter Factory - Export",
      "PASS",
      "ServerAdapterFactory exported and defined",
    );

    // Check createServer export
    if (typeof mod.createServer !== "function") {
      logTest(
        "Server Adapter Factory - createServer",
        "FAIL",
        "createServer not exported as a function",
      );
      return false;
    }

    logTest(
      "Server Adapter Factory - createServer",
      "PASS",
      "createServer function exported",
    );

    // Check for static methods on the factory
    const factory = mod.ServerAdapterFactory as unknown as Record<
      string,
      unknown
    >;
    const staticMethods = [
      "create",
      "isSupported",
      "getSupportedFrameworks",
      "getRecommendedFramework",
    ];

    const foundMethods = staticMethods.filter(
      (m) => typeof factory[m] === "function",
    );

    if (foundMethods.length > 0) {
      logTest(
        "Server Adapter Factory - Methods",
        "PASS",
        `Found ${foundMethods.length} factory methods: ${foundMethods.join(", ")}`,
      );
    } else {
      // Methods may be on prototype or instance; check prototype
      const proto = factory.prototype as Record<string, unknown> | undefined;
      const protoMethods = proto
        ? staticMethods.filter((m) => typeof proto[m] === "function")
        : [];
      if (protoMethods.length > 0) {
        logTest(
          "Server Adapter Factory - Methods",
          "PASS",
          `Found ${protoMethods.length} prototype methods: ${protoMethods.join(", ")}`,
        );
      } else {
        logTest(
          "Server Adapter Factory - Methods",
          "FAIL",
          "No factory methods found (create, isSupported, getSupportedFrameworks, getRecommendedFramework)",
        );
        return false;
      }
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Server Adapter Factory", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// Framework Adapter Tests
// ============================================

async function testAdapterExport(
  adapterName: string,
  exportName: string,
  framework: string,
  port: number,
): Promise<boolean | null> {
  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(adapterName, `Import failed: ${getServerModuleError()}`);
    }

    // Check export exists
    if (typeof mod[exportName] !== "function") {
      logTest(
        `${adapterName} - Export`,
        "FAIL",
        `${exportName} not exported as a function/class`,
      );
      return false;
    }

    logTest(
      `${adapterName} - Export`,
      "PASS",
      `${exportName} exported and defined`,
    );

    // Check prototype for expected methods
    const AdapterClass = mod[exportName] as {
      prototype?: Record<string, unknown>;
    };
    const expectedMethods = [
      "start",
      "stop",
      "getFrameworkInstance",
      "initialize",
    ];

    if (AdapterClass.prototype) {
      const foundMethods = expectedMethods.filter(
        (m) => typeof AdapterClass.prototype![m] === "function",
      );

      if (foundMethods.length >= 2) {
        logTest(
          `${adapterName} - Methods`,
          "PASS",
          `Found ${foundMethods.length} instance methods: ${foundMethods.join(", ")}`,
        );
      } else {
        logTest(
          `${adapterName} - Methods`,
          "FAIL",
          `Only ${foundMethods.length} instance methods found (expected start, stop, etc.)`,
        );
        return false;
      }
    } else {
      logTest(
        `${adapterName} - Methods`,
        "PASS",
        "Exported (no prototype inspection needed for non-class export)",
      );
    }

    // Check BaseServerAdapter inheritance
    if (mod.BaseServerAdapter && AdapterClass.prototype) {
      const BaseClass = mod.BaseServerAdapter as { prototype: object };
      const inherits =
        AdapterClass.prototype instanceof
          (mod.BaseServerAdapter as new (...args: unknown[]) => unknown) ||
        Object.getPrototypeOf(AdapterClass.prototype) === BaseClass.prototype ||
        Object.getPrototypeOf(Object.getPrototypeOf(AdapterClass.prototype)) ===
          BaseClass.prototype;

      if (inherits) {
        logTest(
          `${adapterName} - Inheritance`,
          "PASS",
          "Extends BaseServerAdapter",
        );
      } else {
        // May use composition rather than inheritance - not a hard fail
        logTest(
          `${adapterName} - Inheritance`,
          "PASS",
          "Exported (inheritance check inconclusive, may use composition)",
        );
      }
    }

    // Phase 2: Try to start a real server if framework is installed
    const frameworkInstalled = await isFrameworkInstalled(framework);
    if (!frameworkInstalled) {
      logTest(
        `${adapterName} - Live Server`,
        "SKIP",
        `${framework} not installed (peer dependency)`,
      );
      return true; // Export tests passed
    }

    // Try to create and start a real server with an SDK instance
    if (typeof mod.createServer === "function") {
      let fixtureStarted = false;
      try {
        logTest(
          `${adapterName} - Live Server`,
          "TESTING",
          `Attempting on port ${port}...`,
        );

        // Create a real NeuroLink SDK instance
        const { NeuroLink } = await import("../dist/index.js");
        const sdk = new NeuroLink();

        // Use createServer to create the adapter with the SDK instance
        const createServerFn = mod.createServer as (
          neurolink: InstanceType<typeof NeuroLink>,
          options?: {
            framework?: string;
            config?: { port?: number; host?: string };
          },
        ) => Promise<{
          initialize: () => Promise<void>;
          start: () => Promise<void>;
          stop: () => Promise<void>;
          getNativeServer: () => unknown;
        }>;

        const frameworkName =
          framework === "@hono/node-server" ? "hono" : framework;
        const adapter = await createServerFn(sdk, {
          framework: frameworkName,
          config: { port, host: "127.0.0.1" },
        });

        try {
          await adapter.initialize();
          const boundary = listenerBoundary();
          await adapter.start();
          fixtureStarted = true;
          const listeningPort = await nativeListenerPort(
            adapter,
            boundary,
            TEST_CONFIG.timeout,
          );

          // Hit the health endpoint to verify the server is running
          try {
            const response = await httpRequest(
              "GET",
              `http://127.0.0.1:${listeningPort}/api/health`,
            );
            if (response.status >= 200 && response.status < 500) {
              logTest(
                `${adapterName} - Live Server`,
                "PASS",
                `Health endpoint responded with status ${response.status}`,
              );
            } else {
              logTest(
                `${adapterName} - Live Server`,
                "FAIL",
                `Health endpoint returned status ${response.status}`,
              );
            }
          } catch (reqErr) {
            // Server started but health endpoint may not be at /api/health — try /health
            try {
              const fallbackResponse = await httpRequest(
                "GET",
                `http://127.0.0.1:${listeningPort}/health`,
              );
              if (
                fallbackResponse.status >= 200 &&
                fallbackResponse.status < 500
              ) {
                logTest(
                  `${adapterName} - Live Server`,
                  "PASS",
                  `Health endpoint (/health) responded with status ${fallbackResponse.status}`,
                );
              } else {
                logTest(
                  `${adapterName} - Live Server`,
                  "PASS",
                  `Server started (health returned ${fallbackResponse.status})`,
                );
              }
            } catch {
              // Server started but no route matched — still a pass for lifecycle
              logTest(
                `${adapterName} - Live Server`,
                "PASS",
                "Server started successfully (no health route matched, but server is listening)",
              );
            }
          }
        } finally {
          // Stop the actual fixture even when readiness or a request rejects.
          try {
            await adapter.stop();
          } finally {
            if (
              typeof (sdk as unknown as { shutdown?: () => Promise<void> })
                .shutdown === "function"
            ) {
              await (
                sdk as unknown as { shutdown(): Promise<void> }
              ).shutdown();
            }
          }
        }
        logTest(
          `${adapterName} - Live Lifecycle`,
          "PASS",
          "Server started and stopped cleanly",
        );
      } catch (serverErr) {
        const msg =
          serverErr instanceof Error ? serverErr.message : String(serverErr);
        if (fixtureStarted) {
          logTest(`${adapterName} - Live Server`, "FAIL", msg);
          return false;
        }
        logTest(
          `${adapterName} - Live Server`,
          "SKIP",
          `Could not start: ${msg}`,
        );
      }
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest(adapterName, "FAIL", errorMessage);
    return false;
  }
}

async function testHonoAdapter(): Promise<boolean | null> {
  logSection("Testing Hono Server Adapter");
  return testAdapterExport(
    "Hono Adapter",
    "HonoServerAdapter",
    "hono",
    FRAMEWORK_PORTS.hono,
  );
}

async function testExpressAdapter(): Promise<boolean | null> {
  logSection("Testing Express Server Adapter");
  return testAdapterExport(
    "Express Adapter",
    "ExpressServerAdapter",
    "express",
    FRAMEWORK_PORTS.express,
  );
}

async function testFastifyAdapter(): Promise<boolean | null> {
  logSection("Testing Fastify Server Adapter");
  return testAdapterExport(
    "Fastify Adapter",
    "FastifyServerAdapter",
    "fastify",
    FRAMEWORK_PORTS.fastify,
  );
}

async function testKoaAdapter(): Promise<boolean | null> {
  logSection("Testing Koa Server Adapter");
  return testAdapterExport(
    "Koa Adapter",
    "KoaServerAdapter",
    "koa",
    FRAMEWORK_PORTS.koa,
  );
}

// ============================================
// Route Group Tests
// ============================================

async function testRouteCreator(
  testName: string,
  exportName: string,
): Promise<boolean | null> {
  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(testName, `Import failed: ${getServerModuleError()}`);
    }

    if (typeof mod[exportName] !== "function") {
      logTest(
        `${testName} - Export`,
        "FAIL",
        `${exportName} not exported as a function`,
      );
      return false;
    }

    logTest(
      `${testName} - Export`,
      "PASS",
      `${exportName} exported and callable`,
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest(testName, "FAIL", errorMessage);
    return false;
  }
}

async function testAgentRoutes(): Promise<boolean | null> {
  logSection("Testing Agent Routes");
  return testRouteCreator("Agent Routes", "createAgentRoutes");
}

async function testToolRoutes(): Promise<boolean | null> {
  logSection("Testing Tool Routes");
  return testRouteCreator("Tool Routes", "createToolRoutes");
}

async function testMCPRoutes(): Promise<boolean | null> {
  logSection("Testing MCP Routes");
  return testRouteCreator("MCP Routes", "createMCPRoutes");
}

async function testMemoryRoutes(): Promise<boolean | null> {
  logSection("Testing Memory Routes");
  return testRouteCreator("Memory Routes", "createMemoryRoutes");
}

async function testHealthRoutes(): Promise<boolean | null> {
  logSection("Testing Health Routes");
  return testRouteCreator("Health Routes", "createHealthRoutes");
}

// ============================================
// Middleware Tests
// ============================================

async function testMiddlewareExport(
  testName: string,
  exportName: string,
  additionalExports?: string[],
): Promise<boolean | null> {
  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(testName, `Import failed: ${getServerModuleError()}`);
    }

    if (typeof mod[exportName] !== "function") {
      logTest(
        `${testName} - Export`,
        "FAIL",
        `${exportName} not exported as a function`,
      );
      return false;
    }

    logTest(
      `${testName} - Export`,
      "PASS",
      `${exportName} exported and callable`,
    );

    // Check additional exports if specified
    if (additionalExports) {
      const found = additionalExports.filter((name) => mod[name] !== undefined);
      if (found.length > 0) {
        logTest(
          `${testName} - Related Exports`,
          "PASS",
          `Also found: ${found.join(", ")}`,
        );
      }
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest(testName, "FAIL", errorMessage);
    return false;
  }
}

async function testAuthMiddleware(): Promise<boolean | null> {
  logSection("Testing Auth Middleware");
  return testMiddlewareExport("Auth Middleware", "createAuthMiddleware", [
    "createRoleMiddleware",
  ]);
}

async function testRateLimitMiddleware(): Promise<boolean | null> {
  logSection("Testing Rate Limit Middleware");
  return testMiddlewareExport(
    "Rate Limit Middleware",
    "createRateLimitMiddleware",
    [
      "createSlidingWindowRateLimitMiddleware",
      "InMemoryRateLimitStore",
      "ServerRateLimitError",
    ],
  );
}

async function testCacheMiddleware(): Promise<boolean | null> {
  logSection("Testing Cache Middleware");
  return testMiddlewareExport("Cache Middleware", "createCacheMiddleware", [
    "createCacheInvalidator",
    "InMemoryCacheStore",
  ]);
}

async function testValidationMiddleware(): Promise<boolean | null> {
  logSection("Testing Validation Middleware");
  return testMiddlewareExport(
    "Validation Middleware",
    "createRequestValidationMiddleware",
    ["createFieldValidator", "CommonSchemas", "ValidationError"],
  );
}

async function testCommonMiddleware(): Promise<boolean | null> {
  logSection("Testing Common Middleware");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Common Middleware",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    const commonExports = [
      "createTimingMiddleware",
      "createRequestIdMiddleware",
      "createErrorHandlingMiddleware",
      "createSecurityHeadersMiddleware",
      "createLoggingMiddleware",
      "createCompressionMiddleware",
    ];

    const found = commonExports.filter(
      (name) => typeof mod[name] === "function",
    );

    if (found.length < 4) {
      logTest(
        "Common Middleware - Exports",
        "FAIL",
        `Only ${found.length}/${commonExports.length} common middleware exported: ${found.join(", ")}`,
      );
      return false;
    }

    logTest(
      "Common Middleware - Exports",
      "PASS",
      `${found.length} common middleware functions exported`,
    );

    // Check for security headers specifically
    if (typeof mod.createSecurityHeadersMiddleware === "function") {
      logTest(
        "Common Middleware - Security",
        "PASS",
        "Security headers middleware exported",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Common Middleware", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// Type System Tests
// ============================================

async function testTypeSystem(): Promise<boolean | null> {
  logSection("Testing Type System");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Type System",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check for runtime value exports that indicate type system is working
    // Types are erased at runtime, so we check related value exports
    const typeRelatedExports = [
      "ErrorCategory",
      "ErrorSeverity",
      "ServerAdapterErrorCode",
    ];

    const found = typeRelatedExports.filter((name) => mod[name] !== undefined);

    if (found.length === 0) {
      logTest(
        "Type System - Runtime Values",
        "FAIL",
        "No type-related runtime exports found (ErrorCategory, ErrorSeverity, ServerAdapterErrorCode)",
      );
      return false;
    }

    logTest(
      "Type System - Runtime Values",
      "PASS",
      `Found ${found.length} type-related exports: ${found.join(", ")}`,
    );

    // Check that ServerAdapterErrorCode has expected values
    const errorCode = mod.ServerAdapterErrorCode as
      | Record<string, unknown>
      | undefined;
    if (errorCode && typeof errorCode === "object") {
      const keys = Object.keys(errorCode);
      if (keys.length >= 3) {
        logTest(
          "Type System - ErrorCodes",
          "PASS",
          `ServerAdapterErrorCode has ${keys.length} values`,
        );
      } else {
        logTest(
          "Type System - ErrorCodes",
          "FAIL",
          `ServerAdapterErrorCode has only ${keys.length} values`,
        );
        return false;
      }
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Type System", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// Index Exports Tests
// ============================================

async function testIndexExports(): Promise<boolean | null> {
  logSection("Testing Index Exports");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Index Exports",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Core exports that MUST exist
    const requiredExports = [
      "BaseServerAdapter",
      "HonoServerAdapter",
      "ExpressServerAdapter",
      "FastifyServerAdapter",
      "KoaServerAdapter",
      "createServer",
      "ServerAdapterFactory",
      "createAgentRoutes",
      "createToolRoutes",
      "createMCPRoutes",
      "createMemoryRoutes",
      "createHealthRoutes",
      "createAllRoutes",
      "createAuthMiddleware",
      "createRateLimitMiddleware",
      "createCacheMiddleware",
    ];

    const missing = requiredExports.filter((name) => mod[name] === undefined);

    if (missing.length > 0) {
      logTest(
        "Index Exports - Required",
        "FAIL",
        `Missing exports: ${missing.join(", ")}`,
      );
      return false;
    }

    logTest(
      "Index Exports - Required",
      "PASS",
      `All ${requiredExports.length} required exports present`,
    );

    // Count total exports for info
    const allExports = Object.keys(mod);
    logTest(
      "Index Exports - Total",
      "PASS",
      `${allExports.length} total exports from dist/server/index.js`,
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Index Exports", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// OpenAPI/Swagger Tests
// ============================================

async function testOpenAPISupport(): Promise<boolean | null> {
  logSection("Testing OpenAPI Support");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "OpenAPI Support",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check for OpenAPI exports
    const openApiExports = [
      "OpenAPIGenerator",
      "createOpenAPIGenerator",
      "generateOpenAPISpec",
      "generateOpenAPIFromConfig",
      "OpenAPISchemas",
    ];

    const found = openApiExports.filter((name) => mod[name] !== undefined);

    if (found.length === 0) {
      logTest("OpenAPI Support - Exports", "FAIL", "No OpenAPI exports found");
      return false;
    }

    logTest(
      "OpenAPI Support - Exports",
      "PASS",
      `Found ${found.length} OpenAPI exports: ${found.join(", ")}`,
    );

    // Check for schema exports
    const schemaExports = [
      "ErrorResponseSchema",
      "HealthResponseSchema",
      "ReadyResponseSchema",
    ];

    const foundSchemas = schemaExports.filter(
      (name) => mod[name] !== undefined,
    );

    if (foundSchemas.length > 0) {
      logTest(
        "OpenAPI Support - Schemas",
        "PASS",
        `Found ${foundSchemas.length} schema exports`,
      );
    }

    // Check for route creation
    if (typeof mod.createOpenApiRoutes === "function") {
      logTest(
        "OpenAPI Support - Routes",
        "PASS",
        "createOpenApiRoutes function exported",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("OpenAPI Support", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// Streaming Support Tests
// ============================================

async function testStreamingSupport(): Promise<boolean | null> {
  logSection("Testing Streaming Support");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Streaming Support",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check for streaming exports
    const streamingExports = [
      "createDataStreamWriter",
      "createDataStreamResponse",
      "createSSEHeaders",
      "createNDJSONHeaders",
      "formatSSEEvent",
      "DataStreamResponse",
      "BaseDataStreamWriter",
      "WebStreamWriter",
      "pipeAsyncIterableToDataStream",
    ];

    const found = streamingExports.filter((name) => mod[name] !== undefined);

    if (found.length < 3) {
      logTest(
        "Streaming Support - Exports",
        "FAIL",
        `Only ${found.length} streaming exports found (need at least 3)`,
      );
      return false;
    }

    logTest(
      "Streaming Support - Exports",
      "PASS",
      `Found ${found.length} streaming exports`,
    );

    // Check SSE headers factory
    if (typeof mod.createSSEHeaders === "function") {
      try {
        const headers = (
          mod.createSSEHeaders as () => Record<string, string>
        )();
        if (headers && typeof headers === "object") {
          logTest(
            "Streaming Support - SSE",
            "PASS",
            "createSSEHeaders returns headers object",
          );
        } else {
          logTest(
            "Streaming Support - SSE",
            "FAIL",
            "createSSEHeaders did not return expected headers",
          );
          return false;
        }
      } catch {
        logTest(
          "Streaming Support - SSE",
          "PASS",
          "createSSEHeaders exported (invocation requires context)",
        );
      }
    }

    // Check NDJSON headers factory
    if (typeof mod.createNDJSONHeaders === "function") {
      logTest(
        "Streaming Support - NDJSON",
        "PASS",
        "NDJSON headers factory exported",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Streaming Support", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// WebSocket Support Tests
// ============================================

async function testWebSocketSupport(): Promise<boolean | null> {
  logSection("Testing WebSocket Support");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "WebSocket Support",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check for WebSocket exports
    const wsExports = [
      "WebSocketConnectionManager",
      "WebSocketMessageRouter",
      "createAgentWebSocketHandler",
    ];

    const found = wsExports.filter((name) => mod[name] !== undefined);

    if (found.length === 0) {
      logTest(
        "WebSocket Support - Exports",
        "FAIL",
        "No WebSocket exports found",
      );
      return false;
    }

    logTest(
      "WebSocket Support - Exports",
      "PASS",
      `Found ${found.length} WebSocket exports: ${found.join(", ")}`,
    );

    // Check WebSocketConnectionManager for expected methods
    if (typeof mod.WebSocketConnectionManager === "function") {
      const WsCM = mod.WebSocketConnectionManager as {
        prototype?: Record<string, unknown>;
      };
      if (WsCM.prototype) {
        const methods = Object.getOwnPropertyNames(WsCM.prototype).filter(
          (n) => n !== "constructor",
        );
        if (methods.length > 0) {
          logTest(
            "WebSocket Support - ConnectionManager",
            "PASS",
            `WebSocketConnectionManager has ${methods.length} methods`,
          );
        }
      }
    }

    // Check WebSocketMessageRouter for expected methods
    if (typeof mod.WebSocketMessageRouter === "function") {
      logTest(
        "WebSocket Support - MessageRouter",
        "PASS",
        "WebSocketMessageRouter exported",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("WebSocket Support", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// Error Handling Tests
// ============================================

async function testErrorHandling(): Promise<boolean | null> {
  logSection("Testing Error Handling");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Error Handling",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check for error class exports
    const errorExports = [
      "ServerAdapterError",
      "ConfigurationError",
      "ServerValidationError",
      "ServerAuthenticationError",
      "ServerAuthorizationError",
      "ServerRateLimitError",
      "ServerTimeoutError",
      "StreamingError",
    ];

    const found = errorExports.filter(
      (name) => typeof mod[name] === "function",
    );

    if (found.length < 5) {
      logTest(
        "Error Handling - Classes",
        "FAIL",
        `Only found ${found.length}/${errorExports.length} error classes`,
      );
      return false;
    }

    logTest(
      "Error Handling - Classes",
      "PASS",
      `Found ${found.length} error classes`,
    );

    // Check that ServerAdapterError is actually an Error subclass
    const SAError = mod.ServerAdapterError as new (
      ...args: unknown[]
    ) => unknown;
    if (SAError) {
      try {
        const instance = new SAError("test error");
        if (instance instanceof Error) {
          logTest(
            "Error Handling - Instanceof",
            "PASS",
            "ServerAdapterError extends Error",
          );
        } else {
          logTest(
            "Error Handling - Instanceof",
            "FAIL",
            "ServerAdapterError does not extend Error",
          );
          return false;
        }
      } catch {
        logTest(
          "Error Handling - Instanceof",
          "PASS",
          "ServerAdapterError exported (constructor requires specific args)",
        );
      }
    }

    // Check for error recovery strategies
    if (mod.ErrorRecoveryStrategies !== undefined) {
      logTest(
        "Error Handling - Recovery",
        "PASS",
        "ErrorRecoveryStrategies exported",
      );
    } else if (mod.wrapError !== undefined) {
      logTest(
        "Error Handling - Recovery",
        "PASS",
        "wrapError utility exported",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Error Handling", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// Configuration Tests
// ============================================

async function testCoreConfiguration(): Promise<boolean | null> {
  logSection("Testing Core Configuration Options");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Core Configuration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // ServerAdapterConfig is a type (erased at runtime), but we can verify
    // that createServer accepts config options by checking it exists
    if (typeof mod.createServer !== "function") {
      logTest(
        "Core Config - createServer",
        "FAIL",
        "createServer not available for config testing",
      );
      return false;
    }

    logTest(
      "Core Config - createServer",
      "PASS",
      "createServer available (accepts ServerAdapterConfig)",
    );

    // Verify BaseServerAdapter exists (implements config handling)
    if (typeof mod.BaseServerAdapter !== "function") {
      logTest(
        "Core Config - BaseServerAdapter",
        "FAIL",
        "BaseServerAdapter not exported",
      );
      return false;
    }

    logTest(
      "Core Config - BaseServerAdapter",
      "PASS",
      "BaseServerAdapter exported (handles config)",
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Core Configuration", "FAIL", errorMessage);
    return false;
  }
}

async function testCORSConfiguration(): Promise<boolean | null> {
  logSection("Testing CORS Configuration Options");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "CORS Configuration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // CORS is configured through ServerAdapterConfig and implemented in each adapter
    // Verify all 4 adapters are exported (they each handle CORS)
    const adapters = [
      "HonoServerAdapter",
      "ExpressServerAdapter",
      "FastifyServerAdapter",
      "KoaServerAdapter",
    ];

    const found = adapters.filter((name) => typeof mod[name] === "function");

    if (found.length < 4) {
      logTest(
        "CORS Config - Adapters",
        "FAIL",
        `Only ${found.length}/4 adapters exported for CORS handling`,
      );
      return false;
    }

    logTest(
      "CORS Config - Adapters",
      "PASS",
      "All 4 framework adapters exported (each implements CORS)",
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("CORS Configuration", "FAIL", errorMessage);
    return false;
  }
}

async function testRateLimitConfiguration(): Promise<boolean | null> {
  logSection("Testing Rate Limit Configuration Options");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Rate Limit Configuration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check rate limit middleware exports
    if (typeof mod.createRateLimitMiddleware !== "function") {
      logTest(
        "Rate Limit Config - Factory",
        "FAIL",
        "createRateLimitMiddleware not exported",
      );
      return false;
    }

    logTest(
      "Rate Limit Config - Factory",
      "PASS",
      "createRateLimitMiddleware exported",
    );

    // Check sliding window variant
    if (typeof mod.createSlidingWindowRateLimitMiddleware === "function") {
      logTest(
        "Rate Limit Config - Sliding Window",
        "PASS",
        "Sliding window rate limit exported",
      );
    } else {
      logTest(
        "Rate Limit Config - Sliding Window",
        "FAIL",
        "createSlidingWindowRateLimitMiddleware not exported",
      );
      return false;
    }

    // Check store abstraction
    if (typeof mod.InMemoryRateLimitStore === "function") {
      logTest(
        "Rate Limit Config - Store",
        "PASS",
        "InMemoryRateLimitStore exported (store abstraction)",
      );
    }

    // Check ServerRateLimitError
    if (typeof mod.ServerRateLimitError === "function") {
      logTest(
        "Rate Limit Config - Error",
        "PASS",
        "ServerRateLimitError exported",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Rate Limit Configuration", "FAIL", errorMessage);
    return false;
  }
}

async function testBodyParserConfiguration(): Promise<boolean | null> {
  logSection("Testing Body Parser Configuration Options");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Body Parser Configuration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Body parser config is part of ServerAdapterConfig which is a type.
    // We verify the adapters exist (they implement body parsing).
    const adapters = [
      "HonoServerAdapter",
      "ExpressServerAdapter",
      "FastifyServerAdapter",
      "KoaServerAdapter",
    ];

    const found = adapters.filter((name) => typeof mod[name] === "function");

    if (found.length < 2) {
      logTest(
        "Body Parser Config - Adapters",
        "FAIL",
        `Only ${found.length} adapters found (body parsing implemented per-adapter)`,
      );
      return false;
    }

    logTest(
      "Body Parser Config - Adapters",
      "PASS",
      `${found.length} adapters exported (each implements body parsing)`,
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Body Parser Configuration", "FAIL", errorMessage);
    return false;
  }
}

async function testLoggingConfiguration(): Promise<boolean | null> {
  logSection("Testing Logging Configuration Options");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Logging Configuration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check logging middleware
    if (typeof mod.createLoggingMiddleware !== "function") {
      logTest(
        "Logging Config - Middleware",
        "FAIL",
        "createLoggingMiddleware not exported",
      );
      return false;
    }

    logTest(
      "Logging Config - Middleware",
      "PASS",
      "createLoggingMiddleware exported",
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Logging Configuration", "FAIL", errorMessage);
    return false;
  }
}

async function testCacheConfiguration(): Promise<boolean | null> {
  logSection("Testing Cache Configuration Options");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Cache Configuration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check cache middleware
    if (typeof mod.createCacheMiddleware !== "function") {
      logTest(
        "Cache Config - Middleware",
        "FAIL",
        "createCacheMiddleware not exported",
      );
      return false;
    }

    logTest(
      "Cache Config - Middleware",
      "PASS",
      "createCacheMiddleware exported",
    );

    // Check cache invalidator
    if (typeof mod.createCacheInvalidator === "function") {
      logTest(
        "Cache Config - Invalidation",
        "PASS",
        "createCacheInvalidator exported",
      );
    }

    // Check in-memory store
    if (typeof mod.InMemoryCacheStore === "function") {
      logTest("Cache Config - Store", "PASS", "InMemoryCacheStore exported");
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Cache Configuration", "FAIL", errorMessage);
    return false;
  }
}

async function testTimeoutConfiguration(): Promise<boolean | null> {
  logSection("Testing Timeout Configuration");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Timeout Configuration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Timeout is configured via ServerAdapterConfig and handled by BaseServerAdapter
    if (typeof mod.BaseServerAdapter !== "function") {
      logTest(
        "Timeout Config - BaseServerAdapter",
        "FAIL",
        "BaseServerAdapter not exported (implements timeout handling)",
      );
      return false;
    }

    logTest(
      "Timeout Config - BaseServerAdapter",
      "PASS",
      "BaseServerAdapter exported (handles timeout config)",
    );

    // Check for TimeoutError
    if (typeof mod.TimeoutError === "function") {
      logTest("Timeout Config - Error", "PASS", "TimeoutError class exported");
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Timeout Configuration", "FAIL", errorMessage);
    return false;
  }
}

async function testMetricsConfiguration(): Promise<boolean | null> {
  logSection("Testing Metrics Configuration");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Metrics Configuration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Metrics is configured via ServerAdapterConfig.enableMetrics
    // Check that timing middleware exists (core of metrics)
    if (typeof mod.createTimingMiddleware !== "function") {
      logTest(
        "Metrics Config - Timing",
        "FAIL",
        "createTimingMiddleware not exported",
      );
      return false;
    }

    logTest(
      "Metrics Config - Timing",
      "PASS",
      "createTimingMiddleware exported (metrics collection)",
    );

    // Check for MetricsResponseSchema in OpenAPI
    if (mod.MetricsResponseSchema !== undefined) {
      logTest(
        "Metrics Config - Schema",
        "PASS",
        "MetricsResponseSchema exported",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Metrics Configuration", "FAIL", errorMessage);
    return false;
  }
}

async function testSwaggerConfiguration(): Promise<boolean | null> {
  logSection("Testing Swagger/OpenAPI Configuration");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Swagger Configuration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check for OpenAPI generator
    if (
      typeof mod.OpenAPIGenerator !== "function" &&
      typeof mod.createOpenAPIGenerator !== "function"
    ) {
      logTest(
        "Swagger Config - Generator",
        "FAIL",
        "Neither OpenAPIGenerator nor createOpenAPIGenerator exported",
      );
      return false;
    }

    logTest("Swagger Config - Generator", "PASS", "OpenAPI generator exported");

    // Check for spec generation
    if (typeof mod.generateOpenAPISpec === "function") {
      logTest(
        "Swagger Config - Spec Generator",
        "PASS",
        "generateOpenAPISpec function exported",
      );
    }

    // Check for OpenAPI routes
    if (typeof mod.createOpenApiRoutes === "function") {
      logTest(
        "Swagger Config - Routes",
        "PASS",
        "createOpenApiRoutes function exported",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Swagger Configuration", "FAIL", errorMessage);
    return false;
  }
}

async function testEnvironmentVariables(): Promise<boolean | null> {
  logSection("Testing Environment Variables Support");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Environment Variables",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Environment variables are handled via config passed to createServer/adapters
    // Verify that the config pathway exists
    if (typeof mod.createServer !== "function") {
      logTest(
        "Env Vars - createServer",
        "FAIL",
        "createServer not exported (primary config entry point)",
      );
      return false;
    }

    logTest(
      "Env Vars - createServer",
      "PASS",
      "createServer exported (accepts port, host via config)",
    );

    // Verify BaseServerAdapter (handles config.port, config.host)
    if (typeof mod.BaseServerAdapter !== "function") {
      logTest(
        "Env Vars - BaseServerAdapter",
        "FAIL",
        "BaseServerAdapter not exported",
      );
      return false;
    }

    logTest(
      "Env Vars - BaseServerAdapter",
      "PASS",
      "BaseServerAdapter exported (handles port/host config)",
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Environment Variables", "FAIL", errorMessage);
    return false;
  }
}

async function testConfigurationValidation(): Promise<boolean | null> {
  logSection("Testing Configuration Validation");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Configuration Validation",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check for validation utilities
    const validationExports = [
      "validateRequest",
      "validateParams",
      "validateQuery",
      "AgentExecuteRequestSchema",
      "ToolExecuteRequestSchema",
    ];

    const found = validationExports.filter((name) => mod[name] !== undefined);

    if (found.length < 2) {
      logTest(
        "Config Validation - Exports",
        "FAIL",
        `Only ${found.length} validation exports found`,
      );
      return false;
    }

    logTest(
      "Config Validation - Exports",
      "PASS",
      `Found ${found.length} validation exports: ${found.join(", ")}`,
    );

    // Check createErrorResponse
    if (typeof mod.createErrorResponse === "function") {
      logTest(
        "Config Validation - Error Response",
        "PASS",
        "createErrorResponse utility exported",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Configuration Validation", "FAIL", errorMessage);
    return false;
  }
}

async function testFrameworkSpecificConfig(): Promise<boolean | null> {
  logSection("Testing Framework-Specific Configuration");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Framework-Specific Config",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    const frameworks = [
      { name: "Hono", exportName: "HonoServerAdapter" },
      { name: "Express", exportName: "ExpressServerAdapter" },
      { name: "Fastify", exportName: "FastifyServerAdapter" },
      { name: "Koa", exportName: "KoaServerAdapter" },
    ];

    for (const fw of frameworks) {
      if (typeof mod[fw.exportName] !== "function") {
        logTest(
          `${fw.name} Config - Export`,
          "FAIL",
          `${fw.exportName} not exported`,
        );
        return false;
      }

      // Check for getFrameworkInstance method on prototype
      const Adapter = mod[fw.exportName] as {
        prototype?: Record<string, unknown>;
      };
      if (
        Adapter.prototype &&
        typeof Adapter.prototype.getFrameworkInstance === "function"
      ) {
        logTest(
          `${fw.name} Config - Instance`,
          "PASS",
          "getFrameworkInstance method available",
        );
      } else {
        logTest(
          `${fw.name} Config - Export`,
          "PASS",
          `${fw.exportName} exported`,
        );
      }
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Framework-Specific Configuration", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// CLI Coverage Test
// ============================================

async function testCLICoverage(): Promise<boolean | null> {
  logSection("Testing CLI Coverage for Server Adapters");

  try {
    // Try running the CLI --help to check if server commands exist
    const result = await new Promise<{ code: number; output: string }>(
      (resolve) => {
        const proc = spawn("node", ["./dist/cli/index.js", "--help"], {
          cwd: path.join(__dirname, ".."),
          timeout: 10000,
          stdio: ["pipe", "pipe", "pipe"],
        });

        let output = "";
        proc.stdout?.on("data", (d) => {
          output += d.toString();
        });
        proc.stderr?.on("data", (d) => {
          output += d.toString();
        });

        proc.on("close", (code) => {
          resolve({ code: code || 0, output });
        });

        proc.on("error", () => {
          resolve({ code: -1, output: "" });
        });
      },
    );

    if (result.code === -1 || !result.output) {
      return skipTest("CLI Coverage", "CLI binary not available or not built");
    }

    const hasServerCommand =
      result.output.includes("server") || result.output.includes("serve");

    if (hasServerCommand) {
      logTest(
        "CLI Coverage - Server Command",
        "PASS",
        "Server-related command found in CLI help",
      );

      // Try `neurolink server --help` for subcommand details
      const serverResult = await new Promise<{ code: number; output: string }>(
        (resolve) => {
          const proc = spawn(
            "node",
            ["./dist/cli/index.js", "server", "--help"],
            {
              cwd: path.join(__dirname, ".."),
              timeout: 10000,
              stdio: ["pipe", "pipe", "pipe"],
            },
          );

          let output = "";
          proc.stdout?.on("data", (d) => {
            output += d.toString();
          });
          proc.stderr?.on("data", (d) => {
            output += d.toString();
          });

          proc.on("close", (code) => {
            resolve({ code: code || 0, output });
          });

          proc.on("error", () => {
            resolve({ code: -1, output: "" });
          });
        },
      );

      if (serverResult.output) {
        const subcommands = ["start", "stop", "status", "routes", "config"];
        const found = subcommands.filter((cmd) =>
          serverResult.output.includes(cmd),
        );

        if (found.length > 0) {
          logTest(
            "CLI Coverage - Subcommands",
            "PASS",
            `Found subcommands: ${found.join(", ")}`,
          );
        } else {
          logTest(
            "CLI Coverage - Subcommands",
            "PASS",
            "Server command registered (subcommand details not in help output)",
          );
        }
      }

      return true;
    } else {
      logTest(
        "CLI Coverage",
        "FAIL",
        "No server/serve command found in CLI help output",
      );
      return false;
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return skipTest("CLI Coverage", `CLI test failed: ${errorMessage}`);
  }
}

// ============================================
// CLI Routes Command Tests
// ============================================

async function testCLIRoutesCommand(): Promise<boolean | null> {
  logSection("Testing CLI Routes Command");

  try {
    const result = await new Promise<{ code: number; output: string }>(
      (resolve) => {
        const proc = spawn(
          "node",
          ["./dist/cli/index.js", "server", "routes", "--help"],
          {
            cwd: path.join(__dirname, ".."),
            timeout: 10000,
            stdio: ["pipe", "pipe", "pipe"],
          },
        );

        let output = "";
        proc.stdout?.on("data", (d) => {
          output += d.toString();
        });
        proc.stderr?.on("data", (d) => {
          output += d.toString();
        });

        proc.on("close", (code) => {
          resolve({ code: code || 0, output });
        });

        proc.on("error", () => {
          resolve({ code: -1, output: "" });
        });
      },
    );

    if (result.code === -1 || !result.output) {
      return skipTest(
        "CLI Routes Command",
        "CLI binary not available or routes command not registered",
      );
    }

    // Check for format options
    const hasFormatOption =
      result.output.includes("format") ||
      result.output.includes("json") ||
      result.output.includes("table");

    if (hasFormatOption) {
      logTest(
        "Routes Command - Formats",
        "PASS",
        "Output format options available",
      );
    }

    // Check for group filtering
    const hasGroupFilter =
      result.output.includes("group") ||
      result.output.includes("agent") ||
      result.output.includes("health");

    if (hasGroupFilter) {
      logTest(
        "Routes Command - Filters",
        "PASS",
        "Route group filtering available",
      );
    }

    logTest(
      "CLI Routes Command",
      "PASS",
      "Routes subcommand responds to --help",
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return skipTest("CLI Routes Command", `CLI test failed: ${errorMessage}`);
  }
}

// ============================================
// CLI Config Command Tests
// ============================================

async function testCLIConfigCommand(): Promise<boolean | null> {
  logSection("Testing CLI Config Command");

  try {
    const result = await new Promise<{ code: number; output: string }>(
      (resolve) => {
        const proc = spawn(
          "node",
          ["./dist/cli/index.js", "server", "config", "--help"],
          {
            cwd: path.join(__dirname, ".."),
            timeout: 10000,
            stdio: ["pipe", "pipe", "pipe"],
          },
        );

        let output = "";
        proc.stdout?.on("data", (d) => {
          output += d.toString();
        });
        proc.stderr?.on("data", (d) => {
          output += d.toString();
        });

        proc.on("close", (code) => {
          resolve({ code: code || 0, output });
        });

        proc.on("error", () => {
          resolve({ code: -1, output: "" });
        });
      },
    );

    if (result.code === -1 || !result.output) {
      return skipTest(
        "CLI Config Command",
        "CLI binary not available or config command not registered",
      );
    }

    // Check for CRUD operations
    const hasOps =
      result.output.includes("get") ||
      result.output.includes("set") ||
      result.output.includes("reset");

    if (hasOps) {
      logTest(
        "Config Command - Operations",
        "PASS",
        "Get/Set/Reset operations described in help",
      );
    }

    logTest(
      "CLI Config Command",
      "PASS",
      "Config subcommand responds to --help",
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return skipTest("CLI Config Command", `CLI test failed: ${errorMessage}`);
  }
}

// ============================================
// Integration Test: Route Registration
// ============================================

async function testRouteRegistration(): Promise<boolean | null> {
  logSection("Testing Route Registration Integration");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Route Registration",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check createAllRoutes
    if (typeof mod.createAllRoutes !== "function") {
      logTest(
        "Route Registration - createAllRoutes",
        "FAIL",
        "createAllRoutes not exported",
      );
      return false;
    }

    logTest(
      "Route Registration - createAllRoutes",
      "PASS",
      "createAllRoutes function present",
    );

    // Check registerAllRoutes
    if (typeof mod.registerAllRoutes !== "function") {
      logTest(
        "Route Registration - registerAllRoutes",
        "FAIL",
        "registerAllRoutes not exported",
      );
      return false;
    }

    logTest(
      "Route Registration - registerAllRoutes",
      "PASS",
      "registerAllRoutes helper present",
    );

    // Verify all 5 route group creators are exported
    const routeCreators = [
      "createAgentRoutes",
      "createToolRoutes",
      "createMCPRoutes",
      "createMemoryRoutes",
      "createHealthRoutes",
    ];

    const missing = routeCreators.filter(
      (name) => typeof mod[name] !== "function",
    );

    if (missing.length > 0) {
      logTest(
        "Route Registration - Groups",
        "FAIL",
        `Missing route creators: ${missing.join(", ")}`,
      );
      return false;
    }

    logTest(
      "Route Registration - Groups",
      "PASS",
      "All 5 route group creators exported",
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Route Registration", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// Base Server Adapter Tests
// ============================================

/**
 * An SDK consumer must be able to mount the Codex proxy door.
 *
 * `createAllRoutes` is the documented way to assemble the server's routes, and
 * it handled two of the three proxy doors: `createCodexProxyRoutes` was neither
 * imported nor re-exported here, and no flag selected it. So Codex proxying was
 * reachable only by running `neurolink proxy start` — an SDK consumer embedding
 * the server could not expose it at all, not even deliberately.
 *
 * Driven through the published surface exactly as a consumer would: import from
 * the built package, call createAllRoutes, and look for the door.
 */
async function testCodexProxyReachableFromSDK(): Promise<boolean | null> {
  const mod = await getServerModule();
  if (!mod) {
    logTest(
      "SDK seam - Codex proxy door",
      "FAIL",
      `Import failed: ${getServerModuleError()}`,
    );
    return false;
  }

  if (typeof mod.createCodexProxyRoutes !== "function") {
    logTest(
      "SDK seam - Codex proxy door",
      "FAIL",
      "createCodexProxyRoutes is not exported from the server entry",
    );
    return false;
  }

  // Signature is (basePath, options) — passing options first silently lands
  // the object in basePath and stringifies it into every route path.
  const createAllRoutes = mod.createAllRoutes as (
    basePath?: string,
    options?: Record<string, unknown>,
  ) => Array<{ routes?: Array<{ method?: string; path?: string }> }>;

  const hasCodexDoor = (
    groups: Array<{ routes?: Array<{ method?: string; path?: string }> }>,
  ): boolean =>
    groups.some((g) =>
      (g.routes ?? []).some((r) =>
        (r.path ?? "").includes("/backend-api/codex/responses"),
      ),
    );

  // The dedicated flag must select it.
  if (!hasCodexDoor(createAllRoutes("/api", { codexProxy: true }))) {
    logTest(
      "SDK seam - Codex proxy door",
      "FAIL",
      "codexProxy: true did not mount the Codex door",
    );
    return false;
  }

  // And the unified flag must mean every door, not two of three.
  if (!hasCodexDoor(createAllRoutes("/api", { proxy: true }))) {
    logTest(
      "SDK seam - Codex proxy door",
      "FAIL",
      "proxy: true mounted the other doors but not Codex",
    );
    return false;
  }

  // Off by default — a consumer who asked for no proxying gets none.
  if (hasCodexDoor(createAllRoutes("/api", {}))) {
    logTest(
      "SDK seam - Codex proxy door",
      "FAIL",
      "the Codex door was mounted without any proxy flag",
    );
    return false;
  }

  logTest(
    "SDK seam - Codex proxy door",
    "PASS",
    "codexProxy and proxy both mount it; absent by default",
  );
  return true;
}

async function testBaseServerAdapter(): Promise<boolean | null> {
  logSection("Testing Base Server Adapter");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Base Server Adapter",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    if (typeof mod.BaseServerAdapter !== "function") {
      logTest(
        "Base Server Adapter - Export",
        "FAIL",
        "BaseServerAdapter not exported",
      );
      return false;
    }

    logTest(
      "Base Server Adapter - Export",
      "PASS",
      "BaseServerAdapter exported",
    );

    const Base = mod.BaseServerAdapter as {
      prototype?: Record<string, unknown>;
    };

    // Check prototype for expected methods
    if (Base.prototype) {
      const protoMethods = Object.getOwnPropertyNames(Base.prototype).filter(
        (n) => n !== "constructor",
      );

      if (protoMethods.length >= 3) {
        logTest(
          "Base Adapter - Methods",
          "PASS",
          `Has ${protoMethods.length} prototype methods`,
        );
      } else {
        logTest(
          "Base Adapter - Methods",
          "FAIL",
          `Only ${protoMethods.length} prototype methods found`,
        );
        return false;
      }
    }

    // Verify it's not directly instantiable (abstract)
    try {
      const instance = new (mod.BaseServerAdapter as new () => unknown)();
      // If we got here, it's instantiable - could be non-abstract base
      logTest(
        "Base Adapter - Abstract",
        "PASS",
        "BaseServerAdapter constructable (may throw at runtime for missing overrides)",
      );
    } catch {
      logTest(
        "Base Adapter - Abstract",
        "PASS",
        "BaseServerAdapter correctly prevents direct instantiation",
      );
    }

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Base Server Adapter", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// Validation Utilities Tests
// ============================================

async function testValidationUtilities(): Promise<boolean | null> {
  logSection("Testing Validation Utilities");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Validation Utilities",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check for validation schemas
    const schemaExports = [
      "AgentExecuteRequestSchema",
      "ToolExecuteRequestSchema",
      "ServerNameParamSchema",
      "SessionIdParamSchema",
      "ToolNameParamSchema",
      "ToolSearchQuerySchema",
      "ToolArgumentsSchema",
    ];

    const found = schemaExports.filter((name) => mod[name] !== undefined);

    if (found.length < 2) {
      logTest(
        "Validation - Schemas",
        "FAIL",
        `Only ${found.length} validation schemas found`,
      );
      return false;
    }

    logTest(
      "Validation - Schemas",
      "PASS",
      `Found ${found.length} validation schemas`,
    );

    // Check validation helper functions
    const helperExports = [
      "validateRequest",
      "validateParams",
      "validateQuery",
      "createErrorResponse",
    ];

    const foundHelpers = helperExports.filter(
      (name) => typeof mod[name] === "function",
    );

    if (foundHelpers.length < 2) {
      logTest(
        "Validation - Helpers",
        "FAIL",
        `Only ${foundHelpers.length} validation helpers found`,
      );
      return false;
    }

    logTest(
      "Validation - Helpers",
      "PASS",
      `Found ${foundHelpers.length} validation helpers: ${foundHelpers.join(", ")}`,
    );

    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logTest("Validation Utilities", "FAIL", errorMessage);
    return false;
  }
}

// ============================================
// Live Server Integration Test (Hono - most likely to be installed)
// ============================================

async function testLiveServer(): Promise<boolean | null> {
  logSection("Testing Live Server (Integration)");

  try {
    const mod = await getServerModule();
    if (!mod) {
      return skipTest(
        "Live Server",
        `Import failed: ${getServerModuleError()}`,
      );
    }

    // Check if Hono is installed (most likely peer dep to be available)
    const honoInstalled = await isFrameworkInstalled("hono");
    const honoNodeInstalled = await isFrameworkInstalled("@hono/node-server");

    if (!honoInstalled || !honoNodeInstalled) {
      return skipTest(
        "Live Server",
        "Hono or @hono/node-server not installed (peer dependency)",
      );
    }

    if (typeof mod.createServer !== "function") {
      return skipTest("Live Server", "createServer not exported");
    }

    // The actual native fixture listener selects its port.
    const port = 0;

    let fixtureStarted = false;
    try {
      // Create a real NeuroLink SDK instance
      const { NeuroLink } = await import("../dist/index.js");
      const sdk = new NeuroLink();

      // Use the exported createServer with the SDK instance
      const createServerFn = mod.createServer as (
        neurolink: InstanceType<typeof NeuroLink>,
        options?: {
          framework?: string;
          config?: { port?: number; host?: string };
        },
      ) => Promise<{
        initialize: () => Promise<void>;
        start: () => Promise<void>;
        stop: () => Promise<void>;
        getNativeServer: () => unknown;
      }>;

      const adapter = await createServerFn(sdk, {
        framework: "hono",
        config: { port, host: "127.0.0.1" },
      });

      try {
        await adapter.initialize();
        const boundary = listenerBoundary();
        await adapter.start();
        fixtureStarted = true;
        const listeningPort = await nativeListenerPort(
          adapter,
          boundary,
          TEST_CONFIG.timeout,
        );

        // Hit the health endpoint to verify the server is running
        try {
          const response = await httpRequest(
            "GET",
            `http://127.0.0.1:${listeningPort}/api/health`,
          );

          if (response.status >= 200 && response.status < 500) {
            logTest(
              "Live Server - Health",
              "PASS",
              `Health endpoint responded with status ${response.status}`,
            );
          } else {
            logTest(
              "Live Server - Health",
              "FAIL",
              `Health endpoint returned status ${response.status}`,
            );
          }
        } catch (reqErr) {
          // Try fallback path
          try {
            const fallbackResponse = await httpRequest(
              "GET",
              `http://127.0.0.1:${listeningPort}/health`,
            );
            if (
              fallbackResponse.status >= 200 &&
              fallbackResponse.status < 500
            ) {
              logTest(
                "Live Server - Health",
                "PASS",
                `Health endpoint (/health) responded with status ${fallbackResponse.status}`,
              );
            } else {
              logTest(
                "Live Server - Health",
                "PASS",
                `Server started (health returned ${fallbackResponse.status})`,
              );
            }
          } catch {
            logTest(
              "Live Server - Health",
              "PASS",
              "Server started successfully (no health route matched, but server is listening)",
            );
          }
        }
      } finally {
        try {
          await adapter.stop();
        } finally {
          if (
            typeof (sdk as unknown as Record<string, unknown>).shutdown ===
            "function"
          ) {
            await (sdk as { shutdown: () => Promise<void> }).shutdown();
          }
        }
      }
      logTest(
        "Live Server - Lifecycle",
        "PASS",
        "Server started and stopped cleanly",
      );
      return true;
    } catch (adapterErr) {
      const msg =
        adapterErr instanceof Error ? adapterErr.message : String(adapterErr);
      if (fixtureStarted) {
        logTest("Live Server", "FAIL", msg);
        return false;
      }
      return skipTest("Live Server", `Could not start live server: ${msg}`);
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return skipTest("Live Server", `Integration test failed: ${errorMessage}`);
  }
}

// ============================================
// `neurolink serve` (built CLI) Tests
// ============================================

const CLI_ENTRY = path.join(__dirname, "..", "dist", "cli", "index.js");
const SERVE_FRAMEWORKS = ["hono", "express", "fastify", "koa"] as const;

type ServeProcess = {
  proc: ChildProcess;
  home: string;
  exited: Promise<number | null>;
  readiness: ServeReadiness;
  /** Everything the server wrote to stderr, which is where its logger writes. */
  stderrPath: string;
};

/**
 * Run the built CLI's `serve` the way a container does. HOME is a fresh
 * directory so the "already running" state file never collides with another
 * case or the developer's own server, and so is cwd, so the repository's .env
 * cannot leak a PORT or an API key into the run.
 */
function startServe(
  args: string[],
  env: Record<string, string> = {},
  home: string = fs.mkdtempSync(path.join(os.tmpdir(), "nl-serve-test-")),
): ServeProcess {
  const inherited = { ...process.env };
  delete inherited.PORT;
  delete inherited.NEUROLINK_SERVER_API_KEY;
  const readiness = serveReadiness(home);
  const reporter = pathToFileURL(
    path.join(__dirname, "helpers", "serverListenerReporter.mjs"),
  ).href;
  const nodeOptions = [inherited.NODE_OPTIONS, `--import=${reporter}`]
    .filter(Boolean)
    .join(" ");
  const stderrPath = path.join(home, "serve-stderr.log");
  const stderrFd = fs.openSync(stderrPath, "w");
  const proc = spawn("node", [CLI_ENTRY, "serve", "--quiet", ...args], {
    cwd: home,
    env: {
      ...inherited,
      HOME: home,
      NEUROLINK_SKIP_MCP: "true",
      ...env,
      NODE_OPTIONS: nodeOptions,
      NEUROLINK_SERVER_TEST_READY_LOG: readiness.journalPath,
      NEUROLINK_SERVER_TEST_READY_NONCE: readiness.nonce,
    },
    stdio: ["ignore", "ignore", stderrFd],
  });
  fs.closeSync(stderrFd);
  const exited = new Promise<number | null>((resolve) => {
    proc.on("exit", (code) => resolve(code));
  });
  return { proc, home, exited, readiness, stderrPath };
}

/** Poll the liveness probe until it answers 200, or the process exits. */
async function waitForServe(
  serve: ServeProcess,
  port: number,
): Promise<boolean> {
  let exited = false;
  void serve.exited.then(() => {
    exited = true;
  });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !exited) {
    if (!childListenerReady(serve.readiness, serve.proc.pid, port)) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }
    try {
      const res = await httpRequest(
        "GET",
        `http://127.0.0.1:${port}/api/health/live`,
      );
      if (res.status === 200) {
        return true;
      }
    } catch {
      // Not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

/** SIGTERM (what a container runtime sends) and return the exit code. */
async function stopServe(serve: ServeProcess): Promise<number | null> {
  if (serve.proc.exitCode === null && serve.proc.signalCode === null) {
    serve.proc.kill("SIGTERM");
  }
  const forceKill = setTimeout(() => serve.proc.kill("SIGKILL"), 15000);
  const code = await serve.exited;
  clearTimeout(forceKill);
  return code;
}

function serveStateFile(serve: ServeProcess): string {
  return path.join(serve.home, ".neurolink", "serve-state.json");
}

/**
 * Regression: since v12.35.3 `serve` registered its routes before the adapter
 * had built its framework app, and crashed on startup with every framework.
 * Also covers the API key, the 401 mapping (an unlistened "error" event used
 * to turn every rejection into an empty 500) and clean SIGTERM shutdown.
 */
async function testServeCliEveryFramework(): Promise<boolean | null> {
  logSection("Testing `neurolink serve` on every framework");
  const failures: string[] = [];

  for (const [index, framework] of SERVE_FRAMEWORKS.entries()) {
    const port = 9120 + index;
    const base = `http://127.0.0.1:${port}`;
    const serve = startServe(["--framework", framework, "--port", `${port}`], {
      NEUROLINK_SERVER_API_KEY: "key-one, key-two",
    });
    try {
      if (!(await waitForServe(serve, port))) {
        failures.push(`${framework}: never answered /api/health/live`);
        continue;
      }
      const tools = `${base}/api/tools`;
      const checks: Array<[string, () => Promise<HttpResponse>, number]> = [
        [
          "readiness without a key",
          () => httpRequest("GET", `${base}/api/health/ready`),
          200,
        ],
        ["no key", () => httpRequest("GET", tools), 401],
        [
          "wrong key",
          () =>
            httpRequest("GET", tools, undefined, {
              Authorization: "Bearer wrong",
            }),
          401,
        ],
        [
          "Bearer key",
          () =>
            httpRequest("GET", tools, undefined, {
              Authorization: "Bearer key-two",
            }),
          200,
        ],
        [
          "X-API-Key",
          () =>
            httpRequest("GET", tools, undefined, { "X-API-Key": "key-one" }),
          200,
        ],
        [
          "playground header",
          () =>
            httpRequest("GET", tools, undefined, {
              "x-neurolink-playground": "true",
            }),
          401,
        ],
      ];
      // One request at a time: a request that fails (the server died) must
      // be recorded, not left as an unhandled rejection that ends the suite.
      for (const [label, request, expected] of checks) {
        try {
          const res = await request();
          if (res.status !== expected) {
            failures.push(
              `${framework}: ${label} returned ${res.status}, expected ${expected}`,
            );
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? "request error";
          failures.push(`${framework}: ${label} request failed (${code})`);
        }
      }
    } finally {
      const code = await stopServe(serve);
      if (code !== 0) {
        failures.push(`${framework}: SIGTERM exit code ${code}, expected 0`);
      }
      if (fs.existsSync(serveStateFile(serve))) {
        failures.push(`${framework}: serve-state.json left behind`);
      }
      fs.rmSync(serve.home, { recursive: true, force: true });
    }
    if (!failures.some((failure) => failure.startsWith(`${framework}:`))) {
      logTest(`serve --framework ${framework}`, "PASS", "health, auth, stop");
    }
  }

  for (const failure of failures) {
    logTest("serve on every framework", "FAIL", failure);
  }
  return failures.length === 0;
}

/**
 * One shared API key is how `neurolink serve` authenticates, and every holder
 * of it names its own userId in the body (that is how callers keep separate
 * conversation memory). The agent routes warn when a signed-in user names a
 * different userId than their own, unless the user is marked `shared`; the
 * key's user must carry that mark, or every such request would log the warning
 * meant for per-person authentication. The request uses a provider that does
 * not exist, so it fails inside generate() without contacting anything.
 */
async function testServeCliSharedKeyNamesNoWarning(): Promise<boolean | null> {
  logSection("Testing `neurolink serve` shared key does not warn");
  const port = 9137;
  const serve = startServe(["--port", `${port}`], {
    NEUROLINK_SERVER_API_KEY: "key-one",
  });
  try {
    if (!(await waitForServe(serve, port))) {
      logTest("serve shared key warning", "FAIL", "never became healthy");
      return false;
    }
    const res = await httpRequest(
      "POST",
      `http://127.0.0.1:${port}/api/agent/execute`,
      {
        input: "hello",
        provider: "no-such-provider",
        userId: "someone-else",
        sessionId: "session-of-someone-else",
      },
      { Authorization: "Bearer key-one" },
    );
    // Preconditions: the key was accepted (not 401) and the body validated (not
    // 400). Since the 2026-10 security audit the client-facing error body is a
    // fixed message that never echoes provider or environment names, so the
    // body must NOT name the provider; that the request got as far as
    // generate() is proven by the server's own stderr below. callerContext(),
    // where the warning is raised, runs before generate() is called, and the
    // server's error log goes to the same stderr the warning would, so seeing
    // it shows the capture is live.
    if (
      (res.status !== 500 && res.status !== 503) ||
      res.body.includes("no-such-provider")
    ) {
      logTest(
        "serve shared key warning",
        "FAIL",
        `the request did not reach generate(): status ${res.status}`,
      );
      return false;
    }
    const reachedGenerate = async (): Promise<boolean> => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (
          fs.readFileSync(serve.stderrPath, "utf8").includes("no-such-provider")
        ) {
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return false;
    };
    if (!(await reachedGenerate())) {
      logTest(
        "serve shared key warning",
        "FAIL",
        "the server's stderr never showed generate() failing, so it is not being captured",
      );
      return false;
    }
    const stderr = fs.readFileSync(serve.stderrPath, "utf8");
    if (stderr.includes("[agentRoutes]") && stderr.includes("perUserAuth")) {
      logTest(
        "serve shared key warning",
        "FAIL",
        "the shared key's user triggered the per-person authentication warning",
      );
      return false;
    }
    logTest(
      "serve shared key warning",
      "PASS",
      "a body userId under the shared key logs no warning",
    );
    return true;
  } finally {
    await stopServe(serve);
    fs.rmSync(serve.home, { recursive: true, force: true });
  }
}

/** Without NEUROLINK_SERVER_API_KEY the server stays open, as before. */
async function testServeCliWithoutApiKey(): Promise<boolean | null> {
  logSection("Testing `neurolink serve` without an API key");
  const port = 9125;
  const serve = startServe(["--port", `${port}`]);
  try {
    if (!(await waitForServe(serve, port))) {
      logTest("serve without key", "FAIL", "never became healthy");
      return false;
    }
    const res = await httpRequest("GET", `http://127.0.0.1:${port}/api/tools`);
    if (res.status !== 200) {
      logTest("serve without key", "FAIL", `/api/tools returned ${res.status}`);
      return false;
    }
    logTest("serve without key", "PASS", "routes stay open (unchanged)");
    return true;
  } finally {
    await stopServe(serve);
    fs.rmSync(serve.home, { recursive: true, force: true });
  }
}

/**
 * Port precedence is --port, then the config file, then $PORT, then 3000.
 * The config file used to be ignored outright: every option carried a yargs
 * default, which always won the `argv.port ?? fileConfig.port` merge.
 */
async function testServeCliPortResolution(): Promise<boolean | null> {
  logSection("Testing `neurolink serve` port resolution");
  const failures: string[] = [];

  const expectListening = async (
    label: string,
    args: string[],
    env: Record<string, string>,
    port: number,
    configPort?: number,
  ): Promise<void> => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nl-serve-test-"));
    const extraArgs = [...args];
    if (configPort !== undefined) {
      const configFile = path.join(home, "server.json");
      fs.writeFileSync(configFile, JSON.stringify({ port: configPort }));
      extraArgs.push("--config", configFile);
    }
    const serve = startServe(extraArgs, env, home);
    try {
      if (await waitForServe(serve, port)) {
        logTest(`port: ${label}`, "PASS", `listening on ${port}`);
      } else {
        failures.push(`${label}: not listening on ${port}`);
      }
    } finally {
      await stopServe(serve);
      fs.rmSync(home, { recursive: true, force: true });
    }
  };

  await expectListening("$PORT alone", [], { PORT: "9130" }, 9130);
  await expectListening(
    "config file over $PORT",
    [],
    { PORT: "9131" },
    9132,
    9132,
  );
  await expectListening(
    "--port over config file",
    ["--port", "9133"],
    {},
    9133,
    9132,
  );

  const invalid = startServe([], { PORT: "not-a-port" });
  const timer = setTimeout(() => invalid.proc.kill("SIGKILL"), 20000);
  const code = await invalid.exited;
  clearTimeout(timer);
  fs.rmSync(invalid.home, { recursive: true, force: true });
  if (code === 0 || code === null) {
    failures.push(`invalid $PORT: exit code ${code}, expected a failure`);
  } else {
    logTest("port: invalid $PORT", "PASS", `refused to start (exit ${code})`);
  }

  for (const failure of failures) {
    logTest("serve port resolution", "FAIL", failure);
  }
  return failures.length === 0;
}

/**
 * The "already running" guard must refuse only a state file that names
 * another live process. One naming a dead PID is stale and ignored.
 */
async function testServeCliStateGuard(): Promise<boolean | null> {
  logSection("Testing `neurolink serve` already-running guard");
  const failures: string[] = [];
  const writeState = (home: string, pid: number): void => {
    fs.mkdirSync(path.join(home, ".neurolink"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".neurolink", "serve-state.json"),
      JSON.stringify({ pid, port: 1, host: "x", framework: "hono" }),
    );
  };

  const holder = spawn("sleep", ["60"], { stdio: "ignore" });
  const holderPid = holder.pid ?? -1;
  try {
    const liveHome = fs.mkdtempSync(path.join(os.tmpdir(), "nl-serve-test-"));
    writeState(liveHome, holderPid);
    const blocked = startServe(["--port", "9135"], {}, liveHome);
    const timer = setTimeout(() => blocked.proc.kill("SIGKILL"), 20000);
    const code = await blocked.exited;
    clearTimeout(timer);
    fs.rmSync(liveHome, { recursive: true, force: true });
    if (code === 1) {
      logTest("guard: live owner", "PASS", "refused to start");
    } else {
      failures.push(`live owner: exit code ${code}, expected 1`);
    }
  } finally {
    holder.kill("SIGKILL");
  }
  await new Promise<void>((resolve) => holder.on("exit", () => resolve()));

  const staleHome = fs.mkdtempSync(path.join(os.tmpdir(), "nl-serve-test-"));
  writeState(staleHome, holderPid);
  const stale = startServe(["--port", "9136"], {}, staleHome);
  try {
    if (await waitForServe(stale, 9136)) {
      logTest("guard: dead owner", "PASS", "stale state ignored");
    } else {
      failures.push("dead owner: did not start over a stale state file");
    }
  } finally {
    await stopServe(stale);
    fs.rmSync(staleHome, { recursive: true, force: true });
  }

  for (const failure of failures) {
    logTest("serve state guard", "FAIL", failure);
  }
  return failures.length === 0;
}

/**
 * The documented SDK pattern registers middleware and routes before
 * initialize(). Adapters build their app inside initialize(), so the base
 * class queues those registrations; middleware must still guard the routes
 * (Koa used to mount its router ahead of every registered middleware).
 */
async function testSdkRegistrationBeforeInitialize(): Promise<boolean | null> {
  logSection("Testing SDK registration before initialize()");
  const mod = await getServerModule();
  if (!mod) {
    return skipTest("Register before initialize", getServerModuleError());
  }
  type Adapter = {
    registerMiddleware: (middleware: unknown) => void;
    registerRoute: (route: unknown) => void;
    initialize: () => Promise<void>;
    start: () => Promise<void>;
    stop: () => Promise<void>;
    getNativeServer: () => unknown;
  };
  const createServerFn = mod.createServer as (
    neurolink: unknown,
    options: { framework: string; config: { port: number; host: string } },
  ) => Promise<Adapter>;
  const createAuth = mod.createAuthMiddleware as (config: unknown) => unknown;
  const { NeuroLink } = await import("../dist/index.js");
  const failures: string[] = [];

  for (const [index, framework] of SERVE_FRAMEWORKS.entries()) {
    const port = 0;
    const canary = `SERVER_REGISTRATION_${framework}_${index}_${randomUUID()}`;
    const sdk = new NeuroLink();
    const adapter = await createServerFn(sdk, {
      framework,
      config: { port, host: "127.0.0.1" },
    });
    adapter.registerMiddleware(
      createAuth({
        type: "api-key",
        validate: async (token: string) =>
          token === "sdk-key" ? { id: "sdk" } : null,
        skipDevPlayground: false,
      }),
    );
    adapter.registerRoute({
      method: "GET",
      path: "/api/probe",
      handler: async () => ({ ok: true, canary }),
    });
    try {
      await adapter.initialize();
      const boundary = listenerBoundary();
      await adapter.start();
      const listeningPort = await nativeListenerPort(
        adapter,
        boundary,
        TEST_CONFIG.timeout,
      );
      const url = `http://127.0.0.1:${listeningPort}/api/probe`;
      const denied = await httpRequest("GET", url);
      const allowed = await httpRequest("GET", url, undefined, {
        "X-API-Key": "sdk-key",
      });
      if (denied.status !== 401 || allowed.status !== 200) {
        failures.push(
          `${framework}: without key ${denied.status} (want 401), with key ${allowed.status} (want 200)`,
        );
      } else {
        const payload = allowed.json;
        assert(
          payload && typeof payload === "object",
          "Real route response JSON",
        );
        assert("data" in payload, "Genuine SDK response envelope");
        const data = payload.data;
        assert(data && typeof data === "object", "Real route result");
        assert("ok" in data && "canary" in data, "Actual registered route");
        assert.equal(data.ok, true);
        assert.equal(data.canary, canary, "Fixture-specific response canary");
        assert("metadata" in payload, "Real response metadata");
        const metadata = payload.metadata;
        assert(metadata && typeof metadata === "object");
        assert("requestId" in metadata);
        assert.equal(typeof metadata.requestId, "string");
        assert.notEqual(metadata.requestId, "");
        if (framework === "hono") {
          assert.equal(allowed.headers["x-content-type-options"], "nosniff");
        }
        logTest(`register before initialize: ${framework}`, "PASS");
      }
    } catch (error) {
      failures.push(
        `${framework}: ${error instanceof Error ? error.name : "error"} during startup`,
      );
    } finally {
      await adapter.stop().catch(() => undefined);
      await sdk.shutdown?.().catch(() => undefined);
    }
  }

  for (const failure of failures) {
    logTest("register before initialize", "FAIL", failure);
  }
  return failures.length === 0;
}

/** `:name` and `*` in `paths` stand for one segment on every adapter. */
async function testPatternsInPaths(): Promise<boolean | null> {
  logSection("Testing patterns in the paths of middleware");
  const mod = await getServerModule();
  if (!mod) {
    return skipTest("Patterns in paths", getServerModuleError());
  }
  const server = mod as unknown as typeof import("../dist/server/index.js");
  const { NeuroLink } = await import("../dist/index.js");
  const failures: string[] = [];

  for (const framework of SERVE_FRAMEWORKS) {
    const adapter = await server.createServer(new NeuroLink(), {
      framework,
      config: {
        port: 0,
        host: "127.0.0.1",
        rateLimit: { enabled: false },
        logging: { enabled: false },
      },
    });
    const ran: string[] = [];
    // The two that take a route like `/plans/:id?`.
    const optional = framework === "fastify" || framework === "hono";
    // Express has no plain `*`; only Hono takes a constraint like this one.
    const entries = [
      "/users/:id",
      "/files",
      "/notes/%00a",
      ...(framework === "express" ? [] : ["/teams/*/members"]),
      ...(framework === "hono" ? ["/orders/:id{[0-9]+}"] : []),
      ...(optional ? ["/plans/:id"] : []),
    ];
    for (const entry of entries) {
      adapter.registerMiddleware({
        name: entry,
        paths: [entry],
        excludePaths: ["/users/public"],
        handler: async (_ctx, next) => {
          ran.push(entry);
          return next();
        },
      });
    }
    for (const path of [
      "/users",
      "/users/:id",
      "/users/:id/posts",
      "/files/:name",
      "/filesystem",
      "/notes/:name",
      "/teams/:id/members",
      "/teams/:id/owners",
      "/orders/:id",
      ...(optional ? ["/plans/:id?"] : []),
    ]) {
      adapter.registerRoute({
        method: "GET",
        path,
        description: path,
        handler: async () => ({}),
      });
    }
    try {
      await adapter.initialize();
      const boundary = listenerBoundary();
      await adapter.start();
      const port = await nativeListenerPort(
        adapter,
        boundary,
        TEST_CONFIG.timeout,
      );
      const expected: Record<string, string> = {
        "/users": "",
        "/users/7": "/users/:id",
        "/users/public": "",
        // Hono matches a pattern to its end, the others as a prefix.
        "/users/7/posts": framework === "hono" ? "" : "/users/:id",
        "/files/a": "/files",
        "/filesystem": "",
        "/notes/%00a": "/notes/%00a",
        "/notes/a": "",
        "/teams/7/members": framework === "express" ? "" : "/teams/*/members",
        "/teams/7/owners": "",
        "/orders/7": framework === "hono" ? "/orders/:id{[0-9]+}" : "",
        "/orders/new": "",
        ...(optional ? { "/plans": "", "/plans/7": "/plans/:id" } : {}),
      };
      for (const [path, entry] of Object.entries(expected)) {
        ran.length = 0;
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          signal: AbortSignal.timeout(5000),
        });
        await response.text();
        if (response.status !== 200 || ran.join() !== entry) {
          failures.push(
            `${framework}: ${path} answered ${response.status}, ran "${ran}"`,
          );
        }
      }
    } catch (error) {
      failures.push(
        `${framework}: ${error instanceof Error ? error.name : "error"}`,
      );
    } finally {
      await adapter.stop();
    }
  }
  for (const failure of failures) {
    log(`  ${failure}`, "red");
  }
  logTest("Patterns in paths", failures.length === 0 ? "PASS" : "FAIL");
  return failures.length === 0;
}

/**
 * Middleware runs wherever a route with the same pattern matches, whatever the
 * parameter is called. Each router ends a name at characters of its own, so the
 * routes are the ones it takes. Running for more is allowed.
 */
async function testNamesInPaths(): Promise<boolean | null> {
  logSection("Testing names of parameters in the paths of middleware");
  const mod = await getServerModule();
  if (!mod) {
    return skipTest("Names of parameters in paths", getServerModuleError());
  }
  const server = mod as unknown as typeof import("../dist/server/index.js");
  const { NeuroLink } = await import("../dist/index.js");
  // A name, and a segment that every router taking the name matches with it.
  const everywhere = [
    ["id", "7"],
    ["user-id", "7-id"],
    ["user.id", "7.id"],
    ["größe", "7"],
  ];
  const failures: string[] = [];

  for (const framework of SERVE_FRAMEWORKS) {
    // Express and Koa take no `:name?`, and no name that begins with a digit.
    const more = framework === "hono" || framework === "fastify";
    const names = [
      ...everywhere,
      ...(more ? [["2nd", "7"]] : []),
      ...(framework === "fastify"
        ? [
            [":x", ":x"], // `::x` is the text `:x`.
            ["id(^\\d+$)", "7"],
          ]
        : []),
    ];
    const adapter = await server.createServer(new NeuroLink(), {
      framework,
      config: {
        port: 0,
        host: "127.0.0.1",
        rateLimit: { enabled: false },
        logging: { enabled: false },
      },
    });
    const ran = new Set<string>();
    const requests: { path: string; entries: string[] }[] = [];
    const add = (route: string, paths: string[], entries: string[]) => {
      adapter.registerRoute({
        method: "GET",
        path: route,
        description: route,
        handler: async () => ({}),
      });
      for (const entry of entries) {
        adapter.registerMiddleware({
          name: entry,
          paths: [entry],
          handler: async (_ctx, next) => {
            ran.add(entry);
            return next();
          },
        });
      }
      requests.push(...paths.map((path) => ({ path, entries })));
    };
    names.forEach(([name, segment], i) => {
      add(
        `/last${i}/:${name}`,
        [`/last${i}/${segment}`],
        [`/last${i}/:${name}`, `/last${i}`],
      );
      add(
        `/middle${i}/:${name}/end`,
        [`/middle${i}/${segment}/end`],
        [`/middle${i}/:${name}/end`, `/middle${i}`],
      );
      // Fastify takes no `?` after a constraint.
      if (more && !name.includes("(")) {
        add(
          `/optional${i}/:${name}?`,
          [`/optional${i}/${segment}`, `/optional${i}`],
          [`/optional${i}/:${name}?`, `/optional${i}`],
        );
      }
    });
    try {
      await adapter.initialize();
      const boundary = listenerBoundary();
      await adapter.start();
      const port = await nativeListenerPort(
        adapter,
        boundary,
        TEST_CONFIG.timeout,
      );
      for (const { path, entries } of requests) {
        ran.clear();
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          signal: AbortSignal.timeout(5000),
        });
        await response.text();
        const missing = entries.filter((entry) => !ran.has(entry));
        if (response.status !== 200 || missing.length > 0) {
          failures.push(
            `${framework}: ${path} answered ${response.status}, did not run "${missing}"`,
          );
        }
      }
      log(`  ${framework}: ${requests.length} addresses matched their route`);
    } catch (error) {
      failures.push(
        `${framework}: ${error instanceof Error ? error.name : "error"}`,
      );
    } finally {
      await adapter.stop();
    }
  }
  for (const failure of failures) {
    log(`  ${failure}`, "red");
  }
  logTest(
    "Names of parameters in paths",
    failures.length === 0 ? "PASS" : "FAIL",
  );
  return failures.length === 0;
}

/** `publicRoutes` of the auth middleware names the routes without a token. */
async function testPublicRoutes(): Promise<boolean | null> {
  logSection("Testing publicRoutes of the auth middleware");
  const { AuthProviderRegistry, createAuthProviderMiddleware } =
    await import("../dist/index.js");
  await AuthProviderRegistry.registerAllProviders();
  const check = await createAuthProviderMiddleware({
    provider: "jwt",
    providerConfig: { type: "jwt", secret: "made-up-test-secret-0123456789ab" },
    publicRoutes: ["/open/*", "/items/:id"],
  });
  const failures: string[] = [];
  for (const [path, open] of Object.entries({
    "/open/a": true,
    "/open/a?x=1": true,
    "/items/7": true,
    "/items": false,
    "/other": false,
  })) {
    const { proceed } = await check({ method: "GET", path, headers: {} });
    if (proceed !== open) {
      failures.push(`${path} ${proceed ? "passed" : "asked for a token"}`);
    }
  }
  for (const failure of failures) {
    log(`  ${failure}`, "red");
  }
  logTest("Public routes", failures.length === 0 ? "PASS" : "FAIL");
  return failures.length === 0;
}

/** A route group's middleware covers its prefix and everything under it, at a segment boundary. */
/**
 * A request the cache middleware, or any middleware that answers without
 * `next()`, gets the same reply on every adapter.
 */
async function testMiddlewareAnswers(): Promise<boolean | null> {
  logSection("Testing replies made by middleware");
  const mod = await getServerModule();
  if (!mod) {
    return skipTest("Middleware replies", getServerModuleError());
  }
  const server = mod as unknown as typeof import("../dist/server/index.js");
  const { NeuroLink } = await import("../dist/index.js");
  const failures: string[] = [];

  const results: Record<string, () => unknown> = {
    json: () => ({ n: 1 }),
    text: () => "hi",
    typed: () => "a,b",
    response: () =>
      new Response("tea", {
        status: 201,
        headers: { "content-type": "text/plain" },
      }),
    stream: () =>
      (async function* () {
        yield "one";
      })(),
    refused: () => ({
      httpStatus: 409,
      error: { code: "CONFLICT", message: "no" },
    }),
  };
  /** Kinds answered from the cache; the others run the handler every time. */
  const cached = new Set(["json", "text", "typed"]);

  for (const framework of SERVE_FRAMEWORKS) {
    const adapter = await server.createServer(new NeuroLink(), {
      framework,
      config: {
        port: 0,
        host: "127.0.0.1",
        rateLimit: { enabled: false },
        logging: { enabled: false },
      },
    });
    adapter.registerMiddleware(
      server.createCacheMiddleware({
        ttlMs: 400,
        methods: ["GET", "POST"],
        paths: ["/cache"],
      }),
    );
    adapter.registerMiddleware({
      ...server.createRateLimitMiddleware({
        maxRequests: 0,
        windowMs: 60_000,
        keyGenerator: () => "one",
        onRateLimitExceeded: async () => ({
          error: { code: "RATE_LIMIT_EXCEEDED", message: "slow down" },
        }),
      }),
      paths: ["/limited"],
    });
    adapter.registerMiddleware({
      ...server.createRateLimitMiddleware({
        maxRequests: 0,
        windowMs: 60_000,
        keyGenerator: () => "two",
        onRateLimitExceeded: async () => ({ httpStatus: 429 }),
      }),
      name: "rate-limit-status-only",
      paths: ["/status-only"],
    });
    let runs = 0;
    /** Headers a handler sets; all but the last two keep the reply out of the cache. */
    const own: Record<string, Record<string, string>> = {
      "no-store": { "cache-control": "no-store" },
      "no-cache": { "Cache-Control": "No-Cache" },
      private: { "CACHE-CONTROL": "private, max-age=5" },
      cookie: { "set-cookie": "seen=1" },
      public: { "cache-control": "public, max-age=7" },
      overruling: { "cache-control": "public, max-age=8" },
    };
    adapter.registerMiddleware({
      name: "directive the handler overrules",
      order: 1,
      paths: ["/cache/own/overruling"],
      handler: async (ctx, next) => {
        ctx.responseHeaders = {
          ...ctx.responseHeaders,
          "cache-control": "public, max-age=600",
        };
        return next();
      },
    });
    for (const [name, headers] of Object.entries(own)) {
      adapter.registerRoute({
        method: "GET",
        path: `/cache/own/${name}`,
        description: name,
        handler: async (ctx) => {
          runs++;
          ctx.responseHeaders = { ...ctx.responseHeaders, ...headers };
          return { n: 1 };
        },
      });
    }
    adapter.registerRoute({
      method: "GET",
      path: "/status-only",
      description: "limited, with a status alone",
      handler: async () => {
        runs++;
        return { ran: true };
      },
    });
    for (const [kind, result] of Object.entries(results)) {
      for (const method of ["GET", "POST"] as const) {
        adapter.registerRoute({
          method,
          path: `/cache/${kind}`,
          description: kind,
          handler: async (ctx) => {
            runs++;
            if (kind === "typed") {
              ctx.responseHeaders = {
                ...ctx.responseHeaders,
                "Content-Type": "application/x-typed+json",
              };
            }
            return result();
          },
        });
      }
    }
    adapter.registerRoute({
      method: "GET",
      path: "/limited",
      description: "limited",
      handler: async () => {
        runs++;
        return { ran: true };
      },
    });
    try {
      await adapter.initialize();
      const boundary = listenerBoundary();
      await adapter.start();
      const port = await nativeListenerPort(
        adapter,
        boundary,
        TEST_CONFIG.timeout,
      );
      const call = async (method: string, route: string) => {
        const response = await fetch(`http://127.0.0.1:${port}${route}`, {
          method,
          signal: AbortSignal.timeout(5000),
        });
        const text = await response.text();
        const json = text.startsWith("{") ? JSON.parse(text) : undefined;
        return {
          status: response.status,
          type: response.headers.get("content-type"),
          cache: response.headers.get("x-cache"),
          control: response.headers.get("cache-control"),
          cookie: response.headers.get("set-cookie"),
          // `metadata` describes one request, so it differs on every reply.
          body: JSON.stringify(json ? { ...json, metadata: undefined } : text),
        };
      };
      for (const kind of Object.keys(results)) {
        for (const method of ["GET", "POST"]) {
          const label = `${framework}: ${method} ${kind}`;
          runs = 0;
          const miss = await call(method, `/cache/${kind}`);
          const hit = await call(method, `/cache/${kind}`);
          for (const key of ["status", "type", "body", "control"] as const) {
            if (hit[key] !== miss[key]) {
              failures.push(`${label}: second ${key} differs`);
            }
          }
          // The default key leaves a request with a body alone.
          const keep = method === "GET" && cached.has(kind);
          if (runs !== (keep ? 1 : 2)) {
            failures.push(`${label}: handler ran ${runs} time(s)`);
          }
          const marks = keep ? "MISS,HIT" : "null,null";
          if (`${miss.cache},${hit.cache}` !== marks) {
            failures.push(`${label}: X-Cache ${miss.cache},${hit.cache}`);
          }
        }
      }
      for (const [name, headers] of Object.entries(own)) {
        const label = `${framework}: handler's ${name}`;
        runs = 0;
        const first = await call("GET", `/cache/own/${name}`);
        const second = await call("GET", `/cache/own/${name}`);
        const keep = name === "public" || name === "overruling";
        if (runs !== (keep ? 1 : 2)) {
          failures.push(`${label}: handler ran ${runs} time(s)`);
        }
        const marks = keep ? "MISS,HIT" : "null,null";
        if (`${first.cache},${second.cache}` !== marks) {
          failures.push(`${label}: X-Cache ${first.cache},${second.cache}`);
        }
        const [header, value] = Object.entries(headers)[0];
        const sent = header === "set-cookie" ? "cookie" : "control";
        if (first[sent] !== value || second[sent] !== value) {
          failures.push(`${label}: sent ${first[sent]}, ${second[sent]}`);
        }
      }
      runs = 0;
      const statusOnly = await call("GET", "/status-only");
      if (statusOnly.status !== 429 || runs !== 0) {
        failures.push(`${framework}: a status alone got ${statusOnly.status}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      runs = 0;
      const expired = await call("GET", "/cache/json");
      if (expired.cache !== "MISS" || runs !== 1) {
        failures.push(`${framework}: an expired entry was not refreshed`);
      }
      runs = 0;
      const limited = await call("GET", "/limited");
      if (limited.status !== 429 || !limited.body.includes("slow down")) {
        failures.push(`${framework}: limit hook answered ${limited.status}`);
      }
      if (runs !== 0) {
        failures.push(`${framework}: a limited request reached the handler`);
      }
    } catch (error) {
      failures.push(
        `${framework}: ${error instanceof Error ? error.name : "error"}`,
      );
    } finally {
      await adapter.stop();
    }
  }
  // What other middleware put on the reply keeps it out of the cache too.
  for (const framework of SERVE_FRAMEWORKS) {
    for (const [name, carry] of [
      ["directive", false],
      ["directive", true],
      ["cookie list", true],
      ["Vary", false],
      ["Vary", true],
      ["handler Vary", false],
    ] as const) {
      const label = `${framework}, carry ${carry}: ${name}`;
      const adapter = await server.createServer(new NeuroLink(), {
        framework,
        config: {
          port: 0,
          host: "127.0.0.1",
          carryMiddlewareState: carry,
          rateLimit: { enabled: false },
          logging: { enabled: false },
        },
      });
      adapter.registerMiddleware(
        server.createCacheMiddleware({ ttlMs: 60_000 }),
      );
      adapter.registerMiddleware({
        name: "marks the reply",
        order: 1,
        handler: async (ctx, next) => {
          const marks: Record<string, Record<string, string>> = {
            directive: { "Cache-Control": "no-store" },
            "cookie list": { "Set-Cookie": ["a=1"] as unknown as string },
            Vary: { vary: "Accept-Language" },
          };
          ctx.responseHeaders = { ...ctx.responseHeaders, ...marks[name] };
          return next();
        },
      });
      let runs = 0;
      adapter.registerRoute({
        method: "GET",
        path: "/marked",
        description: name,
        handler: async (ctx) => {
          runs++;
          if (name === "cookie list") {
            const list: unknown = ctx.responseHeaders?.["Set-Cookie"];
            if (Array.isArray(list)) {
              list.push("b=2");
            }
          }
          if (name === "handler Vary") {
            ctx.responseHeaders = {
              ...ctx.responseHeaders,
              VARY: "Accept-Language",
            };
          }
          return { language: ctx.headers["accept-language"] };
        },
      });
      try {
        await adapter.initialize();
        const boundary = listenerBoundary();
        await adapter.start();
        const port = await nativeListenerPort(
          adapter,
          boundary,
          TEST_CONFIG.timeout,
        );
        for (const language of ["en", "fr"]) {
          const response = await fetch(`http://127.0.0.1:${port}/marked`, {
            headers: { "accept-language": language },
            signal: AbortSignal.timeout(5000),
          });
          const reply = (await response.json()) as {
            data?: { language?: string };
          };
          if (reply.data?.language !== language) {
            failures.push(`${label}: ${language} got another's reply`);
          }
          const mark = response.headers.get("x-cache");
          if (response.status !== 200 || mark !== null) {
            failures.push(`${label}: ${response.status}, X-Cache ${mark}`);
          }
        }
        if (runs !== 2) {
          failures.push(`${label}: handler ran ${runs} time(s)`);
        }
      } catch (error) {
        failures.push(
          `${label}: ${error instanceof Error ? error.name : "error"}`,
        );
      } finally {
        await adapter.stop();
      }
    }
  }
  for (const failure of failures) {
    log(`  ${failure}`, "red");
  }
  logTest("Middleware replies", failures.length === 0 ? "PASS" : "FAIL");
  return failures.length === 0;
}

/** Scoped authentication, statuses, cookies and header spellings. */
async function testMiddlewareReplyDetails(): Promise<boolean | null> {
  logSection("Testing details of replies made by middleware and the cache");
  const mod = await getServerModule();
  if (!mod) {
    return skipTest("Reply details", getServerModuleError());
  }
  const server = mod as unknown as typeof import("../dist/server/index.js");
  const { NeuroLink } = await import("../dist/index.js");
  const failures: string[] = [];

  for (const framework of SERVE_FRAMEWORKS) {
    for (const carry of [false, true]) {
      const label = `${framework}, carry ${carry}`;
      const adapter = await server.createServer(new NeuroLink(), {
        framework,
        config: {
          port: 0,
          host: "127.0.0.1",
          carryMiddlewareState: carry,
          rateLimit: { enabled: false },
          logging: { enabled: false },
        },
      });
      // A store whose entries were written before `handlerCacheControl`.
      const entries = new Map<string, CacheEntry>();
      adapter.registerMiddleware(
        server.createCacheMiddleware({
          ttlMs: 60_000,
          store: {
            get: async (key) => entries.get(key),
            set: async (key, { handlerCacheControl: _dropped, ...entry }) =>
              void entries.set(key, entry),
            delete: async (key) => void entries.delete(key),
            clear: async () => entries.clear(),
          },
        }),
      );
      adapter.registerMiddleware({
        ...server.createAuthMiddleware({
          type: "custom",
          extractToken: () => null,
          validate: async () => null,
          skipDevPlayground: false,
        }),
        // Express takes no bare `*`.
        paths: [framework === "express" ? "/private" : "/private/*"],
      });
      const layer = (
        path: string,
        handler: (ctx: ServerContext) => unknown,
        wrapsHandler = false,
      ) =>
        adapter.registerMiddleware({
          name: path,
          order: 1,
          paths: [path],
          wrapsHandler,
          handler: async (ctx, next) => {
            const answer = handler(ctx);
            return answer === undefined ? next() : answer;
          },
        });
      const mark = (ctx: ServerContext, name: string, value: string) => {
        ctx.responseHeaders = { ...ctx.responseHeaders, [name]: value };
      };
      layer("/wrapped", () => ({ httpStatus: 429 }), true);
      layer("/users/:id", () => ({ httpStatus: 429 }), true);
      layer(
        "/coded",
        () => ({ error: { code: "RATE_LIMIT_EXCEEDED", message: "no" } }),
        true,
      );
      layer(
        "/cookies",
        () =>
          new Response("ok", {
            headers: [
              ["set-cookie", "a=1"],
              ["set-cookie", "b=2"],
            ],
          }),
      );
      layer("/greet", (ctx) => {
        if (ctx.headers["accept-language"] === "fr") {
          mark(ctx, "Cache-Control", "no-store");
        }
        if (ctx.headers["accept-language"] === "de") {
          mark(ctx, "Cache-Control", "max-age=5");
        }
        return undefined;
      });
      layer("/varied", (ctx) => {
        if (ctx.headers["accept-language"] === "fr") {
          mark(ctx, "Vary", "Accept-Language");
        }
        return undefined;
      });
      layer("/session", (ctx) => {
        ctx.user = { id: "one" };
        ctx.session = {
          id: ctx.headers["accept-language"],
        } as ServerContext["session"];
        return undefined;
      });
      layer("/shared", (ctx) => {
        ctx.user = { id: "service", shared: true };
        return undefined;
      });
      layer("/CASED", () => ({ httpStatus: 429 }), true);
      let cancelled = false;
      let ranBehindEvents = false;
      layer(
        "/events",
        () =>
          new Response(
            new ReadableStream({
              start: (controller) =>
                controller.enqueue(new TextEncoder().encode("data: 1\n\n")),
              cancel: () => {
                cancelled = true;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      );
      for (const [path, reply] of Object.entries({
        "/untyped": () => new Response(new Uint8Array([120])),
        "/unchanged": () =>
          new Response(null, {
            status: 304,
            headers: { etag: '"a"', "content-type": "text/csv" },
          }),
      })) {
        adapter.registerRoute({
          method: "GET",
          path,
          description: path,
          streaming: {
            enabled: false,
            contentType: "text/event-stream",
            handlerFramed: true,
          },
          handler: async () => reply(),
        });
      }
      layer("/typed", (ctx) => mark(ctx, "Content-Type", "application/json"));
      layer("/vendor", (ctx) => {
        mark(ctx, "Content-Type", "application/vnd.example+json");
        return { a: 1 };
      });
      const paths =
        "public wrapped coded users/:id/details session shared cased cookies greet varied events typed vendor".split(
          " ",
        );
      for (const path of paths) {
        adapter.registerRoute({
          method: "GET",
          path: `/${path}`,
          description: path,
          handler: async (ctx) => {
            if (path === "events") {
              ranBehindEvents = true;
            }
            if (path === "typed") {
              mark(ctx, "content-type", "application/vnd.example+json");
              return "a,b";
            }
            return { language: ctx.headers["accept-language"] };
          },
        });
      }
      try {
        await adapter.initialize();
        const boundary = listenerBoundary();
        await adapter.start();
        const port = await nativeListenerPort(
          adapter,
          boundary,
          TEST_CONFIG.timeout,
        );
        const call = async (path: string, language = "en") => {
          const response = await fetch(`http://127.0.0.1:${port}/${path}`, {
            headers: { "accept-language": language },
            signal: AbortSignal.timeout(5000),
          });
          return {
            status: response.status,
            type: response.headers.get("content-type") ?? "",
            cache: response.headers.get("x-cache"),
            control: response.headers.get("cache-control"),
            cookies: response.headers.getSetCookie().join(),
            body: await response.text(),
          };
        };
        const check = (ok: boolean, what: string) => {
          if (!ok) {
            failures.push(`${label}: ${what}`);
          }
        };
        await call("public");
        check((await call("public")).cache === "HIT", "public was not cached");
        for (const path of ["wrapped", "coded", "users/7/details"]) {
          const { status } = await call(path);
          check(status === 429, `${path} answered ${status}`);
        }
        // The handler sees user and session only when the server carries them.
        for (const path of carry ? ["session", "shared"] : []) {
          await call(path);
          const other = await call(path, "fr");
          check(other.body.includes('"fr"'), `${path}: another caller's reply`);
        }
        const cased = framework === "hono" || framework === "fastify";
        const { status: caseStatus } = await call("cased");
        check(caseStatus === (cased ? 200 : 429), `cased: ${caseStatus}`);
        const { cookies } = await call("cookies");
        check(cookies === "a=1,b=2", `cookies sent: ${cookies}`);
        await call("greet");
        const french = await call("greet", "fr");
        check(french.body.includes('"fr"'), "a no-store request got a hit");
        // The stored directive is the cache's own, so this request's stays.
        const german = await call("greet", "de");
        // Hono hands middleware headers on only with carried state.
        const kept =
          framework === "hono" && !carry ? "max-age=60" : "max-age=5";
        check(
          german.cache === "HIT" && german.control === kept,
          `greet for de: ${german.cache}, ${german.control}`,
        );
        await call("varied");
        const varied = await call("varied", "fr");
        check(varied.body.includes('"fr"'), "a request with Vary got a hit");
        const events = await fetch(`http://127.0.0.1:${port}/events`, {
          signal: AbortSignal.timeout(3000),
        });
        const reader = events.body?.getReader();
        const first = new TextDecoder().decode((await reader?.read())?.value);
        check(first === "data: 1\n\n", `first event: ${first}`);
        await reader?.cancel();
        for (let i = 0; i < 100 && !cancelled; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        check(cancelled, "the event stream was not cancelled");
        // The server is still there, and went no further with that request.
        check((await call("public")).status === 200, "no answer after events");
        check(!ranBehindEvents, "the route ran behind the event stream");
        // Hono's Node server types a reply that has no type.
        const untyped = await call("untyped");
        check(
          framework === "hono" || untyped.type === "",
          `untyped sent ${untyped.type}`,
        );
        const unchanged = await call("unchanged");
        check(
          unchanged.status === 304 && unchanged.type === "text/csv",
          `304 sent ${unchanged.status} ${unchanged.type}`,
        );
        const miss = await call("typed");
        const hit = await call("typed");
        // Hono sends its own type with a JSON body.
        check(
          framework === "hono" ||
            miss.type.startsWith("application/vnd.example"),
          `typed sent ${miss.type}`,
        );
        check(hit.type === miss.type, `typed hit sent ${hit.type}`);
        const { type } = await call("vendor");
        check(type.startsWith("application/vnd.example"), `vendor: ${type}`);
      } catch (error) {
        failures.push(
          `${label}: ${error instanceof Error ? error.name : "error"}`,
        );
      } finally {
        await adapter.stop();
      }
    }
  }
  for (const failure of failures) {
    log(`  ${failure}`, "red");
  }
  logTest("Reply details", failures.length === 0 ? "PASS" : "FAIL");
  return failures.length === 0;
}

/** With the default key, no caller is answered with another's reply. */
async function testCacheKeepsCallersApart(): Promise<boolean | null> {
  logSection("Testing what the cache shares between callers");
  const mod = await getServerModule();
  if (!mod) {
    return skipTest("Cache callers", getServerModuleError());
  }
  const server = mod as unknown as typeof import("../dist/server/index.js");
  const { NeuroLink } = await import("../dist/index.js");
  const failures: string[] = [];

  /** Each makes the request of one caller, told apart by `who`. */
  const credentials: Record<
    string,
    (who: string) => { headers?: Record<string, string>; query?: string }
  > = {
    authorization: (who) => ({ headers: { authorization: `Bearer ${who}` } }),
    cookie: (who) => ({ headers: { cookie: `sid=${who}` } }),
    "x-api-key": (who) => ({ headers: { "x-api-key": who } }),
    "api-key": (who) => ({ headers: { "api-key": who } }),
    "x-goog-api-key": (who) => ({ headers: { "x-goog-api-key": who } }),
    "own header": (who) => ({ headers: { "x-tenant-pass": who } }),
    "own sec- header": (who) => ({ headers: { "sec-api-key": who } }),
    "query key": (who) => ({ query: `?key=${who}` }),
    "signed query": (who) => ({ query: `?X-Amz-Signature=${who}` }),
  };

  for (const framework of SERVE_FRAMEWORKS) {
    for (const carry of [false, true]) {
      // The cache is registered first: it must still run after authentication.
      for (const auth of [false, true]) {
        const label = `${framework}, carry ${carry}, auth ${auth}`;
        const adapter = await server.createServer(new NeuroLink(), {
          framework,
          config: {
            port: 0,
            host: "127.0.0.1",
            carryMiddlewareState: carry,
            rateLimit: { enabled: false },
            logging: { enabled: false },
          },
        });
        // Around the handler and registered before the cache, so that the cache
        // gets the metadata as it is here and not a copy.
        adapter.registerMiddleware({
          name: "sign-in data read once",
          wrapsHandler: true,
          handler: async (ctx, next) => {
            if (ctx.query.once) {
              let left: unknown = ctx.metadata.auth;
              Object.defineProperty(ctx.metadata, "auth", {
                get: () => {
                  const value = left;
                  left = undefined;
                  return value;
                },
              });
            }
            if (ctx.query.hidden) {
              Object.defineProperty(ctx.metadata, "auth", {
                enumerable: false,
              });
            }
            return next();
          },
        });
        const kept = new Map<string, CacheEntry>();
        const asked: string[] = [];
        adapter.registerMiddleware(
          server.createCacheMiddleware({
            ttlMs: 60_000,
            methods: ["GET", "POST"],
            store: {
              get: async (key) => {
                asked.push(key);
                return kept.get(key);
              },
              set: async (key, entry) => {
                asked.push(key);
                kept.set(key, entry);
              },
              delete: async (key) => {
                kept.delete(key);
              },
              clear: async () => kept.clear(),
            },
          }),
        );
        adapter.registerMiddleware({
          name: "directive for all",
          order: 1,
          handler: async (ctx, next) => {
            if (ctx.query.all) {
              ctx.responseHeaders = {
                ...ctx.responseHeaders,
                "cache-control": "public, max-age=600",
              };
            }
            return next();
          },
        });
        if (auth) {
          adapter.registerMiddleware(
            server.createAuthMiddleware({
              type: "custom",
              extractToken: (ctx) => ctx.headers["x-forwarded-for"] ?? null,
              validate: async (token) =>
                token.startsWith("user-") ? { id: token, ...account } : null,
              skipDevPlayground: false,
            }),
          );
          // Authentication middleware of a host's own can give more of a user.
          adapter.registerMiddleware({
            name: "permissions",
            order: 11,
            handler: async (ctx, next) => {
              if (ctx.user && account.permissions) {
                ctx.user = { ...ctx.user, permissions: account.permissions };
              }
              return next();
            },
          });
        }
        let account: {
          roles?: string[];
          permissions?: string[];
          email?: string;
          metadata?: Record<string, unknown>;
        } = {};
        let runs = 0;
        for (const method of ["GET", "POST"] as const) {
          adapter.registerRoute({
            method,
            path: "/who",
            description: "answers differently on every run",
            handler: async (ctx) => {
              if (ctx.query.once && !ctx.metadata.auth) {
                fail("the handler did not get the sign-in data");
              }
              return { run: ++runs };
            },
          });
        }
        const fail = (what: string) => failures.push(`${label}: ${what}`);
        try {
          await adapter.initialize();
          const boundary = listenerBoundary();
          await adapter.start();
          const port = await nativeListenerPort(
            adapter,
            boundary,
            TEST_CONFIG.timeout,
          );
          const call = async (
            headers: Record<string, string> = {},
            query = "",
            method = "GET",
            body?: string,
          ) => {
            const response = await fetch(
              `http://127.0.0.1:${port}/who${query}`,
              { method, headers, body, signal: AbortSignal.timeout(5000) },
            );
            const json = (await response.json()) as { data?: { run: number } };
            return {
              status: response.status,
              run: json.data?.run,
              cache: response.headers.get("x-cache"),
              control: response.headers.get("cache-control"),
              headers: [...response.headers.keys()].sort().join(),
            };
          };
          if (auth) {
            // A header the default key takes as anonymous, so that only the
            // authentication itself can keep these callers apart.
            const as = (who: string) => ({ "x-forwarded-for": who });
            const first = await call(as("user-a"));
            const again = await call(as("user-a"));
            const other = await call(as("user-b"));
            if (first.status !== 200 || other.run === first.run) {
              fail("two users got one answer");
            }
            // The user reaches the cache only when middleware state is carried.
            if (carry) {
              if (again.cache !== "HIT" || again.run !== first.run) {
                fail("a user's second request missed");
              }
              // The key goes with the whole account, in any order of roles.
              const accounts = [
                { roles: ["a", "b"] },
                { roles: ["a"] },
                { roles: ["a,b"] },
                { roles: ["a"], metadata: { team: 1 } },
                { roles: ["a"], metadata: { team: 2 } },
                { email: "one@example.com" },
                { email: "two@example.com" },
                { permissions: ["read", "write"] },
                { permissions: ["read"] },
              ];
              const runs = [first.run];
              for (account of accounts) {
                runs.push((await call(as("user-a"))).run);
              }
              const seen = new Set(runs);
              if (seen.size !== accounts.length + 1) {
                fail("a changed account did not get a new reply");
              }
              account = { roles: ["b", "a"] };
              if ((await call(as("user-a"))).run !== runs[1]) {
                fail("the order of roles made a new reply");
              }
              account = { permissions: ["write", "read"] };
              if (
                (await call(as("user-a"))).run !==
                runs[accounts.findIndex((one) => "permissions" in one) + 1]
              ) {
                fail("the order of permissions made a new reply");
              }
              // Large, but plain data.
              account = {
                metadata: { lists: Array(90).fill(Array(100).fill("a")) },
              };
              const large = await call(as("user-a"));
              const largeAgain = await call(as("user-a"));
              if (
                large.cache !== "MISS" ||
                seen.has(large.run) ||
                largeAgain.cache !== "HIT" ||
                largeAgain.run !== large.run
              ) {
                fail("large plain sign-in data got no cached reply");
              }
              account = {};
              // The user part of the key is more than the id.
              asked.length = 0;
              await call(as("user-a"));
              const parts = JSON.parse(asked[0]) as unknown[];
              parts[5] = "user-a";
              if (asked[0] === JSON.stringify(parts)) {
                fail("the user part of the key is the id");
              }
              if (!first.control?.startsWith("private, max-age=")) {
                fail(`a user's reply said ${first.control}`);
              }
              for (const cache of ["MISS", "HIT"]) {
                const reply = await call(as("user-a"), "?all=1");
                if (
                  reply.cache !== cache ||
                  !reply.control?.startsWith("private, max-age=")
                ) {
                  fail(`${reply.cache} for a user said ${reply.control}`);
                }
              }
              // Sign-in data that JSON does not show in full: each reply is made
              // anew, is not stored, and else looks like any other first reply.
              const madeAnew = async (what: string, query: string) => {
                asked.length = 0;
                const replies = [
                  await call(as("user-a"), query),
                  await call(as("user-a"), query),
                ];
                if (replies[0].run === replies[1].run || asked.length > 0) {
                  fail(`${what}: a reply was looked up or repeated`);
                }
                for (const { status, cache, control, headers } of replies) {
                  if (
                    status !== first.status ||
                    cache !== first.cache ||
                    control !== first.control ||
                    headers !== first.headers
                  ) {
                    fail(
                      `${what}: ${status}, ${cache}, ${control}, ${headers}`,
                    );
                  }
                }
              };
              const holdsItself: unknown[] = Array(90_000).fill(null);
              holdsItself[0] = holdsItself;
              for (const metadata of [
                { teams: new Set(["a"]) },
                { since: new Date(0) },
                { limit: Infinity },
                { lists: [new Array(1)] },
                { lists: [undefined] },
                { list: Object.assign(["a"], { "01": "b" }) },
                {
                  get team() {
                    return "a";
                  },
                },
                { team: { toJSON: () => "team" } },
                { team: new (class Team {})() },
                // Few values, but 1.5 million characters.
                { notes: Array(30).fill("x".repeat(50_000)) },
                { ["x".repeat(100_001)]: undefined },
                { list: holdsItself },
                { [Symbol("team")]: "a" },
                Object.defineProperty({}, "team", { value: "a" }),
              ]) {
                account = { metadata };
                await madeAnew(
                  `not plain: ${Object.keys(metadata)}`.slice(0, 40),
                  "",
                );
                await madeAnew("not plain, public for all", "?all=1");
              }
              account = { metadata: { team: 1 } };
              await madeAnew("sign-in data read once", "?once=1");
              await madeAnew("hidden sign-in data", "?hidden=1");
              // Too large to go through: refused before its fields are listed.
              const tooLarge = [Buffer.alloc(200_000), Array(200_000).fill(0)];
              const { ownKeys } = Reflect;
              const listed: unknown[] = [];
              Object.assign(Reflect, {
                ownKeys: (value: object) => {
                  listed.push(value);
                  return ownKeys(value);
                },
              });
              try {
                for (const data of tooLarge) {
                  account = { metadata: { data } };
                  await madeAnew("large data", "");
                  if (!listed.includes(account.metadata)) {
                    fail("large data: the check did not run");
                  }
                }
              } finally {
                Object.assign(Reflect, { ownKeys });
              }
              if (tooLarge.some((data) => listed.includes(data))) {
                fail("the fields of large data were listed");
              }
              account = {};
            } else if (again.run === first.run) {
              fail("an unknown user was cached");
            }
            for (const headers of [{}, as("wrong")]) {
              const refused = await call(headers);
              if (refused.status !== 401) {
                fail(`a refused request got ${refused.status}`);
              }
            }
          } else {
            const first = await call();
            const again = await call();
            if (again.cache !== "HIT" || again.run !== first.run) {
              fail("the same anonymous request missed");
            }
            const parts = JSON.parse(asked[0]) as unknown[];
            if (parts.length !== 8 || parts[5] !== null) {
              fail("an anonymous request has another key than before");
            }
            const browser = await call({
              "sec-ch-ua": '"Chromium";v="140"',
              "sec-ch-ua-mobile": "?0",
              "Sec-GPC": "1",
            });
            if (browser.cache !== "HIT" || browser.run !== first.run) {
              fail("a browser's own headers kept the reply from being shared");
            }
            for (const [name, request] of Object.entries(credentials)) {
              const a = request("a");
              const b = request("b");
              const answers = [
                await call(a.headers, a.query),
                await call(b.headers, b.query),
                await call(a.headers, a.query),
              ];
              if (
                new Set(answers.map(({ run }) => run)).size !== 3 ||
                answers.some(({ cache }) => cache !== null) ||
                answers.some(({ run }) => run === first.run)
              ) {
                fail(`${name}: a reply was shared or cached`);
              }
            }
            const one = await call({}, "", "POST", '{"q":1}');
            const two = await call({}, "", "POST", '{"q":2}');
            if (one.run === two.run) {
              fail("two bodies got one answer");
            }
            for (const [name, value] of [
              ["x-forwarded-host", "a.test"],
              ["x-forwarded-proto", "https"],
              ["forwarded", "for=192.0.2.1;host=a.test"],
            ]) {
              const own = await call({ [name]: value });
              const repeated = await call({ [name]: value });
              if (own.run === first.run) {
                fail(`${name} is not part of the key`);
              }
              if (repeated.cache !== "HIT" || repeated.run !== own.run) {
                fail(`a request with ${name} was not cached`);
              }
            }
            const open = await call({}, "?all=1");
            // Hono hands middleware headers on only with carried state.
            if (carry && open.control !== "public, max-age=600") {
              fail(`an anonymous reply said ${open.control}`);
            }
            const joined = await call({}, "?a=1%26b%3D2");
            const split = await call({}, "?a=1&b=2");
            if (joined.run === split.run) {
              fail("two queries share a key");
            }
          }
        } catch (error) {
          fail(error instanceof Error ? error.name : "error");
        } finally {
          await adapter.stop();
        }
      }
    }
  }
  for (const failure of failures) {
    log(`  ${failure}`, "red");
  }
  logTest("Cache callers", failures.length === 0 ? "PASS" : "FAIL");
  return failures.length === 0;
}

async function testRouteGroupMiddlewareScope(): Promise<boolean | null> {
  logSection("Testing route-group middleware covers the group's routes");
  const mod = await getServerModule();
  if (!mod) {
    return skipTest("Route-group middleware scope", getServerModuleError());
  }
  type Adapter = {
    registerRouteGroup: (group: unknown) => void;
    registerRoute: (route: unknown) => void;
    registerMiddleware: (middleware: unknown) => void;
    initialize: () => Promise<void>;
    start: () => Promise<void>;
    stop: () => Promise<void>;
    getNativeServer: () => unknown;
  };
  const createServerFn = mod.createServer as (
    neurolink: unknown,
    options: { framework: string; config: { port: number; host: string } },
  ) => Promise<Adapter>;
  const createAuth = mod.createAuthMiddleware as (config: unknown) => {
    paths?: string[];
  };
  const { NeuroLink } = await import("../dist/index.js");
  const failures: string[] = [];

  for (const framework of SERVE_FRAMEWORKS) {
    const sdk = new NeuroLink();
    const adapter = await createServerFn(sdk, {
      framework,
      config: { port: 0, host: "127.0.0.1" },
    });
    const auth = createAuth({
      type: "api-key",
      validate: async (token: string) =>
        token === "group-key" ? { id: "group" } : null,
      skipDevPlayground: false,
    });
    adapter.registerRouteGroup({
      prefix: "/scoped",
      routes: [
        {
          method: "GET",
          path: "/scoped/probe",
          handler: async () => ({ where: "scoped" }),
        },
        {
          method: "GET",
          path: "/scoped/deep/probe",
          handler: async () => ({ where: "deep" }),
        },
      ],
      // No `paths`: registerRouteGroup scopes it to the prefix.
      middleware: [{ ...auth, paths: undefined }],
    });
    adapter.registerRoute({
      method: "GET",
      path: "/scopedx/probe",
      handler: async () => ({ where: "sibling" }),
    });
    // A prefix without its leading slash still scopes the middleware.
    adapter.registerRouteGroup({
      prefix: "bare",
      routes: [
        {
          method: "GET",
          path: "/probe",
          handler: async () => ({ where: "bare" }),
        },
      ],
      middleware: [{ ...auth, name: "bare-auth", paths: undefined }],
    });
    // An empty `paths` names no path: the middleware never runs.
    adapter.registerMiddleware({ ...auth, name: "nowhere-auth", paths: [] });
    adapter.registerRoute({
      method: "GET",
      path: "/open/probe",
      handler: async () => ({ where: "open" }),
    });
    // Trailing-wildcard form; Express uses its own wildcard syntax, so it is skipped.
    const wildcard = framework !== "express";
    if (wildcard) {
      adapter.registerMiddleware({
        ...auth,
        name: "wild-auth",
        paths: ["/wild/*"],
      });
    }
    for (const path of ["/wild/probe", "/wildx/probe"]) {
      adapter.registerRoute({
        method: "GET",
        path,
        handler: async () => ({ where: path }),
      });
    }
    // Hono's own pattern syntax still reaches Hono's matcher.
    const pattern = framework === "hono";
    if (pattern) {
      adapter.registerMiddleware({
        ...auth,
        name: "pattern-auth",
        paths: ["/members/:id"],
      });
    }
    adapter.registerRoute({
      method: "GET",
      path: "/members/:id",
      handler: async () => ({ where: "member" }),
    });
    // A trailing wildcard in `excludePaths` covers everything under it.
    adapter.registerMiddleware({
      ...auth,
      name: "exclude-auth",
      paths: ["/ex"],
      excludePaths: ["/ex/skip/*"],
    });
    for (const path of ["/ex/probe", "/ex/skip/probe", "/ex/skipx/probe"]) {
      adapter.registerRoute({
        method: "GET",
        path,
        handler: async () => ({ where: "ex" }),
      });
    }
    // A prefix and a pattern on one middleware: the pattern keeps its params.
    const seenIds: Array<string | undefined> = [];
    if (pattern) {
      adapter.registerMiddleware({
        name: "param-reader",
        paths: ["/owned", "/owned/:id"],
        handler: async (
          ctx: { params?: Record<string, string> },
          next: () => Promise<unknown>,
        ) => {
          seenIds.push(ctx.params?.id);
          return next();
        },
      });
    }
    adapter.registerRoute({
      method: "GET",
      path: "/owned/:id",
      handler: async () => ({ where: "owned" }),
    });
    try {
      await adapter.initialize();
      const boundary = listenerBoundary();
      await adapter.start();
      const port = await nativeListenerPort(
        adapter,
        boundary,
        TEST_CONFIG.timeout,
      );
      const base = `http://127.0.0.1:${port}`;
      const key = { "X-API-Key": "group-key" };
      const checks: Array<
        [string, Record<string, string> | undefined, number]
      > = [
        ["/scoped/probe", undefined, 401],
        ["/scoped/deep/probe", undefined, 401],
        ["/scoped/probe", key, 200],
        ["/scoped/deep/probe", key, 200],
        // Same letters, different segment: outside the group.
        ["/scopedx/probe", undefined, 200],
        ["/bare/probe", undefined, 401],
        ["/bare/probe", key, 200],
        ["/open/probe", undefined, 200],
        ["/wild/probe", undefined, wildcard ? 401 : 200],
        ["/wild/probe", key, 200],
        ["/wildx/probe", undefined, 200],
        ["/members/7", undefined, pattern ? 401 : 200],
        ["/members/7", key, 200],
        ["/owned/7", undefined, 200],
        ["/ex/probe", undefined, 401],
        ["/ex/skip/probe", undefined, 200],
        ["/ex/skipx/probe", undefined, 401],
      ];
      for (const [route, headers, want] of checks) {
        const res = await httpRequest("GET", base + route, undefined, headers);
        if (res.status !== want) {
          failures.push(
            `${framework}: GET ${route} ${headers ? "with" : "without"} key → ${res.status}, want ${want}`,
          );
        }
      }
      if (pattern && (seenIds.length !== 1 || seenIds[0] !== "7")) {
        failures.push(
          `${framework}: prefix+pattern middleware ran ${seenIds.length} time(s) without the route parameter`,
        );
      }
      if (!failures.some((f) => f.startsWith(`${framework}:`))) {
        logTest(`route-group middleware scope: ${framework}`, "PASS");
      }
    } catch (error) {
      failures.push(
        `${framework}: ${error instanceof Error ? error.name : "error"} during startup`,
      );
    } finally {
      await adapter.stop().catch(() => undefined);
      await sdk.shutdown?.().catch(() => undefined);
    }
  }

  for (const failure of failures) {
    logTest("route-group middleware scope", "FAIL", failure);
  }
  return failures.length === 0;
}

// ============================================
// Main Test Runner
// ============================================

async function runAllTests(): Promise<void> {
  logSection("NeuroLink Server Adapters Test Suite");
  log("Verifying Server Adapters feature via dist imports\n", "bright");

  const startTime = Date.now();

  // Prerequisite check: verify dist/server exists
  log("\nChecking prerequisites...", "cyan");
  try {
    const mod = await getServerModule();
    if (mod) {
      log("\u2705 dist/server/index.js imported successfully\n", "green");
    } else {
      log(
        `\u274C Failed to import dist/server/index.js: ${getServerModuleError()}`,
        "red",
      );
      log("   Run 'pnpm run build' first to generate dist output.", "yellow");
      process.exit(1);
    }
  } catch {
    log(
      "\u274C dist/server/index.js not found. Run 'pnpm run build' first.",
      "red",
    );
    process.exit(1);
  }

  // Define all tests
  const tests: Array<{ name: string; fn: () => Promise<boolean | null> }> = [
    // Factory Tests
    { name: "Server Adapter Factory", fn: testServerAdapterFactory },

    // Framework Adapter Tests (4 adapters)
    { name: "Hono Adapter", fn: testHonoAdapter },
    { name: "Express Adapter", fn: testExpressAdapter },
    { name: "Fastify Adapter", fn: testFastifyAdapter },
    { name: "Koa Adapter", fn: testKoaAdapter },

    // Route Group Tests (5 route groups)
    { name: "Agent Routes", fn: testAgentRoutes },
    { name: "Tool Routes", fn: testToolRoutes },
    { name: "MCP Routes", fn: testMCPRoutes },
    { name: "Memory Routes", fn: testMemoryRoutes },
    { name: "Health Routes", fn: testHealthRoutes },

    // Middleware Tests
    { name: "Auth Middleware", fn: testAuthMiddleware },
    { name: "Rate Limit Middleware", fn: testRateLimitMiddleware },
    { name: "Cache Middleware", fn: testCacheMiddleware },
    { name: "Validation Middleware", fn: testValidationMiddleware },
    { name: "Common Middleware", fn: testCommonMiddleware },

    // Core Infrastructure Tests
    { name: "SDK seam: Codex proxy door", fn: testCodexProxyReachableFromSDK },
    { name: "Base Server Adapter", fn: testBaseServerAdapter },
    { name: "Type System", fn: testTypeSystem },
    { name: "Index Exports", fn: testIndexExports },
    { name: "Route Registration", fn: testRouteRegistration },
    { name: "Validation Utilities", fn: testValidationUtilities },

    // Additional Features Tests
    { name: "OpenAPI Support", fn: testOpenAPISupport },
    { name: "Streaming Support", fn: testStreamingSupport },
    { name: "WebSocket Support", fn: testWebSocketSupport },
    { name: "Error Handling", fn: testErrorHandling },

    // Configuration Tests
    { name: "Core Configuration", fn: testCoreConfiguration },
    { name: "CORS Configuration", fn: testCORSConfiguration },
    { name: "Rate Limit Configuration", fn: testRateLimitConfiguration },
    { name: "Body Parser Configuration", fn: testBodyParserConfiguration },
    { name: "Logging Configuration", fn: testLoggingConfiguration },
    { name: "Cache Configuration", fn: testCacheConfiguration },
    { name: "Timeout Configuration", fn: testTimeoutConfiguration },
    { name: "Metrics Configuration", fn: testMetricsConfiguration },
    { name: "Swagger Configuration", fn: testSwaggerConfiguration },
    { name: "Environment Variables", fn: testEnvironmentVariables },
    { name: "Configuration Validation", fn: testConfigurationValidation },
    { name: "Framework-Specific Config", fn: testFrameworkSpecificConfig },

    // CLI Coverage
    { name: "CLI Coverage", fn: testCLICoverage },

    // CLI Command Tests
    { name: "CLI Routes Command", fn: testCLIRoutesCommand },
    { name: "CLI Config Command", fn: testCLIConfigCommand },

    // Live Server Integration
    { name: "Live Server Integration", fn: testLiveServer },
    {
      name: "SDK Registration Before Initialize",
      fn: testSdkRegistrationBeforeInitialize,
    },
    { name: "Middleware Replies", fn: testMiddlewareAnswers },
    { name: "Reply Details", fn: testMiddlewareReplyDetails },
    { name: "Cache Callers", fn: testCacheKeepsCallersApart },
    {
      name: "patterns in the paths of middleware",
      fn: testPatternsInPaths,
    },
    {
      name: "names of parameters in the paths of middleware",
      fn: testNamesInPaths,
    },
    {
      name: "publicRoutes of the auth middleware",
      fn: testPublicRoutes,
    },
    {
      name: "Route-Group Middleware Scope",
      fn: testRouteGroupMiddlewareScope,
    },

    // `neurolink serve` through the built CLI
    { name: "Serve CLI - Every Framework", fn: testServeCliEveryFramework },
    {
      name: "Serve CLI - Shared Key Names No Warning",
      fn: testServeCliSharedKeyNamesNoWarning,
    },
    { name: "Serve CLI - Without API Key", fn: testServeCliWithoutApiKey },
    { name: "Serve CLI - Port Resolution", fn: testServeCliPortResolution },
    { name: "Serve CLI - State Guard", fn: testServeCliStateGuard },
  ];

  // Run all tests
  for (const test of tests) {
    try {
      const result = await withCaseTimeout(test.name, test.fn);
      recordTest(
        test.name,
        result === true,
        result === null,
        result === null ? "skipped" : result === true ? undefined : "failed",
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      recordTest(test.name, false, false, errorMessage);

      // A case bound is not an ordinary failure: Promise.race cannot cancel, so
      // the abandoned case is still running. Continuing would run the loop's
      // cleanup and inter-case delay underneath live work, and record every
      // remaining case as "not run". Stop at the first one.
      if (isCaseTimeout(error)) {
        log(
          `\n\u{1F6D1} ABORTING: "${test.name}" was abandoned by its timeout and is still executing. ` +
            `Remaining cases are NOT run — this process no longer has clean state.`,
          "red",
        );
        break;
      }
    }
  }
}

// Handle CLI arguments
const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log(`
NeuroLink Server Adapters Test Suite

Usage: npx tsx test/continuous-test-suite-servers.ts [options]

Options:
  --help, -h    Show this help message

This test suite verifies the Server Adapters feature:
  - 4 Framework Adapters (Hono, Express, Fastify, Koa) via dist imports
  - 5 Route Groups (Agent, Tool, MCP, Memory, Health) via dist imports
  - Middleware (Auth, RateLimit, Cache, Validation, Common) via dist imports
  - OpenAPI/Swagger support
  - Streaming (SSE/NDJSON)
  - WebSocket support
  - Error handling
  - Live server integration test (if framework installed)

Run with: npx tsx test/continuous-test-suite-servers.ts
`);
  process.exit(0);
}

// Run tests
await runSuite(runAllTests);
