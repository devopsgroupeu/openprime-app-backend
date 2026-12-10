// tests/githubEnvironmentBinding.test.js
// An environment pointing at a GitHub App repository: only the caller's own
// connection, a repository the App can reach, server-set fields the client
// cannot forge, and nothing of it reaching Injecto.
process.env.INJECTO_SERVICE_URL = process.env.INJECTO_SERVICE_URL || "http://localhost:8000";

const request = require("supertest");
const { enableGithubApp, fakeRequest } = require("./helpers/githubApp");
const app = require("../src/server");
const { Environment, Job } = require("../src/models");
const github = require("../src/services/githubAppService");
const installationService = require("../src/services/githubInstallationService");
const environmentService = jest.requireActual("../src/services/environmentService");
const jobService = jest.requireActual("../src/services/jobService");
const {
  mergeGitRepository,
  redactGitRepository,
  encryptGitRepository,
} = require("../src/utils/sshKey");

const CONNECTION = "11111111-1111-4111-8111-111111111111";

let restore;
beforeEach(() => {
  restore = enableGithubApp();
});
afterEach(() => {
  restore();
  jest.restoreAllMocks();
});

const submitted = (overrides = {}) => ({
  enabled: true,
  provider: "github-app",
  installationId: CONNECTION,
  owner: "acme",
  name: "infra",
  branch: "main",
  ...overrides,
});

describe("mergeGitRepository for a GitHub App repository", () => {
  const stored = {
    ...submitted(),
    url: "git@github.com:acme/infra.git",
    repositoryId: 321,
    argocdDeployKeyId: 55,
    argocdKeyFingerprint: "SHA256:x",
    secretsSetAt: "2026-12-08T10:00:00Z",
  };

  it("derives the SSH URL Argo CD reads and ignores one sent by the client", () => {
    expect(mergeGitRepository(null, submitted({ url: "git@evil.example:x/y.git" })).url).toBe(
      "git@github.com:acme/infra.git",
    );
  });

  it("never takes server-set fields from the client", () => {
    const merged = mergeGitRepository(
      null,
      submitted({ repositoryId: 1, argocdDeployKeyId: 2, secretsSetAt: "now", sshKey: "k" }),
    );
    expect(merged).not.toHaveProperty("repositoryId");
    expect(merged).not.toHaveProperty("argocdDeployKeyId");
    expect(merged).not.toHaveProperty("secretsSetAt");
    expect(merged).not.toHaveProperty("sshKey");
  });

  it("keeps them on an edit of the same repository", () => {
    expect(mergeGitRepository(stored, submitted({ branch: "prod" }))).toMatchObject({
      repositoryId: 321,
      argocdDeployKeyId: 55,
      branch: "prod",
    });
  });

  it("drops them when the environment moves to another repository", () => {
    expect(mergeGitRepository(stored, submitted({ name: "other" }))).not.toHaveProperty(
      "repositoryId",
    );
  });

  it("answers the contract shape, with no key material", () => {
    const wire = redactGitRepository(encryptGitRepository(stored));
    expect(wire).toMatchObject({
      provider: "github-app",
      installationId: CONNECTION,
      owner: "acme",
      name: "infra",
      repositoryId: 321,
      url: "git@github.com:acme/infra.git",
      branch: "main",
      argocdKeyConfigured: true,
      argocdKeyFingerprint: "SHA256:x",
      secretsSetAt: "2026-12-08T10:00:00Z",
    });
    expect(wire).not.toHaveProperty("sshKey");
  });
});

describe("createEnvironment with a GitHub App repository", () => {
  let createdData;
  beforeEach(() => {
    createdData = null;
    Environment.create = jest.fn(async (data) => {
      createdData = data;
      return { ...data, id: "env-1", update: jest.fn(), toJSON: () => data };
    });
    jest.spyOn(installationService, "getOwnInstallation").mockImplementation(async (userId, id) => {
      if (userId !== "user-1" || id !== CONNECTION) {
        const error = new Error("GitHub connection not found");
        error.status = 404;
        throw error;
      }
      return { id, installation_id: 1001, revoked_at: revokedAt };
    });
    jest.spyOn(github, "installationToken").mockResolvedValue({ token: "ghs_t", permissions: {} });
    jest.spyOn(github, "userToken").mockResolvedValue("ghu_person");
  });
  let revokedAt = null;
  afterEach(() => {
    revokedAt = null;
  });

  // Found in review 2026-12-09: the repository was looked up with the
  // installation token, which reaches every repository of an installation
  // on "all repositories". A member who could see one repository of the
  // organization could bind, push to and deploy from any other. The person's
  // own token reaches only what both they and the App may use.
  it("looks the repository up with the person's own token", async () => {
    const req = fakeRequest(
      { "GET /repos/acme/infra": { data: { id: 321, name: "infra", owner: { login: "acme" } } } },
      github.GithubApiError,
    );
    jest.spyOn(github, "request").mockImplementation(req);
    await environmentService.createEnvironment({
      name: "prod",
      user_id: "user-1",
      gitRepository: submitted(),
    });
    expect(req.calls.map((call) => call.token)).toEqual(["ghu_person"]);
    expect(github.installationToken).not.toHaveBeenCalled();
  });

  it("asks to reconnect a revoked connection instead of binding it", async () => {
    revokedAt = new Date();
    const req = jest.fn();
    jest.spyOn(github, "request").mockImplementation(req);
    await expect(
      environmentService.createEnvironment({
        name: "prod",
        user_id: "user-1",
        gitRepository: submitted(),
      }),
    ).rejects.toMatchObject({ status: 409, code: "GITHUB_RECONNECT_REQUIRED" });
    expect(req).not.toHaveBeenCalled();
  });

  it("stores the repository GitHub resolved, with its id", async () => {
    jest.spyOn(github, "request").mockImplementation(
      fakeRequest(
        {
          "GET /repos/acme/infra": { data: { id: 321, name: "Infra", owner: { login: "Acme" } } },
        },
        github.GithubApiError,
      ),
    );
    await environmentService.createEnvironment({
      name: "prod",
      user_id: "user-1",
      gitRepository: submitted(),
    });
    expect(createdData.git_repository).toEqual({
      enabled: true,
      provider: "github-app",
      installationId: CONNECTION,
      owner: "Acme",
      name: "Infra",
      branch: "main",
      url: "git@github.com:Acme/Infra.git",
      repositoryId: 321,
    });
  });

  it("refuses another user's connection", async () => {
    await expect(
      environmentService.createEnvironment({
        name: "prod",
        user_id: "user-2",
        gitRepository: submitted(),
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(Environment.create).not.toHaveBeenCalled();
  });

  it("explains a repository the person or the App cannot reach", async () => {
    jest
      .spyOn(github, "request")
      .mockImplementation(
        fakeRequest({ "GET /repos/acme/infra": { status: 404 } }, github.GithubApiError),
      );
    await expect(
      environmentService.createEnvironment({
        name: "prod",
        user_id: "user-1",
        gitRepository: submitted(),
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/Check that you can open it on GitHub/),
    });
  });

  it("is refused while the feature is off", async () => {
    restore();
    await expect(
      environmentService.createEnvironment({
        name: "prod",
        user_id: "user-1",
        gitRepository: submitted(),
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("prepareInjectoData", () => {
  it("sends Injecto only the URL and branch", () => {
    const data = environmentService.prepareInjectoData({
      name: "prod",
      provider: "aws",
      git_repository: {
        ...submitted(),
        url: "git@github.com:acme/infra.git",
        repositoryId: 321,
        argocdDeployKeyId: 55,
      },
      services: {},
    });
    expect(data.gitRepository).toEqual({
      url: "git@github.com:acme/infra.git",
      branch: "main",
      branches: ["main"],
    });
    expect(JSON.stringify(data)).not.toMatch(
      /installationId|repositoryId|argocdDeployKeyId|11111111/,
    );
  });
});

describe("the push lock of a GitHub App repository", () => {
  it("is keyed by the repository id, which survives a rename", async () => {
    Job.findOne = jest.fn().mockResolvedValue(null);
    Job.create = jest.fn(async (data) => ({ id: "job-1", ...data }));
    await jobService.enqueue("push", {
      id: "env-1",
      user_id: "user-1",
      git_repository: { ...submitted(), repositoryId: 321, url: "git@github.com:acme/infra.git" },
    });
    expect(Job.create).toHaveBeenCalledWith(
      expect.objectContaining({ repo_url: "github:321", branch: "main" }),
    );
  });
});

describe("environment validation", () => {
  const base = { name: "prod", provider: "aws", globalPrefix: "prod-" };

  it.each([
    ["a deploy key", { sshKey: "-----BEGIN OPENSSH PRIVATE KEY-----" }],
    ["a connection id that is not a UUID", { installationId: "1001" }],
    ["an owner GitHub would not accept", { owner: "-acme" }],
    ["a repository name GitHub would not accept", { name: "a b" }],
  ])("rejects a GitHub App repository with %s", async (_label, overrides) => {
    await request(app)
      .post("/api/environments")
      .send({ ...base, gitRepository: submitted(overrides) })
      .expect(400);
  });

  it("accepts a well-formed GitHub App repository", async () => {
    await request(app)
      .post("/api/environments")
      .send({ ...base, gitRepository: submitted() })
      .expect(201);
  });

  it("rejects an unknown provider", async () => {
    await request(app)
      .post("/api/environments")
      .send({ ...base, gitRepository: { provider: "gitlab-app" } })
      .expect(400);
  });
});
