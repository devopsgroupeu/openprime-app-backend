// tests/githubRepositories.test.js
// Listing and creating repositories through a connection: the user token is
// used for both account types. GitHub gives the installation a repository
// the App created itself, also one limited to selected repositories.
const { enableGithubApp, fakeRequest } = require("./helpers/githubApp");
const { GithubInstallation } = require("../src/models");
const github = require("../src/services/githubAppService");
const service = require("../src/services/githubInstallationService");

const USER_ID = "user-1";

let restore;
let row;

function makeRow(overrides = {}) {
  return {
    id: "row-1",
    user_id: USER_ID,
    installation_id: 1001,
    account_login: "octo",
    account_type: "User",
    repository_selection: "selected",
    github_user_login: "octo",
    revoked_at: null,
    ...overrides,
  };
}

const newRepo = {
  id: 321,
  name: "infra",
  full_name: "octo/infra",
  owner: { login: "octo" },
  private: true,
  default_branch: "main",
  size: 0,
};

beforeEach(() => {
  restore = enableGithubApp();
  row = makeRow();
  GithubInstallation.findOne = jest.fn(async ({ where }) =>
    where.id === row.id && where.user_id === row.user_id ? row : null,
  );
  jest.spyOn(github, "userToken").mockResolvedValue("ghu_user");
});
afterEach(() => {
  restore();
  jest.restoreAllMocks();
});

describe("createRepository", () => {
  // Reported 2026-12-09: the repository was created, then adding it to the
  // installation answered 403 "Resource not accessible by integration" (that
  // endpoint takes a classic personal access token only), so the user saw an
  // error for a repository that existed and that the App could already use.
  it("creates a private, empty repository in a personal account with one call", async () => {
    const req = fakeRequest(
      { "POST /user/repos": { status: 201, data: newRepo } },
      github.GithubApiError,
    );
    jest.spyOn(github, "request").mockImplementation(req);

    const { repository } = await service.createRepository(USER_ID, "row-1", { name: "infra" });

    expect(repository).toEqual({
      id: 321,
      owner: "octo",
      name: "infra",
      fullName: "octo/infra",
      private: true,
      defaultBranch: "main",
      empty: true,
    });
    expect(req.calls[0]).toMatchObject({
      token: "ghu_user",
      body: { name: "infra", private: true, auto_init: false },
    });
    expect(req.calls).toHaveLength(1);
  });

  it("creates in the organization for an organization installation", async () => {
    row = makeRow({
      account_login: "acme",
      account_type: "Organization",
      repository_selection: "all",
    });
    const req = fakeRequest(
      { "POST /orgs/acme/repos": { status: 201, data: { ...newRepo, owner: { login: "acme" } } } },
      github.GithubApiError,
    );
    jest.spyOn(github, "request").mockImplementation(req);

    await service.createRepository(USER_ID, "row-1", { name: "infra" });
    // "all" repositories: nothing to add.
    expect(req.calls).toHaveLength(1);
  });

  it("answers 409 when the name is taken", async () => {
    jest
      .spyOn(github, "request")
      .mockImplementation(
        fakeRequest(
          { "POST /user/repos": { status: 422, message: "name already exists on this account" } },
          github.GithubApiError,
        ),
      );
    await expect(
      service.createRepository(USER_ID, "row-1", { name: "infra" }),
    ).rejects.toMatchObject({ status: 409, publicCode: "REPOSITORY_EXISTS" });
  });

  it.each(["", "..", "a b", "x".repeat(101), "bad/name"])("refuses the name %p", async (name) => {
    jest.spyOn(github, "request");
    await expect(service.createRepository(USER_ID, "row-1", { name })).rejects.toMatchObject({
      status: 400,
    });
    expect(github.request).not.toHaveBeenCalled();
  });

  it("does not create in someone else's personal account", async () => {
    row = makeRow({ account_login: "someone-else" });
    await expect(
      service.createRepository(USER_ID, "row-1", { name: "infra" }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("does not reach another user's connection", async () => {
    await expect(
      service.createRepository("intruder", "row-1", { name: "infra" }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("asks to reconnect for a revoked connection", async () => {
    row = makeRow({ revoked_at: new Date() });
    await expect(
      service.createRepository(USER_ID, "row-1", { name: "infra" }),
    ).rejects.toMatchObject({ publicCode: "GITHUB_RECONNECT_REQUIRED" });
  });
});

describe("listRepositories", () => {
  it("lists what the installation may use, in the API's shape", async () => {
    jest.spyOn(github, "paginate").mockResolvedValue([{ ...newRepo, size: 12 }]);
    const repositories = await service.listRepositories(USER_ID, "row-1");
    expect(github.paginate).toHaveBeenCalledWith(
      expect.objectContaining({ token: "ghu_user", path: "/user/installations/1001/repositories" }),
    );
    expect(repositories).toEqual([
      {
        id: 321,
        owner: "octo",
        name: "infra",
        fullName: "octo/infra",
        private: true,
        defaultBranch: "main",
        empty: false,
      },
    ]);
  });
});
