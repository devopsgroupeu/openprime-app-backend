// tests/githubDelivery.test.js
// The push job of a GitHub App repository: the HTTPS transport never puts the
// token where git or the logs would keep it, the Argo CD key and the pipeline
// secrets are set before the push starts the pipeline, and the job is routed
// to it.
process.env.INJECTO_SERVICE_URL = process.env.INJECTO_SERVICE_URL || "http://localhost:8000";

const mockFs = require("node:fs");
const mockPath = require("node:path");
const sodium = require("libsodium-wrappers");
const AdmZip = require("adm-zip");

// A stand-in simple-git that records what git would have been given.
const mockGitLog = { options: null, env: null, calls: [], gitconfig: null, homeExistsAfter: null };
jest.mock("simple-git", () => ({
  simpleGit: (options) => {
    mockGitLog.options = options;
    const api = {
      env(env) {
        mockGitLog.env = env;
        return api;
      },
      async listRemote(args) {
        mockGitLog.calls.push(["listRemote", ...args]);
        return "";
      },
      async clone(url, dir, args) {
        mockGitLog.calls.push(["clone", url, dir, ...args]);
        const file = mockPath.join(mockGitLog.env.HOME, ".gitconfig");
        mockGitLog.gitconfig = mockFs.existsSync(file) ? mockFs.readFileSync(file, "utf8") : null;
        mockFs.mkdirSync(dir, { recursive: true });
      },
      async cwd() {},
      async checkoutLocalBranch(branch) {
        mockGitLog.calls.push(["checkoutLocalBranch", branch]);
      },
      async addConfig() {},
      async add() {},
      async status() {
        return { isClean: () => false, modified: [], renamed: [] };
      },
      async commit() {},
      async push(args) {
        mockGitLog.calls.push(["push", ...args]);
        if (mockGitLog.failPush) throw new Error(mockGitLog.failPush);
      },
      async revparse() {
        return "abc123\n";
      },
    };
    return api;
  },
}));

const { enableGithubApp, fakeRequest } = require("./helpers/githubApp");
const { Environment, CloudCredential } = require("../src/models");
const github = require("../src/services/githubAppService");
const installationService = require("../src/services/githubInstallationService");
const environmentService = require("../src/services/environmentService");
const realEnvironmentService = jest.requireActual("../src/services/environmentService");
const githubDeliveryService = require("../src/services/githubDeliveryService");
const jobService = require("../src/services/jobService");
const { executeJob, isRetryable } = require("../src/services/jobProcessor");

const TOKEN = "ghs_installationtoken0000000000000";

let restore;
beforeEach(() => {
  restore = enableGithubApp();
  Object.assign(mockGitLog, {
    options: null,
    env: null,
    calls: [],
    gitconfig: null,
    failPush: null,
  });
});
afterEach(() => {
  restore();
  jest.restoreAllMocks();
});

function zip() {
  const archive = new AdmZip();
  archive.addFile(".github/workflows/terraform-deploy.yml", Buffer.from("on: push\n"));
  return archive.toBuffer();
}

describe("pushInfrastructure over HTTPS", () => {
  const push = () =>
    realEnvironmentService.pushInfrastructure(
      zip(),
      { url: "https://github.com/acme/infra.git", branch: "main" },
      { https: { token: TOKEN } },
    );

  it("hands git the token only through the throwaway HOME's config", async () => {
    const result = await push();

    expect(result).toMatchObject({ status: "success", commit: "abc123" });
    const clone = mockGitLog.calls.find((call) => call[0] === "clone");
    expect(clone[1]).toBe("https://github.com/acme/infra.git");
    const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    expect(mockGitLog.gitconfig).toBe(
      `[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic ${basic}\n`,
    );
    // Not in any argument, git -c option or environment variable.
    const visible = JSON.stringify({
      calls: mockGitLog.calls,
      options: mockGitLog.options,
      env: mockGitLog.env,
    });
    expect(visible).not.toContain(TOKEN);
    expect(visible).not.toContain(basic);
  });

  it("allows only https and sets no ssh command", async () => {
    await push();
    expect(mockGitLog.env.GIT_ALLOW_PROTOCOL).toBe("https");
    expect(mockGitLog.env).not.toHaveProperty("GIT_SSH_COMMAND");
    expect(mockGitLog.env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("creates the branch in an empty repository and pushes it", async () => {
    await push();
    expect(mockGitLog.calls).toContainEqual(["checkoutLocalBranch", "main"]);
    expect(mockGitLog.calls).toContainEqual(["push", "-u", "origin", "main"]);
  });

  it("removes the config holding the token, even when the push fails", async () => {
    mockGitLog.failPush = `remote rejected for ${TOKEN}`;
    const error = await push().catch((e) => e);
    expect(error.message).toMatch(/Failed to push to Git/);
    expect(error.message).not.toContain(TOKEN);
    expect(mockFs.existsSync(mockGitLog.env.HOME)).toBe(false);
  });

  it("refuses an HTTPS push to a non-https URL", async () => {
    await expect(
      realEnvironmentService.pushInfrastructure(
        zip(),
        { url: "git@github.com:acme/infra.git", branch: "main" },
        { https: { token: TOKEN } },
      ),
    ).rejects.toThrow(/https:\/\//);
  });
});

describe("deliver", () => {
  let keyPair;
  let env;
  let req;

  beforeAll(async () => {
    await sodium.ready;
    keyPair = sodium.crypto_box_keypair();
  });

  const open = (sealed) =>
    sodium.to_string(
      sodium.crypto_box_seal_open(
        sodium.from_base64(sealed, sodium.base64_variants.ORIGINAL),
        keyPair.publicKey,
        keyPair.privateKey,
      ),
    );

  function setup({
    git = {},
    credentials = { accessKey: "AKIAEXAMPLE", secretKey: "s3cret" },
  } = {}) {
    env = {
      id: "env-1",
      user_id: "user-1",
      name: "prod",
      cloud_credential_id: "cred-1",
      git_repository: {
        enabled: true,
        provider: "github-app",
        installationId: "row-1",
        owner: "acme",
        name: "infra",
        repositoryId: 321,
        branch: "main",
        url: "git@github.com:acme/infra.git",
        ...git,
      },
      update: jest.fn(async (values) => Object.assign(env, values)),
    };
    Environment.findOne = jest.fn(async ({ where }) =>
      where.id === env.id && where.user_id === env.user_id ? env : null,
    );
    CloudCredential.findOne = jest.fn(async () => (credentials ? { credentials } : null));
    jest
      .spyOn(installationService, "getOwnInstallation")
      .mockResolvedValue({ id: "row-1", installation_id: 1001, revoked_at: null });
    jest.spyOn(github, "installationToken").mockResolvedValue({ token: TOKEN, permissions: {} });
    req = fakeRequest(
      {
        "GET /repos/acme/infra/keys/55": { status: 200, data: { id: 55 } },
        "DELETE /repos/acme/infra/keys/55": { status: 204 },
        "POST /repos/acme/infra/keys": { status: 201, data: { id: 77 } },
        "GET /repos/acme/infra/actions/secrets/public-key": {
          data: {
            key_id: "kid",
            key: sodium.to_base64(keyPair.publicKey, sodium.base64_variants.ORIGINAL),
          },
        },
        "PUT /repos/acme/infra/actions/secrets/TF_VAR_GIT_REPO_SSH_KEY": { status: 201 },
        "PUT /repos/acme/infra/actions/secrets/AWS_ACCESS_KEY_ID": { status: 201 },
        "PUT /repos/acme/infra/actions/secrets/AWS_SECRET_ACCESS_KEY": { status: 201 },
        "DELETE /repos/acme/infra/actions/secrets/AWS_SESSION_TOKEN": { status: 204 },
      },
      github.GithubApiError,
    );
    jest.spyOn(github, "request").mockImplementation(req);
    environmentService.pushInfrastructure.mockClear();
    environmentService.pushInfrastructure.mockImplementation(async () => {
      req.calls.push({ method: "PUSH" });
      return { status: "success", message: "Infrastructure pushed to Git", commit: "abc" };
    });
  }

  it("adds a read-only key, sets the three secrets, then pushes over HTTPS", async () => {
    setup();
    const result = await githubDeliveryService.deliver({
      environmentId: "env-1",
      userId: "user-1",
      zipBuffer: zip(),
    });

    expect(github.installationToken).toHaveBeenCalledWith(1001, {
      repositoryIds: [321],
      permissions: expect.objectContaining({ contents: "write", secrets: "write" }),
    });
    const keyCall = req.calls.find((c) => c.method === "POST" && c.path.endsWith("/keys"));
    expect(keyCall.body).toMatchObject({
      read_only: true,
      key: expect.stringMatching(/^ssh-ed25519 /),
    });

    const puts = Object.fromEntries(
      req.calls.filter((c) => c.method === "PUT").map((c) => [c.path.split("/").pop(), c.body]),
    );
    expect(open(puts.TF_VAR_GIT_REPO_SSH_KEY.encrypted_value)).toMatch(
      /^-----BEGIN OPENSSH PRIVATE KEY-----/,
    );
    expect(open(puts.AWS_ACCESS_KEY_ID.encrypted_value)).toBe("AKIAEXAMPLE");
    expect(open(puts.AWS_SECRET_ACCESS_KEY.encrypted_value)).toBe("s3cret");

    // Secrets before the push: the push starts a pipeline run that reads them.
    const pushIndex = req.calls.findIndex((c) => c.method === "PUSH");
    const lastSecret = req.calls.map((c) => c.method).lastIndexOf("PUT");
    expect(lastSecret).toBeLessThan(pushIndex);
    expect(environmentService.pushInfrastructure).toHaveBeenCalledWith(
      expect.any(Buffer),
      { url: "https://github.com/acme/infra.git", branch: "main" },
      { https: { token: TOKEN } },
    );

    expect(result).toMatchObject({
      argocdKeyAdded: true,
      secretsSet: ["TF_VAR_GIT_REPO_SSH_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    });
    expect(env.git_repository).toMatchObject({
      argocdDeployKeyId: 77,
      argocdKeyFingerprint: expect.stringMatching(/^SHA256:/),
      secretsSetAt: expect.any(String),
    });
    // The private half is never stored.
    expect(JSON.stringify(env.git_repository)).not.toMatch(/PRIVATE KEY/);
  });

  it("keeps a registered key and only refreshes the AWS secrets", async () => {
    setup({ git: { argocdDeployKeyId: 55, secretsSetAt: "2026-12-01T00:00:00Z" } });
    const result = await githubDeliveryService.deliver({
      environmentId: "env-1",
      userId: "user-1",
      zipBuffer: zip(),
    });
    expect(result.argocdKeyAdded).toBe(false);
    expect(req.calls.some((c) => c.method === "POST")).toBe(false);
    expect(result.secretsSet).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
  });

  it("replaces a key that was deleted on GitHub", async () => {
    setup({ git: { argocdDeployKeyId: 56, secretsSetAt: "2026-12-01T00:00:00Z" } });
    req.mockImplementation(
      fakeRequest(
        {
          "GET /repos/acme/infra/keys/56": { status: 404 },
          "DELETE /repos/acme/infra/keys/56": { status: 404 },
          "POST /repos/acme/infra/keys": { status: 201, data: { id: 78 } },
          "GET /repos/acme/infra/actions/secrets/public-key": {
            data: {
              key_id: "kid",
              key: sodium.to_base64(keyPair.publicKey, sodium.base64_variants.ORIGINAL),
            },
          },
          "PUT /repos/acme/infra/actions/secrets/TF_VAR_GIT_REPO_SSH_KEY": { status: 201 },
          "PUT /repos/acme/infra/actions/secrets/AWS_ACCESS_KEY_ID": { status: 201 },
          "PUT /repos/acme/infra/actions/secrets/AWS_SECRET_ACCESS_KEY": { status: 201 },
          "DELETE /repos/acme/infra/actions/secrets/AWS_SESSION_TOKEN": { status: 204 },
        },
        github.GithubApiError,
      ),
    );
    const result = await githubDeliveryService.deliver({
      environmentId: "env-1",
      userId: "user-1",
      zipBuffer: zip(),
    });
    expect(result.argocdKeyAdded).toBe(true);
    expect(env.git_repository.argocdDeployKeyId).toBe(78);
  });

  // Found in review 2026-12-09: the new key's id was stored only after every
  // secret was set. A failure in between left the key on GitHub, unknown to
  // OpenPrime, and the retry added another next to it.
  it("replaces, on the retry, a key added by a push that failed afterwards", async () => {
    setup();
    req.mockImplementation((call) =>
      call.method === "PUT" && call.path.endsWith("/AWS_ACCESS_KEY_ID")
        ? Promise.reject(new github.GithubApiError("GitHub secrets: down", { status: 502 }))
        : fakeRequest(
            {
              "POST /repos/acme/infra/keys": { status: 201, data: { id: 77 } },
              "GET /repos/acme/infra/actions/secrets/public-key": {
                data: {
                  key_id: "kid",
                  key: sodium.to_base64(keyPair.publicKey, sodium.base64_variants.ORIGINAL),
                },
              },
              "PUT /repos/acme/infra/actions/secrets/TF_VAR_GIT_REPO_SSH_KEY": { status: 201 },
            },
            github.GithubApiError,
          )(call),
    );
    await expect(
      githubDeliveryService.deliver({ environmentId: "env-1", userId: "user-1", zipBuffer: zip() }),
    ).rejects.toMatchObject({ status: 502 });
    expect(env.git_repository.argocdDeployKeyId).toBe(77);
    expect(env.git_repository).not.toHaveProperty("secretsSetAt");

    const calls = [];
    req.mockImplementation((call) => {
      calls.push(call);
      return fakeRequest(
        {
          "GET /repos/acme/infra/keys/77": { status: 200, data: { id: 77 } },
          "DELETE /repos/acme/infra/keys/77": { status: 204 },
          "POST /repos/acme/infra/keys": { status: 201, data: { id: 78 } },
          "GET /repos/acme/infra/actions/secrets/public-key": {
            data: {
              key_id: "kid",
              key: sodium.to_base64(keyPair.publicKey, sodium.base64_variants.ORIGINAL),
            },
          },
          "PUT /repos/acme/infra/actions/secrets/TF_VAR_GIT_REPO_SSH_KEY": { status: 201 },
          "PUT /repos/acme/infra/actions/secrets/AWS_ACCESS_KEY_ID": { status: 201 },
          "PUT /repos/acme/infra/actions/secrets/AWS_SECRET_ACCESS_KEY": { status: 201 },
          "DELETE /repos/acme/infra/actions/secrets/AWS_SESSION_TOKEN": { status: 204 },
        },
        github.GithubApiError,
      )(call);
    });
    await githubDeliveryService.deliver({
      environmentId: "env-1",
      userId: "user-1",
      zipBuffer: zip(),
    });
    expect(calls.some((c) => c.method === "DELETE" && c.path.endsWith("/keys/77"))).toBe(true);
    expect(env.git_repository).toMatchObject({
      argocdDeployKeyId: 78,
      secretsSetAt: expect.any(String),
    });
  });

  it("fails for good, before touching GitHub, without an AWS key", async () => {
    setup({ credentials: null });
    const error = await githubDeliveryService
      .deliver({ environmentId: "env-1", userId: "user-1", zipBuffer: zip() })
      .catch((e) => e);
    expect(error.permanent).toBe(true);
    expect(isRetryable(error)).toBe(false);
    expect(github.request).not.toHaveBeenCalled();
  });

  it("asks to reconnect when the connection is gone", async () => {
    setup();
    installationService.getOwnInstallation.mockRejectedValue(new Error("not found"));
    await expect(
      githubDeliveryService.deliver({ environmentId: "env-1", userId: "user-1", zipBuffer: zip() }),
    ).rejects.toMatchObject({ publicCode: "GITHUB_RECONNECT_REQUIRED", permanent: true });
  });
});

describe("the push job", () => {
  it("runs a GitHub App environment through deliver and records what it set", async () => {
    jest.spyOn(githubDeliveryService, "deliver").mockResolvedValue({
      message: "Infrastructure pushed to Git",
      commit: "abc",
      upToDate: false,
      argocdKeyAdded: true,
      secretsSet: ["TF_VAR_GIT_REPO_SSH_KEY"],
    });
    environmentService.getGitRepositoryForPush.mockClear();
    const job = {
      id: "job-1",
      type: "push",
      attempts: 1,
      max_attempts: 3,
      payload: {
        environment: { id: "env-1", user_id: "user-1", git_repository: { provider: "github-app" } },
      },
    };
    jobService.markSucceeded.mockClear();

    await executeJob(job);

    expect(githubDeliveryService.deliver).toHaveBeenCalledWith({
      environmentId: "env-1",
      userId: "user-1",
      zipBuffer: expect.any(Buffer),
    });
    expect(environmentService.getGitRepositoryForPush).not.toHaveBeenCalled();
    expect(jobService.markSucceeded).toHaveBeenCalledWith(job, {
      message: "Infrastructure pushed to Git",
      commit: "abc",
      upToDate: false,
      argocdKeyAdded: true,
      secretsSet: ["TF_VAR_GIT_REPO_SSH_KEY"],
    });
  });
});
