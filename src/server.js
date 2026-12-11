// src/server.js
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const compression = require("compression");
const rateLimit = require("express-rate-limit");
require("dotenv").config();

const { errorHandler } = require("./middleware/errorHandler");
const { requestLogger } = require("./middleware/requestLogger");
const { httpMetrics, createRouteSeries } = require("./middleware/httpMetrics");
const { logger } = require("./utils/logger");
const { startMetricsServer } = require("./utils/metrics");
const routes = require("./routes");
const { prefetchSigningKeys } = require("./middleware/auth");
const { sequelize, initializeDatabase, closeConnection } = require("./config/database");
const { migrateOnStartup } = require("./config/umzug");
const { startWorker, stopWorker } = require("./services/jobProcessor");
const { startUsageMetrics, stopUsageMetrics } = require("./services/usageMetrics");

// Validate required environment variables
const requiredEnvVars = ["PORT", "FRONTEND_URL"];
for (const envVar of requiredEnvVars) {
  if (!process.env[envVar]) {
    throw new Error(`Missing required environment variable: ${envVar}`);
  }
}

// Fail fast on a malformed credential encryption key. AES-256-GCM needs exactly
// 32 bytes, so the hex form must be 64 characters. Without this the process
// starts happily and every cloud-credential save throws at runtime instead —
// a deploy-time failure is far cheaper to diagnose than a per-request one.
// The value is never logged; only its length is reported.
const encryptionKey = process.env.CREDENTIALS_ENCRYPTION_KEY;
if (!encryptionKey || !/^[0-9a-fA-F]{64}$/.test(encryptionKey)) {
  throw new Error(
    "CREDENTIALS_ENCRYPTION_KEY must be 64 hexadecimal characters (32 bytes for AES-256-GCM); " +
      `got ${encryptionKey ? `${encryptionKey.length} characters` : "no value"}`,
  );
}

// Fail closed if global TLS verification was disabled in production. Setting
// NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks for every
// outbound HTTPS call (Keycloak JWKS, AWS, git, Bedrock), enabling MITM and
// token forgery — never acceptable in a deployed environment.
if (process.env.NODE_ENV === "production" && process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
  throw new Error(
    "NODE_TLS_REJECT_UNAUTHORIZED=0 is not allowed in production (disables all TLS verification). Mount a CA bundle instead.",
  );
}

const app = express();
const PORT = process.env.PORT;

// Trust proxy when running behind ingress/load balancer
// Use 1 to trust only the immediate proxy (more secure than true)
// Production is browser → ALB (target-type ip) → pod: exactly one proxy, which
// appends the address it saw to X-Forwarded-For. req.ip is that last entry;
// anything the client put before it is ignored. Another proxy in front (e.g.
// CloudFront) would make this 2.
app.set("trust proxy", 1);

// RED metrics. First in the chain so rate-limited requests and CORS preflights
// are counted too. The metrics themselves are served on a separate port by
// startMetricsServer(), never by this app (see src/utils/metrics.js).
app.use(httpMetrics);

// Security middleware
app.use(helmet());
app.use(
  cors({
    origin: process.env.FRONTEND_URL,
    credentials: true,
  }),
);

// Rate limiting. Per IP, before authentication: a flood guard, sized for a
// whole office behind one NAT. Signed-in users have their own, tighter budget
// (per user, see src/middleware/auth.js).
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // limit each IP to 1000 requests per windowMs
  message: "Too many requests from this IP, please try again later.",
  // Job status polling (GET /api/jobs/:jobId) is high-frequency (every 2-5s
  // for up to ~5 min). Exempt it from the general bucket; the jobs route has
  // its own generous limiter (see src/routes/jobs.js).
  skip: (req) => req.path.startsWith("/jobs/"),
});

app.use("/api/", limiter);

// Body parsing and compression
app.use(compression());
// The largest legitimate body is ~120 KiB: an environment with every catalog
// service enabled and every field filled to a high bound. 1 MB keeps a wide
// margin (the AI chat resends its history and stays well under it too).
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

// Request logging with correlation ID
app.use(requestLogger);

// Liveness: cheap, dependency-free signal that the process is up.
app.get("/health", (req, res) => {
  res.status(200).json({
    status: "healthy",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// Readiness: Kubernetes routes traffic only when this passes. It verifies the
// database is reachable so a DB outage sheds load (503) instead of returning
// 500s to users.
app.get("/ready", async (req, res) => {
  const log = req.log || logger;
  try {
    await Promise.race([
      sequelize.authenticate(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("readiness check timed out")), 2500),
      ),
    ]);
    res.status(200).json({ status: "ready" });
  } catch (error) {
    log.warn("Readiness check failed", { error: error.message });
    res.status(503).json({ status: "not ready" });
  }
});

// API routes
const API_PREFIX = "/api";
app.use(API_PREFIX, routes);
// Every route's request series at zero, so they exist from the start
// (src/middleware/httpMetrics.js)
createRouteSeries(API_PREFIX, routes.mounts);

// Error handling
app.use(errorHandler);

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

// Initialize database and start server
async function startServer() {
  try {
    // Initialize database connection and models
    await initializeDatabase();
    logger.info("Database initialized successfully");

    // Apply (dev) or validate (prod) schema migrations before serving traffic
    await migrateOnStartup();

    // Load Keycloak's signing keys before the first request needs them. Not
    // fatal: a failure is logged and retried on demand (requests answer 503
    // until the keys are in).
    await prefetchSigningKeys();

    // Prometheus metrics on their own port, in-cluster only
    startMetricsServer({ sequelize });

    // Start the server
    const server = app.listen(PORT, () => {
      logger.info(`OpenPrime Backend running on port ${PORT}`);
      logger.info("Database: PostgreSQL connected and ready");
    });

    // Async job worker (generate/push). In-process by default; disable with
    // WORKER_ENABLED=false (e.g. when running a dedicated worker process).
    // The product usage gauges go with it (src/services/usageMetrics.js): in
    // production the dedicated worker pod exports them, so the API replicas
    // do not each count the same numbers.
    if (process.env.WORKER_ENABLED !== "false") {
      startWorker();
      startUsageMetrics({ sequelize });
    }

    // Graceful shutdown: stop claiming new jobs, drain in-flight work, requeue
    // anything still running (the async job model makes this safe — a long git
    // push is no longer glued to an HTTP request).
    const shutdown = async (signal) => {
      logger.info(`${signal} received, shutting down gracefully`);
      stopUsageMetrics();
      await stopWorker();
      server.close(async () => {
        await closeConnection();
        logger.info("Process terminated");
        process.exit(0);
      });
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));

    // Crash visibility. Node already terminates on an unhandled rejection, so
    // without these the pod restarts with no record of why - the log line, not
    // the exit, is the point. State is undefined after either event, so we let
    // the process die and Kubernetes start a clean one rather than continuing.
    const exitOnFatal = (event) => (err) => {
      logger.error(`${event}, exiting`, {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      // Give the transport a tick to flush; stdout to a pipe is async in Node,
      // so exiting in the same turn can drop the line we just wrote. Not
      // unref'd on purpose - the timer must hold the loop open long enough to
      // guarantee exit code 1 rather than a natural exit 0.
      setTimeout(() => process.exit(1), 100);
    };

    process.on("unhandledRejection", exitOnFatal("Unhandled promise rejection"));
    process.on("uncaughtException", exitOnFatal("Uncaught exception"));
  } catch (error) {
    logger.error("Failed to start server:", error);
    process.exit(1);
  }
}

// Only start server if this file is run directly (not imported)
if (require.main === module) {
  startServer();
}

module.exports = app;
