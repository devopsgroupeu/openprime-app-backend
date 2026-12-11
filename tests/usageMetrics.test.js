// tests/usageMetrics.test.js
// Product usage metrics: gauges counted in the database on an interval and the
// succeeded-jobs counter, internal accounts told apart, exported on /metrics.
// The SQL itself runs against a real Postgres in usagePostgres.test.js.
const { once } = require("events");
const request = require("supertest");
const { QueryTypes } = require("sequelize");
const { register, startMetricsServer, stopMetricsServer } = require("../src/utils/metrics");
const {
  SQL,
  QUERY_TIMEOUT_MS,
  MAX_BUILDING_BLOCKS,
  collectUsage,
  refreshUsageMetrics,
  startUsageMetrics,
  stopUsageMetrics,
  countSucceededJob,
  isInternalEmail,
  internalEmails,
  refreshIntervalMs,
} = require("../src/services/usageMetrics");
const { User } = require("../src/models");
const { executeJob, startWorker, stopWorker } = require("../src/services/jobProcessor");
const jobService = require("../src/services/jobService");
const { logger } = require("../src/utils/logger");

// What each query returns, keyed like SQL.
const ROWS = {
  users: [{ registered: 42, new_30d: 7, active_7d: 5, active_30d: 12 }],
  environments: [{ created: 30, generated: 18, pushed: 9 }],
  funnel: [{ signed_up: 42, created_environment: 20, generated: 14, pushed: 6 }],
  signupsByMonth: [
    { month: "2026-10", signups: 15 },
    { month: "2026-11", signups: 0 },
    { month: "2026-12", signups: 27 },
  ],
  providers: [
    { provider: "aws", environments: 26 },
    { provider: "gcp", environments: 4 },
  ],
  buildingBlocks: [
    { kind: "helm_chart", name: "argocd", environments: 11 },
    { kind: "service", name: "eks", environments: 12 },
    { kind: "service", name: "vpc", environments: 25 },
  ],
};

// Stands in for Sequelize: runs the transaction callback with a marker
// transaction and answers the two queries. `hold` makes every transaction wait
// until released, to keep a refresh in flight.
function fakeSequelize(rows = ROWS) {
  const transaction = { id: "tx" };
  const fake = {
    transaction: jest.fn(async (callback) => {
      if (fake.hold) await fake.hold;
      return callback(transaction);
    }),
    query: jest.fn(async (sql) => {
      const name = Object.keys(SQL).find((key) => SQL[key] === sql);
      if (name) return rows[name];
      if (sql.startsWith("SET ")) return [];
      throw new Error(`unexpected query: ${sql}`);
    }),
    transactionUsed: transaction,
  };
  return fake;
}

async function valueOf(name, labels = {}) {
  const { values } = await register.getSingleMetric(name).get();
  const match = values.find((v) =>
    Object.entries(labels).every(([key, value]) => v.labels[key] === value),
  );
  return match ? match.value : undefined;
}

beforeEach(() => {
  register.resetMetrics();
  jest.clearAllMocks();
  delete process.env.INTERNAL_USER_EMAILS;
  delete process.env.USAGE_METRICS_INTERVAL_MS;
});

afterEach(() => {
  stopUsageMetrics();
});

describe("internal accounts", () => {
  it.each(Object.keys(SQL))("the %s query leaves out internal users", (name) => {
    expect(SQL[name]).toMatch(/WHERE NOT \(u\.email IS NOT NULL AND/);
    expect(SQL[name]).toContain("split_part(lower(trim(u.email)), '@', 2) = ANY($domains::text[])");
    expect(SQL[name]).toContain("lower(trim(u.email)) = ANY($emails::text[])");
  });

  it("binds devopsgroup.sk and the configured addresses to every query", async () => {
    process.env.INTERNAL_USER_EMAILS = " Tester@Example.com, ,qa@partner.io ";
    const sequelize = fakeSequelize();

    await collectUsage(sequelize);

    const counts = sequelize.query.mock.calls.filter(([sql]) => !sql.startsWith("SET "));
    expect(counts).toHaveLength(Object.keys(SQL).length);
    for (const [, options] of counts) {
      expect(options).toEqual({
        type: QueryTypes.SELECT,
        bind: { domains: ["devopsgroup.sk"], emails: ["tester@example.com", "qa@partner.io"] },
        transaction: sequelize.transactionUsed,
      });
    }
  });

  it("parses INTERNAL_USER_EMAILS case-insensitively, ignoring blanks", () => {
    expect(internalEmails("A@B.sk,,  c@d.io ")).toEqual(["a@b.sk", "c@d.io"]);
    expect(internalEmails("")).toEqual([]);
    expect(internalEmails(undefined)).toEqual([]);
  });

  it("tells an internal email apart the way the SQL does", () => {
    process.env.INTERNAL_USER_EMAILS = "contractor@partner.io";

    expect(isInternalEmail("dev@devopsgroup.sk")).toBe(true);
    expect(isInternalEmail(" Dev@DevOpsGroup.SK ")).toBe(true);
    expect(isInternalEmail("Contractor@Partner.io")).toBe(true);
    expect(isInternalEmail("x@notdevopsgroup.sk")).toBe(false);
    expect(isInternalEmail("x@mail.devopsgroup.sk")).toBe(false);
    expect(isInternalEmail("someone@example.com")).toBe(false);
    expect(isInternalEmail(null)).toBe(false);
    expect(isInternalEmail("")).toBe(false);
  });
});

describe("collectUsage", () => {
  it("runs read-only, with a statement timeout, in one transaction, one query at a time", async () => {
    const sequelize = fakeSequelize();
    let inFlight = 0;
    let maxInFlight = 0;
    const answer = sequelize.query.getMockImplementation();
    sequelize.query.mockImplementation(async (...args) => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return answer(...args);
    });

    await collectUsage(sequelize);

    expect(sequelize.transaction).toHaveBeenCalledTimes(1);
    expect(sequelize.query.mock.calls.map(([sql]) => sql)).toEqual([
      "SET TRANSACTION READ ONLY",
      `SET LOCAL statement_timeout = ${QUERY_TIMEOUT_MS}`,
      SQL.users,
      SQL.environments,
      SQL.funnel,
      SQL.signupsByMonth,
      SQL.providers,
      SQL.buildingBlocks,
    ]);
    for (const [, options] of sequelize.query.mock.calls) {
      expect(options.transaction).toBe(sequelize.transactionUsed);
    }
    expect(maxInFlight).toBe(1);
  });

  it("returns every provider, at zero when it has no environments", async () => {
    const usage = await collectUsage(fakeSequelize());

    expect(usage.environmentsByProvider).toEqual({ aws: 26, azure: 0, gcp: 4, onpremise: 0 });
  });
});

describe("building blocks query", () => {
  it("only lets a name become a label if it looks like one, and only the top ones", () => {
    expect(SQL.buildingBlocks).toContain("WHERE name ~ '^[A-Za-z][A-Za-z0-9_-]{0,63}$'");
    expect(SQL.buildingBlocks).toContain(`WHERE rank <= ${MAX_BUILDING_BLOCKS}`);
    expect(MAX_BUILDING_BLOCKS).toBe(25);
  });
});

describe("refreshUsageMetrics", () => {
  it("sets every gauge from the counts", async () => {
    await expect(refreshUsageMetrics(fakeSequelize())).resolves.toBe(true);

    expect(await valueOf("openprime_usage_registered_users")).toBe(42);
    expect(await valueOf("openprime_usage_new_users", { window: "30d" })).toBe(7);
    expect(await valueOf("openprime_usage_active_users", { window: "7d" })).toBe(5);
    expect(await valueOf("openprime_usage_active_users", { window: "30d" })).toBe(12);
    expect(await valueOf("openprime_usage_environments", { stage: "created" })).toBe(30);
    expect(await valueOf("openprime_usage_environments", { stage: "generated" })).toBe(18);
    expect(await valueOf("openprime_usage_environments", { stage: "pushed" })).toBe(9);
    for (const [step, value] of Object.entries(ROWS.funnel[0])) {
      expect(await valueOf("openprime_usage_funnel_users", { step })).toBe(value);
    }
    expect(await valueOf("openprime_usage_signups_by_month", { month: "2026-10" })).toBe(15);
    expect(await valueOf("openprime_usage_signups_by_month", { month: "2026-11" })).toBe(0);
    expect(await valueOf("openprime_usage_signups_by_month", { month: "2026-12" })).toBe(27);
    expect(await valueOf("openprime_usage_environments_by_provider", { provider: "aws" })).toBe(26);
    expect(await valueOf("openprime_usage_environments_by_provider", { provider: "azure" })).toBe(
      0,
    );
    expect(await valueOf("openprime_usage_building_blocks", { kind: "service", name: "vpc" })).toBe(
      25,
    );
    expect(
      await valueOf("openprime_usage_building_blocks", { kind: "helm_chart", name: "argocd" }),
    ).toBe(11);
    expect(await valueOf("openprime_usage_last_refresh_timestamp_seconds")).toBeCloseTo(
      Date.now() / 1000,
      -1,
    );
  });

  it("replaces the monthly and building-block series rather than keeping old ones", async () => {
    await refreshUsageMetrics(fakeSequelize());
    await refreshUsageMetrics(
      fakeSequelize({
        ...ROWS,
        signupsByMonth: [{ month: "2026-12", signups: 30 }],
        buildingBlocks: [{ kind: "service", name: "eks", environments: 13 }],
      }),
    );

    const series = async (name) =>
      (await register.getSingleMetric(name).get()).values.map((v) => [v.labels, v.value]);
    expect(await series("openprime_usage_signups_by_month")).toEqual([[{ month: "2026-12" }, 30]]);
    expect(await series("openprime_usage_building_blocks")).toEqual([
      [{ kind: "service", name: "eks" }, 13],
    ]);
  });

  it("keeps the previous values and the refresh time when a refresh fails", async () => {
    await refreshUsageMetrics(fakeSequelize());
    const refreshedAt = await valueOf("openprime_usage_last_refresh_timestamp_seconds");
    const failing = { transaction: jest.fn().mockRejectedValue(new Error("db down")) };

    await expect(refreshUsageMetrics(failing)).resolves.toBe(false);

    expect(await valueOf("openprime_usage_registered_users")).toBe(42);
    expect(await valueOf("openprime_usage_signups_by_month", { month: "2026-12" })).toBe(27);
    expect(await valueOf("openprime_usage_building_blocks", { kind: "service", name: "eks" })).toBe(
      12,
    );
    expect(await valueOf("openprime_usage_last_refresh_timestamp_seconds")).toBe(refreshedAt);
    expect(logger.error).toHaveBeenCalledWith("Usage metrics refresh failed", {
      error: "db down",
    });
  });

  it("exports no counts before the first successful refresh, rather than zeros", async () => {
    // beforeEach resets the shared registry (which zeroes unlabelled gauges),
    // so load fresh copies of both modules.
    let fresh;
    let refresh;
    jest.isolateModules(() => {
      fresh = require("../src/utils/metrics").register;
      refresh = require("../src/services/usageMetrics").refreshUsageMetrics;
    });

    await refresh({ transaction: jest.fn().mockRejectedValue(new Error("db down")) });

    const text = await fresh.metrics();
    expect(text).toContain("# TYPE openprime_usage_registered_users gauge");
    expect(text).not.toMatch(/^openprime_usage_(registered|new|active)_users/m);
    expect(text).not.toMatch(/^openprime_usage_environments\{/m);
    expect(text).not.toMatch(
      /^openprime_usage_(funnel_users|signups_by_month|environments_by_provider|building_blocks)\{/m,
    );
    // Never refreshed: the dashboard reads this as "no data yet".
    expect(text).toMatch(/^openprime_usage_last_refresh_timestamp_seconds 0$/m);
  });
});

describe("startUsageMetrics", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("refreshes at once and then every interval, until stopped", async () => {
    process.env.USAGE_METRICS_INTERVAL_MS = "60000";
    const sequelize = fakeSequelize();

    startUsageMetrics({ sequelize });
    startUsageMetrics({ sequelize }); // idempotent
    await jest.advanceTimersByTimeAsync(0);
    expect(sequelize.transaction).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(60000);
    expect(sequelize.transaction).toHaveBeenCalledTimes(2);

    stopUsageMetrics();
    await jest.advanceTimersByTimeAsync(120000);
    expect(sequelize.transaction).toHaveBeenCalledTimes(2);
  });

  it("defaults to every 5 minutes", async () => {
    const sequelize = fakeSequelize();

    startUsageMetrics({ sequelize });
    await jest.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
    expect(sequelize.transaction).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(sequelize.transaction).toHaveBeenCalledTimes(2);
  });

  it("never starts a refresh while the previous one is still running", async () => {
    process.env.USAGE_METRICS_INTERVAL_MS = "60000";
    const sequelize = fakeSequelize();
    let release;
    sequelize.hold = new Promise((resolve) => (release = resolve));

    startUsageMetrics({ sequelize });
    await jest.advanceTimersByTimeAsync(10 * 60000); // ten intervals, one slow refresh
    expect(sequelize.transaction).toHaveBeenCalledTimes(1);

    sequelize.hold = null;
    release();
    await jest.advanceTimersByTimeAsync(0);
    expect(await valueOf("openprime_usage_registered_users")).toBe(42);
    // The next one is an interval after the slow one finished.
    await jest.advanceTimersByTimeAsync(59999);
    expect(sequelize.transaction).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(sequelize.transaction).toHaveBeenCalledTimes(2);
  });

  it("does not schedule another refresh when stopped during one", async () => {
    const sequelize = fakeSequelize();
    let release;
    sequelize.hold = new Promise((resolve) => (release = resolve));

    startUsageMetrics({ sequelize });
    stopUsageMetrics();
    release();
    await jest.advanceTimersByTimeAsync(0);

    expect(jest.getTimerCount()).toBe(0);
  });

  it("keeps one chain of refreshes when restarted during a refresh", async () => {
    process.env.USAGE_METRICS_INTERVAL_MS = "60000";
    const sequelize = fakeSequelize();
    let release;
    sequelize.hold = new Promise((resolve) => (release = resolve));

    startUsageMetrics({ sequelize });
    stopUsageMetrics();
    startUsageMetrics({ sequelize });
    sequelize.hold = null;
    release();
    await jest.advanceTimersByTimeAsync(0);
    expect(sequelize.transaction).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(60000);
    expect(sequelize.transaction).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(1);
  });

  it.each(["abc", "0", "999", "1.5", "-5", "99999999999"])(
    "falls back to the default interval for USAGE_METRICS_INTERVAL_MS=%s",
    (value) => {
      expect(refreshIntervalMs(value)).toBe(5 * 60 * 1000);
    },
  );

  it("never logs the configured addresses", () => {
    process.env.INTERNAL_USER_EMAILS = "someone@example.com";

    startUsageMetrics({ sequelize: fakeSequelize() });

    expect(JSON.stringify(logger.info.mock.calls)).not.toContain("someone@example.com");
    expect(logger.info).toHaveBeenCalledWith(
      "Usage metrics enabled",
      expect.objectContaining({ internalEmailCount: 1 }),
    );
  });
});

describe("succeeded jobs counter", () => {
  const job = (overrides = {}) => ({
    id: "job-1",
    type: "generate",
    user_id: "user-1",
    attempts: 1,
    max_attempts: 3,
    payload: { environment: { id: "env-1", user_id: "user-1" } },
    ...overrides,
  });
  const counted = (type, account) =>
    valueOf("openprime_usage_jobs_succeeded_total", { type, account });

  beforeEach(() => {
    User.findOne = jest.fn().mockResolvedValue({ email: "someone@example.com" });
  });

  it("counts a job by its owner's account kind", async () => {
    await countSucceededJob(job());
    User.findOne.mockResolvedValue({ email: "dev@devopsgroup.sk" });
    await countSucceededJob(job({ type: "push" }));

    expect(await counted("generate", "external")).toBe(1);
    expect(await counted("push", "internal")).toBe(1);
    expect(User.findOne).toHaveBeenCalledWith({
      where: { id: "user-1" },
      attributes: ["email"],
    });
  });

  it("counts a job whose owner row is gone as external", async () => {
    User.findOne.mockResolvedValue(null);

    await countSucceededJob(job({ user_id: null, payload: {} }));

    expect(await counted("generate", "external")).toBe(1);
  });

  it("logs, does not count and does not throw when the owner lookup fails", async () => {
    User.findOne.mockRejectedValue(new Error("db down"));

    await expect(countSucceededJob(job())).resolves.toBeUndefined();

    expect(await counted("generate", "external")).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not count a succeeded job in the usage metrics",
      { jobId: "job-1", error: "db down" },
    );
  });

  it("is counted by the worker when a job succeeds, and only then", async () => {
    await executeJob(job());
    await new Promise((resolve) => setImmediate(resolve)); // not awaited by the worker

    expect(await counted("generate", "external")).toBe(1);
    expect(jobService.markSucceeded).toHaveBeenCalled();
  });

  it("never fails a succeeded job, even when counting it fails", async () => {
    User.findOne.mockRejectedValue(new Error("db down"));

    await executeJob(job());
    await new Promise((resolve) => setImmediate(resolve));

    expect(jobService.markSucceeded).toHaveBeenCalled();
    expect(jobService.markFailed).not.toHaveBeenCalled();
    expect(jobService.markForRetry).not.toHaveBeenCalled();
  });

  it("creates every series at zero when the worker starts", async () => {
    await startWorker();
    await stopWorker();

    const { values } = await register.getSingleMetric("openprime_usage_jobs_succeeded_total").get();
    expect(values.map((v) => `${v.labels.type} ${v.labels.account}`).sort()).toEqual([
      "generate external",
      "generate internal",
      "push external",
      "push internal",
    ]);
    expect(values.every((v) => v.value === 0)).toBe(true);
  });
});

describe("on /metrics", () => {
  afterEach(async () => {
    delete process.env.METRICS_PORT;
    await stopMetricsServer();
  });

  it("serves the usage metrics on the metrics port", async () => {
    process.env.METRICS_PORT = "0";
    const server = startMetricsServer();
    if (!server.listening) await once(server, "listening");
    await refreshUsageMetrics(fakeSequelize());
    User.findOne = jest.fn().mockResolvedValue({ email: "someone@example.com" });
    await countSucceededJob({ id: "job-1", type: "generate", user_id: "user-1" });

    const { text } = await request(`http://127.0.0.1:${server.address().port}`)
      .get("/metrics")
      .expect(200);

    expect(text).toContain("# TYPE openprime_usage_registered_users gauge");
    expect(text).toContain("openprime_usage_registered_users 42");
    expect(text).toContain('openprime_usage_active_users{window="7d"} 5');
    expect(text).toContain('openprime_usage_environments{stage="pushed"} 9');
    expect(text).toContain('openprime_usage_funnel_users{step="pushed"} 6');
    expect(text).toContain('openprime_usage_signups_by_month{month="2026-12"} 27');
    expect(text).toContain('openprime_usage_environments_by_provider{provider="onpremise"} 0');
    expect(text).toContain('openprime_usage_building_blocks{kind="service",name="eks"} 12');
    expect(text).toContain("# TYPE openprime_usage_jobs_succeeded_total counter");
    expect(text).toContain(
      'openprime_usage_jobs_succeeded_total{type="generate",account="external"} 1',
    );
  });
});
