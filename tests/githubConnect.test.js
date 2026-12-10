// tests/githubConnect.test.js
// Connecting GitHub: the feature flag, the install URL, and the callback,
// which must only attach an installation the person's own GitHub token can
// see, for the OpenPrime user who started the flow.
const request = require("supertest");
const { enableGithubApp, fakeRequest } = require("./helpers/githubApp");
const app = require("../src/server");
const { GithubInstallation } = require("../src/models");
const github = require("../src/services/githubAppService");
const { createState } = require("../src/utils/oauthState");
const { decryptCredentials } = require("../src/utils/credentialCrypto");

// tests/setup.js: userService resolves every caller to user id 1.
const USER_ID = 1;
// The key the backend signs the state with (derived from the encryption key
// when GITHUB_OAUTH_STATE_SECRET is not set).
let SECRET;

let restore;
let created;
beforeEach(() => {
  restore = enableGithubApp();
  SECRET = require("../src/config/githubApp").getGithubAppConfig().stateSecret;
  created = null;
  jest.spyOn(github, "exchangeCode").mockResolvedValue({
    token: "ghu_usertoken000000000000000000000",
    expiresAt: new Date(Date.now() + 8 * 3600e3),
    refreshToken: "ghr_refresh0000000000000000000000",
    refreshExpiresAt: new Date(Date.now() + 1e9),
  });
  jest
    .spyOn(github, "request")
    .mockImplementation(
      fakeRequest({ "GET /user": { data: { id: 555, login: "octo" } } }, github.GithubApiError),
    );
  jest.spyOn(github, "paginate").mockResolvedValue([
    {
      id: 1001,
      account: { login: "acme", type: "Organization", id: 77 },
      repository_selection: "selected",
    },
  ]);
  GithubInstallation.findOne = jest.fn().mockResolvedValue(null);
  GithubInstallation.create = jest.fn(async (values) => {
    created = { id: "11111111-1111-4111-8111-111111111111", ...values };
    return created;
  });
});
afterEach(() => {
  restore();
  jest.restoreAllMocks();
});

// Found by CodeQL on the PR (js/missing-rate-limiting): every route calls
// GitHub, so the router has its own bucket besides the general API limiter.
describe("the GitHub routes' rate limit", () => {
  it("counts every request in a bucket of its own", async () => {
    const res = await request(app).get("/api/github/status").expect(200);
    expect(res.headers["ratelimit-policy"]).toBe("300;w=900");
  });
});

describe("GET /api/github/status", () => {
  it("says whether the feature is on", async () => {
    await request(app).get("/api/github/status").expect(200, { enabled: true });
    restore();
    await request(app).get("/api/github/status").expect(200, { enabled: false });
  });

  it("hides every other route while the feature is off", async () => {
    restore();
    await request(app).get("/api/github/installations").expect(404);
    await request(app).get("/api/github/install-url").expect(404);
  });
});

describe("GET /api/github/install-url", () => {
  it("points at the App's install page with a state for this user", async () => {
    const res = await request(app).get("/api/github/install-url").expect(200);
    expect(res.body.url).toBe(
      `https://github.test/apps/openprime-test/installations/new?state=${encodeURIComponent(res.body.state)}`,
    );
  });
});

describe("GET /api/github/authorize-url", () => {
  // Connect starts here: GitHub's sign-in page works whether or not the App is
  // installed already, while the install page sends an installed account to
  // its settings and never comes back with a code.
  it("points at GitHub's authorization page for the App, with a state for this user", async () => {
    const res = await request(app).get("/api/github/authorize-url").expect(200);
    expect(res.body.url).toBe(
      `https://github.test/login/oauth/authorize?client_id=Iv1.testclient&state=${encodeURIComponent(res.body.state)}`,
    );
    expect(res.body.url).not.toMatch(/redirect_uri/);
  });

  it("is hidden while no App is configured", async () => {
    restore();
    await request(app).get("/api/github/authorize-url").expect(404);
  });
});

describe("POST /api/github/connect without an installation id", () => {
  const body = (overrides = {}) => ({
    code: "the-code",
    state: createState(USER_ID, SECRET),
    ...overrides,
  });

  it("stores every installation the person's token sees", async () => {
    github.paginate.mockResolvedValue([
      { id: 1001, account: { login: "acme", type: "Organization", id: 77 } },
      { id: 1002, account: { login: "octo", type: "User", id: 555 } },
    ]);
    const rows = [];
    GithubInstallation.create = jest.fn(async (values) => {
      const row = { id: `row-${values.installation_id}`, ...values };
      rows.push(row);
      return row;
    });

    const res = await request(app).post("/api/github/connect").send(body()).expect(201);

    expect(rows.map((row) => row.installation_id)).toEqual([1001, 1002]);
    expect(rows.every((row) => row.user_id === USER_ID)).toBe(true);
    expect(res.body.installations.map((item) => item.accountLogin)).toEqual(["acme", "octo"]);
    expect(res.body.installation).toMatchObject({ installationId: 1001 });
    expect(JSON.stringify(res.body)).not.toMatch(/ghu_|ghr_/);
  });

  it("sends the person to install the App when it is installed nowhere", async () => {
    github.paginate.mockResolvedValue([]);

    const res = await request(app).post("/api/github/connect").send(body()).expect(200);

    expect(res.body.needsInstall).toBe(true);
    expect(res.body.installUrl).toMatch(
      /^https:\/\/github\.test\/apps\/openprime-test\/installations\/new\?state=/,
    );
    expect(GithubInstallation.create).not.toHaveBeenCalled();
  });

  it("refuses a state issued to another user", async () => {
    await request(app)
      .post("/api/github/connect")
      .send(body({ state: createState(2, SECRET) }))
      .expect(400);
    expect(github.exchangeCode).not.toHaveBeenCalled();
  });
});

describe("POST /api/github/connect", () => {
  const body = (overrides = {}) => ({
    code: "the-code",
    installationId: 1001,
    state: createState(USER_ID, SECRET),
    setupAction: "install",
    ...overrides,
  });

  it("stores the installation with encrypted tokens and answers without them", async () => {
    const res = await request(app).post("/api/github/connect").send(body()).expect(201);

    expect(res.body.installation).toEqual({
      id: "11111111-1111-4111-8111-111111111111",
      installationId: 1001,
      accountLogin: "acme",
      accountType: "Organization",
      repositorySelection: "selected",
      githubUserLogin: "octo",
      revoked: false,
      settingsUrl: "https://github.test/organizations/acme/settings/installations/1001",
    });
    expect(JSON.stringify(res.body)).not.toMatch(/ghu_|ghr_/);
    expect(created.user_id).toBe(USER_ID);
    expect(created.user_token).not.toMatch(/ghu_/);
    expect(decryptCredentials(created.user_token)).toBe("ghu_usertoken000000000000000000000");
  });

  it("refuses a state that was tampered with", async () => {
    const state = createState(USER_ID, SECRET);
    await request(app)
      .post("/api/github/connect")
      .send(body({ state: `${state.slice(0, -2)}xx` }))
      .expect(400);
    expect(github.exchangeCode).not.toHaveBeenCalled();
  });

  it("refuses a state issued to another user", async () => {
    await request(app)
      .post("/api/github/connect")
      .send(body({ state: createState(2, SECRET) }))
      .expect(400);
  });

  it("refuses an expired state", async () => {
    await request(app)
      .post("/api/github/connect")
      .send(body({ state: createState(USER_ID, SECRET, Date.now() - 11 * 60 * 1000) }))
      .expect(400);
  });

  it("refuses an installation the person's token cannot see", async () => {
    await request(app)
      .post("/api/github/connect")
      .send(body({ installationId: 2002 }))
      .expect(403);
    expect(GithubInstallation.create).not.toHaveBeenCalled();
  });

  it("answers 202 when an organization owner still has to approve the install", async () => {
    const res = await request(app)
      .post("/api/github/connect")
      .send(body({ code: "", installationId: "", setupAction: "request" }))
      .expect(202);
    expect(res.body).toEqual({ pending: true, account: null });
  });

  it("updates the row on reconnect instead of adding a second one", async () => {
    const existing = { id: "row", update: jest.fn(async (v) => Object.assign(existing, v)) };
    GithubInstallation.findOne.mockResolvedValue(existing);
    await request(app).post("/api/github/connect").send(body()).expect(201);
    expect(existing.update).toHaveBeenCalledWith(expect.objectContaining({ revoked_at: null }));
    expect(GithubInstallation.create).not.toHaveBeenCalled();
  });
});

describe("GET /api/github/installations", () => {
  it("lists the caller's connections and flags one GitHub no longer knows", async () => {
    const row = {
      id: "row-1",
      installation_id: 1001,
      account_login: "octo",
      account_type: "User",
      repository_selection: "all",
      github_user_login: "octo",
      revoked_at: null,
      update: jest.fn(async (v) => Object.assign(row, v)),
    };
    GithubInstallation.findAll = jest.fn().mockResolvedValue([row]);
    github.request.mockImplementation(
      fakeRequest({ "GET /app/installations/1001": { status: 404 } }, github.GithubApiError),
    );

    const res = await request(app).get("/api/github/installations").expect(200);
    expect(GithubInstallation.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ where: { user_id: USER_ID } }),
    );
    expect(res.body.installations[0]).toMatchObject({
      id: "row-1",
      accountType: "User",
      revoked: true,
      settingsUrl: "https://github.test/settings/installations/1001",
    });
  });
});

describe("DELETE /api/github/installations/:id", () => {
  it("does not reach another user's connection", async () => {
    GithubInstallation.findOne = jest.fn().mockResolvedValue(null);
    await request(app)
      .delete("/api/github/installations/11111111-1111-4111-8111-111111111111")
      .expect(404);
    expect(GithubInstallation.findOne).toHaveBeenCalledWith({
      where: { id: "11111111-1111-4111-8111-111111111111", user_id: USER_ID },
    });
  });

  it("rejects an id that is not a UUID", async () => {
    await request(app).delete("/api/github/installations/1").expect(400);
  });

  // Found in review 2026-12-09: the other connections of the same GitHub
  // sign-in hold the same token; revoking it broke them too.
  const connectedRow = () => ({
    id: "11111111-1111-4111-8111-111111111111",
    user_id: USER_ID,
    installation_id: 1001,
    account_login: "octo",
    account_type: "User",
    github_user_id: 77,
    user_token: require("../src/utils/credentialCrypto").encryptCredentials("ghu_shared"),
    destroy: jest.fn(),
  });

  it("keeps the token while another connection of the same sign-in uses it", async () => {
    GithubInstallation.findOne = jest.fn().mockResolvedValue(connectedRow());
    GithubInstallation.count = jest.fn().mockResolvedValue(1);
    const revoke = jest.spyOn(github, "revokeUserToken").mockResolvedValue();
    await request(app)
      .delete("/api/github/installations/11111111-1111-4111-8111-111111111111")
      .expect(200);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("revokes the token with the last connection of the sign-in", async () => {
    GithubInstallation.findOne = jest.fn().mockResolvedValue(connectedRow());
    GithubInstallation.count = jest.fn().mockResolvedValue(0);
    const revoke = jest.spyOn(github, "revokeUserToken").mockResolvedValue();
    await request(app)
      .delete("/api/github/installations/11111111-1111-4111-8111-111111111111")
      .expect(200);
    expect(revoke).toHaveBeenCalledWith("ghu_shared");
  });
});
