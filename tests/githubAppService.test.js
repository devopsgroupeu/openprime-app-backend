// tests/githubAppService.test.js
// The GitHub client: the App JWT, scoped and cached installation tokens, the
// stored user token and its refresh, and how GitHub failures are mapped.
jest.mock("axios");
const axios = require("axios");
const jwt = require("jsonwebtoken");
const { enableGithubApp, APP_PRIVATE_KEY, APP_PUBLIC_KEY } = require("./helpers/githubApp");
const github = require("../src/services/githubAppService");
const { encryptCredentials, decryptCredentials } = require("../src/utils/credentialCrypto");

let restore;
beforeEach(() => {
  restore = enableGithubApp();
  github.clearTokenCache();
  axios.mockReset();
  axios.post = jest.fn();
  axios.delete = jest.fn();
});
afterEach(() => restore());

const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

function installationRow(overrides = {}) {
  const row = {
    id: "inst-row-1",
    user_token: encryptCredentials("ghu_currentusertoken000000000000"),
    user_token_expires_at: new Date(Date.now() + 60 * 60 * 1000),
    refresh_token: encryptCredentials("ghr_refreshtoken00000000000000000"),
    refresh_token_expires_at: new Date(Date.now() + 1e9),
    revoked_at: null,
    ...overrides,
  };
  row.update = jest.fn(async (values) => Object.assign(row, values));
  return row;
}

describe("appJwt", () => {
  it("is an RS256 JWT issued by the App, valid for under 10 minutes", () => {
    const token = github.appJwt();
    const claims = jwt.verify(token, APP_PUBLIC_KEY, { algorithms: ["RS256"] });
    expect(claims.iss).toBe("4242");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    expect(claims.iat).toBeLessThan(Date.now() / 1000);
  });

  // Reported 2026-12-09: the key pasted into a secret store as one line (its
  // line breaks gone) failed every GitHub call with "secretOrPrivateKey must be
  // an asymmetric key when using RS256".
  it.each([
    ["without line breaks", (pem) => pem.replace(/\n/g, "")],
    ["with spaces for line breaks", (pem) => pem.trim().replace(/\n/g, " ")],
    ["with escaped line breaks", (pem) => pem.replace(/\n/g, "\\n")],
  ])("signs with a key stored %s", (_, flatten) => {
    process.env.GITHUB_APP_PRIVATE_KEY = flatten(APP_PRIVATE_KEY);
    const token = github.appJwt();
    expect(jwt.verify(token, APP_PUBLIC_KEY, { algorithms: ["RS256"] }).iss).toBe("4242");
  });
});

describe("installationToken", () => {
  it("scopes the token to the repository and permissions asked for, and caches it", async () => {
    axios.mockResolvedValue({
      status: 201,
      data: { token: "ghs_minted000000000000000000000", expires_at: inAnHour(), permissions: {} },
    });
    const scope = { repositoryIds: [7], permissions: { contents: "write" } };
    const first = await github.installationToken(99, scope);
    const second = await github.installationToken(99, scope);

    expect(first.token).toBe("ghs_minted000000000000000000000");
    expect(second).toBe(first);
    expect(axios).toHaveBeenCalledTimes(1);
    const call = axios.mock.calls[0][0];
    expect(call.url).toBe("https://api.github.test/app/installations/99/access_tokens");
    expect(call.data).toEqual({ repository_ids: [7], permissions: { contents: "write" } });
    expect(call.headers.Authorization).toMatch(/^Bearer ey/);
  });

  it("mints again for another scope", async () => {
    axios.mockResolvedValue({
      status: 201,
      data: { token: "ghs_minted000000000000000000000", expires_at: inAnHour() },
    });
    await github.installationToken(99, { repositoryIds: [7] });
    await github.installationToken(99, { repositoryIds: [8] });
    expect(axios).toHaveBeenCalledTimes(2);
  });

  it("asks the user to reconnect when the App was uninstalled", async () => {
    axios.mockRejectedValue({ response: { status: 404, data: { message: "Not Found" } } });
    await expect(github.installationToken(99)).rejects.toMatchObject({
      status: 409,
      publicCode: "GITHUB_RECONNECT_REQUIRED",
      permanent: true,
    });
  });
});

describe("request error mapping", () => {
  it("turns a validation failure into a 400 that is not retried", async () => {
    axios.mockRejectedValue({
      response: { status: 422, data: { message: "Validation Failed", errors: [{ code: "x" }] } },
    });
    await expect(
      github.request({ token: "t", path: "/x", operation: "repos" }),
    ).rejects.toMatchObject({ status: 400, githubStatus: 422, permanent: true });
  });

  // Found in review 2026-12-09: GitHub's 401 (a token revoked on GitHub)
  // went to the browser as OpenPrime's own 401, which signs the user out of
  // OpenPrime. It asks to connect GitHub again instead.
  it("turns GitHub's 401 into a reconnect, never a 401 of OpenPrime", async () => {
    axios.mockRejectedValue({ response: { status: 401, data: { message: "Bad credentials" } } });
    await expect(
      github.request({ token: "t", path: "/x", operation: "repos" }),
    ).rejects.toMatchObject({
      status: 409,
      publicCode: "GITHUB_RECONNECT_REQUIRED",
      githubStatus: 401,
    });
  });

  it("turns an exhausted rate limit into a retryable 503", async () => {
    axios.mockRejectedValue({
      response: {
        status: 403,
        headers: { "x-ratelimit-remaining": "0" },
        data: { message: "API rate limit exceeded" },
      },
    });
    const error = await github
      .request({ token: "t", path: "/x", operation: "repos" })
      .catch((e) => e);
    expect(error.status).toBe(503);
    expect(error.permanent).toBe(false);
    expect(error.response.status).toBe(503);
  });

  it("never carries a token in its message", async () => {
    axios.mockRejectedValue({
      response: { status: 500, data: { message: "bad ghs_abcdefghijklmnopqrstuvwxyz0123" } },
    });
    const error = await github
      .request({ token: "t", path: "/x", operation: "repos" })
      .catch((e) => e);
    expect(error.message).not.toMatch(/ghs_abcdef/);
  });
});

describe("userToken", () => {
  it("returns the stored token while it is valid", async () => {
    const row = installationRow();
    await expect(github.userToken(row)).resolves.toBe("ghu_currentusertoken000000000000");
    expect(axios.post).not.toHaveBeenCalled();
  });

  it("refreshes a token about to expire and stores the new pair encrypted", async () => {
    const row = installationRow({ user_token_expires_at: new Date(Date.now() + 60 * 1000) });
    axios.post.mockResolvedValue({
      data: {
        access_token: "ghu_newusertoken0000000000000000",
        expires_in: 28800,
        refresh_token: "ghr_newrefresh000000000000000000",
        refresh_token_expires_in: 15811200,
      },
    });

    await expect(github.userToken(row)).resolves.toBe("ghu_newusertoken0000000000000000");
    expect(axios.post.mock.calls[0][0]).toBe("https://github.test/login/oauth/access_token");
    expect(axios.post.mock.calls[0][1]).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "ghr_refreshtoken00000000000000000",
      client_id: "Iv1.testclient",
    });
    const stored = row.update.mock.calls[0][0];
    expect(stored.user_token).not.toContain("ghu_");
    expect(decryptCredentials(stored.user_token)).toBe("ghu_newusertoken0000000000000000");
    expect(decryptCredentials(stored.refresh_token)).toBe("ghr_newrefresh000000000000000000");
  });

  it("marks the connection revoked when the refresh token is rejected", async () => {
    const row = installationRow({ user_token_expires_at: new Date(Date.now() - 1000) });
    axios.post.mockResolvedValue({ data: { error: "bad_refresh_token" } });

    await expect(github.userToken(row)).rejects.toMatchObject({
      publicCode: "GITHUB_RECONNECT_REQUIRED",
    });
    expect(row.update).toHaveBeenCalledWith({ revoked_at: expect.any(Date) });
  });

  it("uses a token another pod refreshed meanwhile instead of giving up", async () => {
    const row = installationRow({ user_token_expires_at: new Date(Date.now() - 1000) });
    row.reload = jest.fn(async () => {
      row.user_token = encryptCredentials("ghu_refreshedelsewhere0000000000");
      row.user_token_expires_at = new Date(Date.now() + 60 * 60 * 1000);
    });
    axios.post.mockResolvedValue({ data: { error: "bad_refresh_token" } });

    await expect(github.userToken(row)).resolves.toBe("ghu_refreshedelsewhere0000000000");
    expect(row.update).not.toHaveBeenCalled();
  });

  // Found in review 2026-12-09: one sign-in stores the same token pair on
  // every installation it lists (a personal account and an organization).
  // Refresh tokens are single use: the first row to refresh spent the pair
  // the others still held, and they were marked revoked a day later.
  it("stores a refreshed pair on every connection of the same GitHub sign-in", async () => {
    const { GithubInstallation } = require("../src/models");
    const shared = jest.spyOn(GithubInstallation, "update").mockResolvedValue([2]);
    const row = installationRow({
      user_id: "user-1",
      github_user_id: 77,
      user_token_expires_at: new Date(Date.now() - 1000),
    });
    axios.post.mockResolvedValue({
      data: {
        access_token: "ghu_newusertoken0000000000000000",
        expires_in: 28800,
        refresh_token: "ghr_newrefresh000000000000000000",
        refresh_token_expires_in: 15811200,
      },
    });

    await expect(github.userToken(row)).resolves.toBe("ghu_newusertoken0000000000000000");
    const [columns, options] = shared.mock.calls[0];
    expect(decryptCredentials(columns.refresh_token)).toBe("ghr_newrefresh000000000000000000");
    expect(options).toEqual({ where: { user_id: "user-1", github_user_id: 77 } });
  });

  it("refreshes once when two connections of the same sign-in ask together", async () => {
    const { GithubInstallation } = require("../src/models");
    jest.spyOn(GithubInstallation, "update").mockResolvedValue([2]);
    const expired = { user_id: "user-1", github_user_id: 77, user_token_expires_at: new Date(0) };
    const personal = installationRow({ ...expired, id: "row-personal" });
    const organization = installationRow({ ...expired, id: "row-org" });
    axios.post.mockResolvedValue({
      data: {
        access_token: "ghu_newusertoken0000000000000000",
        expires_in: 28800,
        refresh_token: "ghr_newrefresh000000000000000000",
        refresh_token_expires_in: 15811200,
      },
    });

    await Promise.all([github.userToken(personal), github.userToken(organization)]);
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  it("asks to reconnect when there is no refresh token", async () => {
    const row = installationRow({ user_token_expires_at: new Date(0), refresh_token: null });
    await expect(github.userToken(row)).rejects.toMatchObject({
      publicCode: "GITHUB_RECONNECT_REQUIRED",
    });
  });
});
