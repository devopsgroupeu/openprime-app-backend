// src/services/usageMetrics.js
// Product usage metrics: registered, new and active users and environments by
// stage, counted in the database on an interval, plus the succeeded jobs
// counted by the worker as they finish. Exported on /metrics as the
// openprime_usage_* metrics (see utils/metrics.js).
//
// The same refresh also counts the sales/marketing views on the Usage
// dashboard: the sign-up-to-push funnel (people, not environments), sign-ups
// per calendar month since the first one (so growth is not limited by how long
// Prometheus keeps data), environments by cloud provider, and the most used
// building blocks (services and Helm charts). All are totals; no metric
// carries anything about a single user.
//
// Internal accounts are told apart from external ones the same way everywhere:
// users whose email is at devopsgroup.sk, plus the addresses listed in
// INTERNAL_USER_EMAILS (comma-separated, case-insensitive). Users without an
// email are external, and so are environments and jobs whose owner row is gone.
//
// The gauges are counted on an interval rather than at scrape time so a slow
// query never holds up a scrape, and a scrape never costs a query. Before the
// first successful refresh they have no value, and a failed refresh keeps the
// previous values: openprime_usage_last_refresh_timestamp_seconds shows how
// fresh they are.
const { QueryTypes } = require("sequelize");
const { logger } = require("../utils/logger");
const { User } = require("../models");
const {
  usageRegisteredUsers,
  usageNewUsers,
  usageActiveUsers,
  usageEnvironments,
  usageFunnelUsers,
  usageSignupsByMonth,
  usageEnvironmentsByProvider,
  usageBuildingBlocks,
  usageJobsSucceededTotal,
  usageLastRefreshSeconds,
} = require("../utils/metrics");

const INTERNAL_EMAIL_DOMAINS = ["devopsgroup.sk"];
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
// A refresh holds one connection of a small pool (5) that the job worker
// needs too, so a stuck query is cut off rather than left to hold it.
const QUERY_TIMEOUT_MS = 30 * 1000;
const WINDOWS = ["7d", "30d"];
const JOB_TYPES = ["generate", "push"];
const ACCOUNTS = ["external", "internal"];
// The environments.provider ENUM (models/Environment.js). Each is exported,
// at zero when unused, so the provider mix always shows all four.
const PROVIDERS = ["aws", "azure", "gcp", "onpremise"];
// Service and chart names are JSONB keys the user's request supplied, and the
// catalog checks them only for AWS and only when Injecto answers. So a name
// becomes a label only if it looks like one, and only the most used of each
// kind are exported: a user cannot add series by inventing names.
const MAX_BUILDING_BLOCKS = 25;
const BUILDING_BLOCK_NAME = "^[A-Za-z][A-Za-z0-9_-]{0,63}$";

// True for a user row (alias u) of an internal account. NULL-safe: a missing
// user (LEFT JOIN) or a NULL email is not internal. Mirrors isInternalEmail.
const INTERNAL_USER = `(u.email IS NOT NULL AND (
    split_part(lower(trim(u.email)), '@', 2) = ANY($domains::text[])
    OR lower(trim(u.email)) = ANY($emails::text[])
  ))`;

// The windowed counts below compare against these. Kept as literals, not
// binds, so each window is a fixed part of the SQL.
const since = (days) => `now() - interval '${days} days'`;

// "Registered" is a users row: created the first time a person uses the app,
// so a Keycloak sign-up that never opened the app is not counted. Deactivated
// accounts are counted.
const USERS_SQL = `
  SELECT
    count(*)::int AS registered,
    count(*) FILTER (WHERE u.created_at >= ${since(30)})::int AS new_30d,
    count(*) FILTER (WHERE u.last_seen_at >= ${since(7)})::int AS active_7d,
    count(*) FILTER (WHERE u.last_seen_at >= ${since(30)})::int AS active_30d
  FROM users u
  WHERE NOT ${INTERNAL_USER}`;

// "generated"/"pushed": the environment's LAST generate/push succeeded (the
// columns hold the last outcome only). Deleted environments are gone from the
// table, so these are counts of what exists now.
const ENVIRONMENTS_SQL = `
  SELECT
    count(*)::int AS created,
    count(*) FILTER (WHERE e.last_generate_status = 'succeeded')::int AS generated,
    count(*) FILTER (WHERE e.last_push_status = 'succeeded')::int AS pushed
  FROM environments e
  LEFT JOIN users u ON u.id = e.user_id
  WHERE NOT ${INTERNAL_USER}`;

// The funnel counts people: each step is the users who have at least one
// existing environment at that stage. Same reading of "generated"/"pushed" as
// ENVIRONMENTS_SQL (the last attempt succeeded). signed_up is "registered".
const FUNNEL_SQL = `
  SELECT
    count(*)::int AS signed_up,
    count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM environments e WHERE e.user_id = u.id
    ))::int AS created_environment,
    count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM environments e
      WHERE e.user_id = u.id AND e.last_generate_status = 'succeeded'
    ))::int AS generated,
    count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM environments e
      WHERE e.user_id = u.id AND e.last_push_status = 'succeeded'
    ))::int AS pushed
  FROM users u
  WHERE NOT ${INTERNAL_USER}`;

// Sign-ups per calendar month (UTC), every month from the first sign-up to the
// current one, months without any included as 0. No rows when there are no
// users (generate_series from NULL).
const SIGNUPS_BY_MONTH_SQL = `
  WITH signups AS (
    SELECT date_trunc('month', u.created_at AT TIME ZONE 'UTC') AS month
    FROM users u
    WHERE NOT ${INTERNAL_USER}
  )
  SELECT to_char(m.month, 'YYYY-MM') AS month, count(s.month)::int AS signups
  FROM generate_series(
    (SELECT min(month) FROM signups),
    date_trunc('month', now() AT TIME ZONE 'UTC'),
    interval '1 month'
  ) AS m(month)
  LEFT JOIN signups s ON s.month = m.month
  GROUP BY m.month
  ORDER BY m.month`;

const PROVIDERS_SQL = `
  SELECT e.provider::text AS provider, count(*)::int AS environments
  FROM environments e
  LEFT JOIN users u ON u.id = e.user_id
  WHERE NOT ${INTERNAL_USER}
  GROUP BY e.provider`;

// services is { <service>: { enabled, ..., helmCharts?: { <chart>: { enabled } } } }.
// A service counts when enabled; a chart when it and its service are enabled.
// Anything not shaped like that (not an object, enabled not true) is skipped
// rather than failing the refresh. Counted per environment, so a chart on two
// Kubernetes services of one environment counts once.
const BUILDING_BLOCKS_SQL = `
  WITH external_environments AS (
    SELECT e.id,
      CASE WHEN jsonb_typeof(e.services) = 'object' THEN e.services ELSE '{}'::jsonb END AS services
    FROM environments e
    LEFT JOIN users u ON u.id = e.user_id
    WHERE NOT ${INTERNAL_USER}
  ),
  enabled_services AS (
    SELECT ee.id, s.key AS name, s.value
    FROM external_environments ee
    CROSS JOIN LATERAL jsonb_each(ee.services) AS s(key, value)
    WHERE s.value -> 'enabled' = 'true'::jsonb
  ),
  blocks AS (
    SELECT 'service' AS kind, es.name, es.id FROM enabled_services es
    UNION ALL
    SELECT 'helm_chart' AS kind, c.key AS name, es.id
    FROM enabled_services es
    CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(es.value -> 'helmCharts') = 'object'
        THEN es.value -> 'helmCharts' ELSE '{}'::jsonb END
    ) AS c(key, value)
    WHERE c.value -> 'enabled' = 'true'::jsonb
  ),
  counted AS (
    SELECT kind, name, count(DISTINCT id)::int AS environments,
      row_number() OVER (PARTITION BY kind ORDER BY count(DISTINCT id) DESC, name) AS rank
    FROM blocks
    WHERE name ~ '${BUILDING_BLOCK_NAME}'
    GROUP BY kind, name
  )
  SELECT kind, name, environments
  FROM counted
  WHERE rank <= ${MAX_BUILDING_BLOCKS}
  ORDER BY kind, rank`;

/** The extra internal addresses from INTERNAL_USER_EMAILS, normalised. */
function internalEmails(raw = process.env.INTERNAL_USER_EMAILS) {
  return (raw || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

/** Whether an email belongs to an internal account (same rule as the SQL). */
function isInternalEmail(email) {
  if (!email) return false;
  const normalised = email.trim().toLowerCase();
  return (
    INTERNAL_EMAIL_DOMAINS.includes(normalised.split("@")[1] || "") ||
    internalEmails().includes(normalised)
  );
}

/** USAGE_METRICS_INTERVAL_MS, or the default when unset or not a sane integer. */
function refreshIntervalMs(raw = process.env.USAGE_METRICS_INTERVAL_MS) {
  if (raw === undefined || raw === "") return DEFAULT_INTERVAL_MS;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1000 || value > 24 * 60 * 60 * 1000) {
    logger.warn("Ignoring invalid USAGE_METRICS_INTERVAL_MS, using the default", {
      value: raw,
      defaultMs: DEFAULT_INTERVAL_MS,
    });
    return DEFAULT_INTERVAL_MS;
  }
  return value;
}

/**
 * Count usage in the database, internal accounts excluded. One read-only
 * transaction: one pool connection, the queries one after another, each cut
 * off after QUERY_TIMEOUT_MS.
 * @param {import("sequelize").Sequelize} sequelize
 */
async function collectUsage(sequelize) {
  return sequelize.transaction(async (transaction) => {
    await sequelize.query("SET TRANSACTION READ ONLY", { transaction });
    await sequelize.query(`SET LOCAL statement_timeout = ${QUERY_TIMEOUT_MS}`, { transaction });
    const options = {
      type: QueryTypes.SELECT,
      bind: { domains: INTERNAL_EMAIL_DOMAINS, emails: internalEmails() },
      transaction,
    };
    const [users] = await sequelize.query(USERS_SQL, options);
    const [environments] = await sequelize.query(ENVIRONMENTS_SQL, options);
    const [funnel] = await sequelize.query(FUNNEL_SQL, options);
    const signupsByMonth = await sequelize.query(SIGNUPS_BY_MONTH_SQL, options);
    const providers = await sequelize.query(PROVIDERS_SQL, options);
    const buildingBlocks = await sequelize.query(BUILDING_BLOCKS_SQL, options);

    const environmentsByProvider = Object.fromEntries(PROVIDERS.map((p) => [p, 0]));
    for (const row of providers) environmentsByProvider[row.provider] = row.environments;

    return {
      registeredUsers: users.registered,
      newUsers: { "30d": users.new_30d },
      activeUsers: { "7d": users.active_7d, "30d": users.active_30d },
      environments: {
        created: environments.created,
        generated: environments.generated,
        pushed: environments.pushed,
      },
      funnel: {
        signed_up: funnel.signed_up,
        created_environment: funnel.created_environment,
        generated: funnel.generated,
        pushed: funnel.pushed,
      },
      signupsByMonth: signupsByMonth.map(({ month, signups }) => ({ month, signups })),
      environmentsByProvider,
      buildingBlocks: buildingBlocks.map(({ kind, name, environments: count }) => ({
        kind,
        name,
        environments: count,
      })),
    };
  });
}

/**
 * Count usage and set the gauges. Never throws: a failure is logged and the
 * gauges keep their previous values.
 * @param {import("sequelize").Sequelize} sequelize
 * @returns {Promise<boolean>} whether the gauges were updated
 */
async function refreshUsageMetrics(sequelize) {
  let usage;
  try {
    usage = await collectUsage(sequelize);
  } catch (error) {
    logger.error("Usage metrics refresh failed", { error: error.message });
    return false;
  }

  usageRegisteredUsers.set(usage.registeredUsers);
  usageNewUsers.set({ window: "30d" }, usage.newUsers["30d"]);
  for (const window of WINDOWS) {
    usageActiveUsers.set({ window }, usage.activeUsers[window]);
  }
  for (const [stage, count] of Object.entries(usage.environments)) {
    usageEnvironments.set({ stage }, count);
  }
  for (const [step, count] of Object.entries(usage.funnel)) {
    usageFunnelUsers.set({ step }, count);
  }
  for (const [provider, count] of Object.entries(usage.environmentsByProvider)) {
    usageEnvironmentsByProvider.set({ provider }, count);
  }
  // Replaced, not added to: a month or block missing from this count (the
  // internal list changed, a block left the top 25) must not keep its old
  // value. Synchronous, so no scrape sees them empty in between.
  usageSignupsByMonth.reset();
  for (const { month, signups } of usage.signupsByMonth) {
    usageSignupsByMonth.set({ month }, signups);
  }
  usageBuildingBlocks.reset();
  for (const { kind, name, environments } of usage.buildingBlocks) {
    usageBuildingBlocks.set({ kind, name }, environments);
  }
  usageLastRefreshSeconds.set(Date.now() / 1000);
  return true;
}

/**
 * Create the succeeded-jobs series at zero, so increase() sees the first job
 * after a restart. Called by the worker when it starts.
 */
function zeroJobSeries() {
  for (const type of JOB_TYPES) {
    for (const account of ACCOUNTS) usageJobsSucceededTotal.inc({ type, account }, 0);
  }
}

/**
 * Count a succeeded generate/push job, labelled by its owner's account kind.
 * A counter rather than a count of the jobs table: deleting an environment
 * deletes its jobs (ON DELETE CASCADE), which would take them out of a count.
 * Never throws and is not awaited by the worker: a failed owner lookup is
 * logged and the job is not counted, and the job's outcome is unaffected.
 * @param {{ type: string, user_id?: string, payload?: object }} job
 */
async function countSucceededJob(job) {
  try {
    const userId = job.user_id ?? job.payload?.environment?.user_id;
    const owner = userId
      ? await User.findOne({ where: { id: userId }, attributes: ["email"] })
      : null;
    const account = isInternalEmail(owner?.email) ? "internal" : "external";
    usageJobsSucceededTotal.inc({ type: job.type, account });
  } catch (error) {
    logger.warn("Could not count a succeeded job in the usage metrics", {
      jobId: job.id,
      error: error.message,
    });
  }
}

let timer = null;
let running = false;
// Bumped by every start and stop, so a refresh still in flight from an earlier
// start never schedules a second chain of refreshes.
let generation = 0;

/**
 * Refresh the usage gauges now and then every interval. The next refresh is
 * scheduled only once the previous one has finished, so they never overlap.
 * Idempotent; the timer never keeps the process alive on its own.
 * @param {object} options
 * @param {import("sequelize").Sequelize} options.sequelize
 */
function startUsageMetrics({ sequelize }) {
  if (running) return;
  running = true;
  const current = ++generation;
  const intervalMs = refreshIntervalMs();

  const tick = async () => {
    await refreshUsageMetrics(sequelize);
    if (current !== generation) return;
    timer = setTimeout(tick, intervalMs);
    timer.unref();
  };
  tick();

  logger.info("Usage metrics enabled", {
    intervalMs,
    internalEmailDomains: INTERNAL_EMAIL_DOMAINS,
    internalEmailCount: internalEmails().length,
  });
}

function stopUsageMetrics() {
  running = false;
  generation += 1;
  if (timer) clearTimeout(timer);
  timer = null;
}

module.exports = {
  INTERNAL_EMAIL_DOMAINS,
  QUERY_TIMEOUT_MS,
  PROVIDERS,
  MAX_BUILDING_BLOCKS,
  collectUsage,
  refreshUsageMetrics,
  startUsageMetrics,
  stopUsageMetrics,
  zeroJobSeries,
  countSucceededJob,
  isInternalEmail,
  internalEmails,
  refreshIntervalMs,
  SQL: {
    users: USERS_SQL,
    environments: ENVIRONMENTS_SQL,
    funnel: FUNNEL_SQL,
    signupsByMonth: SIGNUPS_BY_MONTH_SQL,
    providers: PROVIDERS_SQL,
    buildingBlocks: BUILDING_BLOCKS_SQL,
  },
};
