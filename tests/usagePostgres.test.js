// tests/usagePostgres.test.js
// The usage metrics' SQL and the last_seen_at migration against a real
// Postgres: PGlite (Postgres compiled to WebAssembly) behind its wire-protocol
// server in a child process (tests/helpers/pgliteServer.js), reached through
// the real Sequelize and pg driver. The
// other tests mock the database, so this is where the internal-account filter,
// the bind parameters and the migration are run for real.
//
// tests/setup.js mocks src/config/database, so this file builds its own
// Sequelize instance and its own Umzug over src/migrations.
const { spawn } = require("child_process");
const net = require("net");
const path = require("path");
const Sequelize = require("sequelize");
const { Umzug, SequelizeStorage } = require("umzug");
const { collectUsage, PROVIDERS } = require("../src/services/usageMetrics");

const NEW_MIGRATION = "20261209120000-add-user-last-seen-at.js";
const migration = require(`../src/migrations/${NEW_MIGRATION}`);

jest.setTimeout(60000);

let server;
let sequelize;
let migrator;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
    probe.on("error", reject);
  });
}

const select = (sql) => sequelize.query(sql, { type: Sequelize.QueryTypes.SELECT });
const ago = (days) => `now() - interval '${days} days'`;
const id = (prefix, n) => `${prefix}-0000-0000-0000-${String(n).padStart(12, "0")}`;

async function addUser(n, email, { createdDaysAgo = 100, lastLoginDaysAgo = null } = {}) {
  const lastLogin = lastLoginDaysAgo === null ? "NULL" : ago(lastLoginDaysAgo);
  await sequelize.query(
    `INSERT INTO users (id, keycloak_id, username, email, last_login, created_at, updated_at)
     VALUES ($id, $kc, $name, $email, ${lastLogin}, ${ago(createdDaysAgo)}, ${ago(createdDaysAgo)})`,
    { bind: { id: id("11111111", n), kc: `kc-${n}`, name: `user-${n}`, email } },
  );
  return id("11111111", n);
}

async function addEnvironment(
  n,
  userId,
  { generate = null, push = null, provider = "aws", services = {} } = {},
) {
  await sequelize.query(
    `INSERT INTO environments
       (id, name, user_id, last_generate_status, last_push_status, provider, services)
     VALUES ($id, $name, $userId, $generate, $push, $provider, $services::jsonb)`,
    {
      bind: {
        id: id("22222222", n),
        name: `env-${n}`,
        userId,
        generate,
        push,
        provider,
        services: JSON.stringify(services),
      },
    },
  );
}

// The UTC calendar month (YYYY-MM) `days` days ago.
function monthOf(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

// Every month from `first` to the current month, each with its sign-ups.
function monthsFrom(first, signupsDaysAgo) {
  const counts = {};
  for (const days of signupsDaysAgo) counts[monthOf(days)] = (counts[monthOf(days)] || 0) + 1;
  const months = [];
  const cursor = new Date(`${first}-01T00:00:00Z`);
  const last = monthOf(0);
  while (cursor.toISOString().slice(0, 7) <= last) {
    const month = cursor.toISOString().slice(0, 7);
    months.push({ month, signups: counts[month] || 0 });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

beforeAll(async () => {
  const port = await freePort();
  server = spawn(process.execPath, [path.join(__dirname, "helpers/pgliteServer.js"), port], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (chunk) => chunk.toString().includes("ready") && resolve());
    server.on("exit", (code) => reject(new Error(`PGlite server exited with ${code}`)));
  });

  sequelize = new Sequelize("postgres", "postgres", "postgres", {
    host: "127.0.0.1",
    port,
    dialect: "postgres",
    logging: false,
    define: { timestamps: true, underscored: true, freezeTableName: true },
  });
  migrator = new Umzug({
    migrations: {
      glob: ["../src/migrations/*.js", { cwd: __dirname }],
      resolve({ name, path: filepath, context }) {
        const m = require(path.resolve(filepath));
        return {
          name,
          up: () => m.up({ context, sequelize, Sequelize }),
          down: () => m.down({ context, sequelize, Sequelize }),
        };
      },
    },
    context: sequelize.getQueryInterface(),
    storage: new SequelizeStorage({ sequelize }),
    logger: undefined,
  });

  // Every migration before the new one, then data as production has it. An
  // older migration reports on the console; keep the test output clean.
  const all = await migrator.pending();
  const index = all.findIndex((m) => m.name === NEW_MIGRATION);
  const log = jest.spyOn(console, "log").mockImplementation(() => {});
  try {
    await migrator.up({ to: all[index - 1].name });
  } finally {
    log.mockRestore();
  }
});

afterAll(async () => {
  await sequelize?.close();
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.stdin.end();
    await exited;
  }
});

afterEach(() => {
  delete process.env.INTERNAL_USER_EMAILS;
});

describe("migration add-user-last-seen-at", () => {
  it("adds last_seen_at, starting existing users from last_login", async () => {
    await addUser(1, "seen@example.com", { lastLoginDaysAgo: 3 });
    await addUser(2, "never@example.com");

    await migrator.up({ to: NEW_MIGRATION });

    const rows = await select(
      "SELECT keycloak_id, last_seen_at = last_login AS from_login, last_seen_at FROM users ORDER BY keycloak_id",
    );
    expect(rows).toEqual([
      expect.objectContaining({ keycloak_id: "kc-1", from_login: true }),
      expect.objectContaining({ keycloak_id: "kc-2", last_seen_at: null }),
    ]);
  });

  it("can run again after a partial or repeated run without failing", async () => {
    const qi = sequelize.getQueryInterface();

    await expect(migration.up({ context: qi, Sequelize })).resolves.toBeUndefined();
  });

  it("goes down, twice without failing, and up again", async () => {
    const qi = sequelize.getQueryInterface();
    const column = () =>
      select(
        "SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'last_seen_at'",
      );

    await migration.down({ context: qi, Sequelize });
    await migration.down({ context: qi, Sequelize });
    expect(await column()).toHaveLength(0);

    await migration.up({ context: qi, Sequelize });
    expect(await column()).toHaveLength(1);
  });

  it("leaves no migration pending", async () => {
    expect(await migrator.pending()).toEqual([]);
  });
});

describe("collectUsage", () => {
  const users = {};

  beforeAll(async () => {
    await sequelize.query("DELETE FROM environments");
    await sequelize.query("DELETE FROM users");
    const seen = (days) => `UPDATE users SET last_seen_at = ${ago(days)} WHERE keycloak_id = $kc`;
    // External users
    users.old = await addUser(1, "old@example.com", { createdDaysAgo: 100 });
    users.recent = await addUser(2, "  Recent@Example.COM ", { createdDaysAgo: 10 });
    users.noEmail = await addUser(3, null, { createdDaysAgo: 5 });
    users.lookalike = await addUser(4, "x@notdevopsgroup.sk", { createdDaysAgo: 40 });
    // Internal users
    users.staff = await addUser(5, "dev@devopsgroup.sk", { createdDaysAgo: 2 });
    users.staffCase = await addUser(6, " Dev2@DevOpsGroup.SK ", { createdDaysAgo: 2 });
    users.listed = await addUser(7, "contractor@partner.io", { createdDaysAgo: 2 });

    await sequelize.query(seen(1), { bind: { kc: "kc-1" } });
    await sequelize.query(seen(20), { bind: { kc: "kc-2" } });
    await sequelize.query(seen(45), { bind: { kc: "kc-4" } });
    for (const kc of ["kc-5", "kc-6", "kc-7"]) await sequelize.query(seen(0), { bind: { kc } });

    await addEnvironment(1, users.old, {
      generate: "succeeded",
      push: "succeeded",
      services: {
        vpc: { enabled: true },
        eks: {
          enabled: true,
          helmCharts: { argocd: { enabled: true }, loki: { enabled: false } },
        },
        rds: { enabled: false },
      },
    });
    await addEnvironment(2, users.recent, {
      generate: "succeeded",
      push: "failed",
      provider: "gcp",
      services: {
        vpc: { enabled: true },
        // Charts of a disabled service do not count.
        eks: { enabled: false, helmCharts: { argocd: { enabled: true } } },
        // Not a name, not an object, not a boolean: skipped.
        "Robert'); DROP TABLE users;--": { enabled: true },
        s3: "not an object",
        lambda: { enabled: "true" },
        aks: { enabled: true, helmCharts: ["not", "an", "object"] },
      },
    });
    await addEnvironment(3, users.recent, { generate: "failed", services: [] });
    await addEnvironment(4, null, {
      generate: "succeeded",
      provider: "azure",
      services: {
        // The same chart on two Kubernetes services counts once.
        eks: { enabled: true, helmCharts: { argocd: { enabled: true }, loki: { enabled: true } } },
        aks: { enabled: true, helmCharts: { argocd: { enabled: true } } },
      },
    }); // owner gone: counted
    await addEnvironment(5, users.staff, {
      generate: "succeeded",
      push: "succeeded",
      provider: "onpremise",
      services: { vpc: { enabled: true }, msk: { enabled: true } },
    });
    await addEnvironment(6, users.listed, { generate: "succeeded", provider: "gcp" });
  });

  it("counts users and environments, leaving out devopsgroup.sk and INTERNAL_USER_EMAILS", async () => {
    process.env.INTERNAL_USER_EMAILS = "other@example.org, CONTRACTOR@partner.io";

    await expect(collectUsage(sequelize)).resolves.toEqual({
      registeredUsers: 4, // old, recent, no email, lookalike
      newUsers: { "30d": 2 }, // recent, no email
      activeUsers: { "7d": 1, "30d": 2 }, // old; + recent
      environments: { created: 4, generated: 3, pushed: 1 },
      // People, not environments: recent's two environments count once.
      funnel: { signed_up: 4, created_environment: 2, generated: 2, pushed: 1 },
      signupsByMonth: monthsFrom(monthOf(100), [100, 10, 5, 40]),
      environmentsByProvider: { aws: 2, azure: 1, gcp: 1, onpremise: 0 },
      buildingBlocks: [
        { kind: "helm_chart", name: "argocd", environments: 2 }, // 1, 4
        { kind: "helm_chart", name: "loki", environments: 1 }, // 4
        { kind: "service", name: "aks", environments: 2 }, // 2, 4
        { kind: "service", name: "eks", environments: 2 }, // 1, 4
        { kind: "service", name: "vpc", environments: 2 }, // 1, 2
      ],
    });
  });

  it("exports at most the top 25 building blocks of each kind", async () => {
    const services = {};
    for (let i = 0; i < 30; i += 1)
      services[`svc${String(i).padStart(2, "0")}`] = { enabled: true };
    await addEnvironment(7, users.old, { services });
    try {
      const { buildingBlocks } = await collectUsage(sequelize);
      const names = buildingBlocks.filter((b) => b.kind === "service").map((b) => b.name);

      expect(names).toHaveLength(25);
      // The most used first, then by name.
      expect(names.slice(0, 3)).toEqual(["aks", "eks", "vpc"]);
      expect(names.slice(3, 5)).toEqual(["svc00", "svc01"]);
    } finally {
      await sequelize.query(`DELETE FROM environments WHERE id = '${id("22222222", 7)}'`);
    }
  });

  it("knows every provider the environments table allows", async () => {
    const rows = await select(`
      SELECT e.enumlabel AS provider
      FROM pg_enum e
      JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = (
        SELECT udt_name FROM information_schema.columns
        WHERE table_name = 'environments' AND column_name = 'provider'
      )
      ORDER BY e.enumsortorder`);

    expect(rows.map((r) => r.provider)).toEqual(PROVIDERS);
  });

  it("binds an empty address list when INTERNAL_USER_EMAILS is not set", async () => {
    const usage = await collectUsage(sequelize);

    expect(usage.registeredUsers).toBe(5); // the listed contractor is external now
    expect(usage.environments.created).toBe(5);
  });
});

describe("collectUsage with nothing to count", () => {
  it("returns no months, no blocks and zeros", async () => {
    await sequelize.query("DELETE FROM environments");
    await sequelize.query("DELETE FROM users");

    const usage = await collectUsage(sequelize);

    expect(usage.signupsByMonth).toEqual([]);
    expect(usage.buildingBlocks).toEqual([]);
    expect(usage.funnel).toEqual({ signed_up: 0, created_environment: 0, generated: 0, pushed: 0 });
    expect(usage.environmentsByProvider).toEqual({ aws: 0, azure: 0, gcp: 0, onpremise: 0 });
  });
});
