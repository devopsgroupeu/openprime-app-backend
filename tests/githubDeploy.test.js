// tests/githubDeploy.test.js
// Deploy from OpenPrime: dispatching the generated workflow, reading the run
// and its approval request, and posting the decision as the person (the
// pipeline's wait-for-approval.sh ignores bot comments).
const request = require("supertest");
const { enableGithubApp, fakeRequest } = require("./helpers/githubApp");
const app = require("../src/server");
const { Environment, CloudCredential } = require("../src/models");
const github = require("../src/services/githubAppService");
const installationService = require("../src/services/githubInstallationService");
const deployService = require("../src/services/githubDeployService");

const USER_ID = 1; // tests/setup.js resolves every caller to user 1
const INSTALL_TOKEN = "ghs_installation";
const USER_TOKEN = "ghu_person";
const RUN_ID = 9001;

let restore;
let env;
let routes;
let req;

function makeEnv(overrides = {}) {
  const row = {
    id: "env-1",
    user_id: USER_ID,
    name: "prod",
    cloud_credential_id: "cred-1",
    terraform_backend: { enabled: true },
    last_push_status: "succeeded",
    last_deploy_run_id: null,
    last_deploy_at: null,
    last_deploy_status: null,
    last_deploy_action: null,
    git_repository: {
      provider: "github-app",
      installationId: "row-1",
      owner: "acme",
      name: "infra",
      repositoryId: 321,
      branch: "main",
      argocdDeployKeyId: 55,
      secretsSetAt: "2026-12-08T10:00:00Z",
    },
    ...overrides,
  };
  row.update = jest.fn(async (values) => Object.assign(row, values));
  return row;
}

const run = (overrides = {}) => ({
  id: RUN_ID,
  run_attempt: 1,
  status: "in_progress",
  conclusion: null,
  html_url: `https://github.com/acme/infra/actions/runs/${RUN_ID}`,
  created_at: "2026-12-08T10:00:00Z",
  run_started_at: "2026-12-08T10:00:05Z",
  updated_at: "2026-12-08T10:05:00Z",
  actor: { login: "octo" },
  triggering_actor: { login: "octo" },
  ...overrides,
});

const approvalIssue = (overrides = {}) => ({
  number: 12,
  state: "open",
  title: `Approve Terraform apply (AWS) — run ${RUN_ID}, attempt 1`,
  html_url: "https://github.com/acme/infra/issues/12",
  created_at: "2026-12-08T10:10:00Z",
  user: { login: "github-actions[bot]" },
  body: `[AWS plan file (download)](https://github.com/acme/infra/actions/runs/${RUN_ID}/artifacts/777)`,
  ...overrides,
});

beforeEach(() => {
  restore = enableGithubApp();
  deployService.clearStatusCache();
  deployService.deps.sleep = jest.fn().mockResolvedValue();
  env = makeEnv();
  Environment.findOne = jest.fn(async ({ where }) =>
    where.id === env.id && where.user_id === env.user_id ? env : null,
  );
  CloudCredential.findOne = jest.fn(async () => ({
    credentials: { accessKey: "A", secretKey: "B" },
  }));
  jest.spyOn(installationService, "getOwnInstallation").mockResolvedValue({
    id: "row-1",
    installation_id: 1001,
    github_user_login: "octo",
    revoked_at: null,
  });
  jest.spyOn(github, "installationToken").mockResolvedValue({
    token: INSTALL_TOKEN,
    permissions: {
      administration: "write",
      contents: "write",
      workflows: "write",
      secrets: "write",
      actions: "write",
      issues: "write",
      metadata: "read",
    },
  });
  jest.spyOn(github, "userToken").mockResolvedValue(USER_TOKEN);
  routes = {
    "POST /repos/acme/infra/actions/workflows/terraform-deploy.yml/dispatches": {
      status: 200,
      data: { workflow_run_id: RUN_ID, html_url: run().html_url },
    },
    [`GET /repos/acme/infra/actions/runs/${RUN_ID}`]: { data: run() },
    [`GET /repos/acme/infra/actions/runs/${RUN_ID}/attempts/1/jobs`]: {
      data: {
        jobs: [
          { name: "plan:aws", status: "completed", conclusion: "success", html_url: "u1" },
          { name: "apply:aws", status: "in_progress", conclusion: null, html_url: "u2" },
        ],
      },
    },
    "GET /repos/acme/infra/issues": { data: [approvalIssue()] },
    "GET /repos/acme/infra/issues/12": { data: approvalIssue() },
    "GET /repos/acme/infra/collaborators/octo/permission": { data: { permission: "admin" } },
    "GET /repos/acme/infra/actions/variables/OPENPRIME_REQUIRE_SECOND_APPROVER": { status: 404 },
    "POST /repos/acme/infra/issues/12/comments": { status: 201, data: {} },
  };
  req = fakeRequest(routes, github.GithubApiError);
  jest.spyOn(github, "request").mockImplementation(req);
});
afterEach(() => {
  restore();
  jest.restoreAllMocks();
});

describe("POST /api/environments/:id/deploy", () => {
  it("dispatches the workflow as the person and records the run", async () => {
    const res = await request(app)
      .post("/api/environments/env-1/deploy")
      .send({ action: "apply" })
      .expect(202);

    expect(res.body).toEqual({ runId: RUN_ID, url: run().html_url });
    const dispatch = req.calls.find((c) => c.path.endsWith("/dispatches"));
    expect(dispatch.token).toBe(USER_TOKEN);
    expect(dispatch.body).toEqual({
      ref: "main",
      inputs: { terraform_action: "apply" },
      return_run_details: true,
    });
    expect(env).toMatchObject({
      last_deploy_run_id: RUN_ID,
      last_deploy_action: "apply",
      last_deploy_status: "queued",
    });
  });

  // Review of #103 (2026-12-10): dispatching with the installation token
  // when the person's token was gone made the run's actor the App bot, so
  // in second-approver mode the person could approve their own run.
  it("asks to reconnect instead of starting the run as the App", async () => {
    github.userToken.mockRejectedValue(github.reconnectError());
    const res = await request(app)
      .post("/api/environments/env-1/deploy")
      .send({ action: "apply" })
      .expect(409);
    expect(res.body.code).toBe("GITHUB_RECONNECT_REQUIRED");
    expect(req.calls.some((c) => c.path.endsWith("/dispatches"))).toBe(false);
    expect(env.last_deploy_run_id).not.toBe(RUN_ID);
  });

  it("finds the run when GitHub does not return it", async () => {
    routes["POST /repos/acme/infra/actions/workflows/terraform-deploy.yml/dispatches"] = {
      status: 204,
    };
    let lookups = 0;
    routes["GET /repos/acme/infra/actions/workflows/terraform-deploy.yml/runs"] = (call) => {
      lookups += 1;
      expect(call.params).toMatchObject({ event: "workflow_dispatch", branch: "main" });
      return { data: { workflow_runs: lookups < 2 ? [] : [run({ id: 4242, html_url: "h" })] } };
    };
    const res = await request(app)
      .post("/api/environments/env-1/deploy")
      .send({ action: "plan" })
      .expect(202);
    expect(res.body.runId).toBe(4242);
    expect(deployService.deps.sleep).toHaveBeenCalledTimes(2);
  });

  it("refuses before the code was pushed", async () => {
    env.last_push_status = null;
    const res = await request(app)
      .post("/api/environments/env-1/deploy")
      .send({ action: "apply" })
      .expect(409);
    expect(res.body.code).toBe("NOT_PUSHED");
  });

  it("refuses while a run is still going", async () => {
    Object.assign(env, { last_deploy_run_id: RUN_ID, last_deploy_status: "in_progress" });
    const res = await request(app)
      .post("/api/environments/env-1/deploy")
      .send({ action: "apply" })
      .expect(409);
    expect(res.body.code).toBe("DEPLOY_IN_PROGRESS");
  });

  it("asks for the environment's name before destroying", async () => {
    await request(app)
      .post("/api/environments/env-1/deploy")
      .send({ action: "destroy" })
      .expect(400);
    await request(app)
      .post("/api/environments/env-1/deploy")
      .send({ action: "destroy", confirm: "prod", skipFinalSnapshot: true })
      .expect(202);
    const dispatch = req.calls.find((c) => c.path.endsWith("/dispatches"));
    expect(dispatch.body.inputs).toEqual({
      terraform_action: "destroy",
      skip_final_snapshot: true,
    });
  });

  it("rejects an unknown action", async () => {
    await request(app).post("/api/environments/env-1/deploy").send({ action: "nuke" }).expect(400);
  });

  it("does not reach another user's environment", async () => {
    env.user_id = 2;
    await request(app).post("/api/environments/env-1/deploy").send({ action: "apply" }).expect(404);
  });

  it("answers 409 for an environment without a GitHub App repository", async () => {
    env.git_repository = { url: "git@github.com:acme/infra.git", sshKey: "x" };
    const res = await request(app)
      .post("/api/environments/env-1/deploy")
      .send({ action: "apply" })
      .expect(409);
    expect(res.body.code).toBe("GITHUB_NOT_CONNECTED");
  });
});

describe("GET /api/environments/:id/deployment", () => {
  it("is null before the first deploy", async () => {
    await request(app).get("/api/environments/env-1/deployment").expect(200, { deployment: null });
  });

  it("shows the run, its jobs and the open approval request", async () => {
    Object.assign(env, {
      last_deploy_run_id: RUN_ID,
      last_deploy_at: new Date(),
      last_deploy_action: "apply",
      last_deploy_status: "queued",
    });
    const res = await request(app).get("/api/environments/env-1/deployment").expect(200);

    expect(res.body.deployment).toEqual({
      runId: RUN_ID,
      url: run().html_url,
      action: "apply",
      status: "in_progress",
      conclusion: null,
      startedAt: "2026-12-08T10:00:05Z",
      updatedAt: "2026-12-08T10:05:00Z",
      jobs: [
        { name: "plan:aws", status: "completed", conclusion: "success", url: "u1" },
        { name: "apply:aws", status: "in_progress", conclusion: null, url: "u2" },
      ],
      approval: {
        stack: "AWS",
        action: "apply",
        issueNumber: 12,
        issueUrl: "https://github.com/acme/infra/issues/12",
        planArtifactUrl: `https://github.com/acme/infra/actions/runs/${RUN_ID}/artifacts/777`,
        expiresAt: "2026-12-08T11:05:00.000Z",
        canDecide: true,
        reason: null,
      },
    });
    expect(env.last_deploy_status).toBe("in_progress");
  });

  it("says why the person cannot approve in second-approver mode", async () => {
    Object.assign(env, { last_deploy_run_id: RUN_ID, last_deploy_at: new Date() });
    routes["GET /repos/acme/infra/actions/variables/OPENPRIME_REQUIRE_SECOND_APPROVER"] = {
      data: { value: "true" },
    };
    const res = await request(app).get("/api/environments/env-1/deployment").expect(200);
    expect(res.body.deployment.approval).toMatchObject({ canDecide: false });
    expect(res.body.deployment.approval.reason).toMatch(/Second-approver/);
  });

  it("says why the person cannot approve without write access", async () => {
    Object.assign(env, { last_deploy_run_id: RUN_ID, last_deploy_at: new Date() });
    routes["GET /repos/acme/infra/collaborators/octo/permission"] = {
      data: { permission: "read" },
    };
    const res = await request(app).get("/api/environments/env-1/deployment").expect(200);
    expect(res.body.deployment.approval).toMatchObject({ canDecide: false });
  });

  it("has no approval once the run is completed", async () => {
    Object.assign(env, { last_deploy_run_id: RUN_ID, last_deploy_at: new Date() });
    routes[`GET /repos/acme/infra/actions/runs/${RUN_ID}`] = {
      data: run({ status: "completed", conclusion: "success" }),
    };
    const res = await request(app).get("/api/environments/env-1/deployment").expect(200);
    expect(res.body.deployment).toMatchObject({ conclusion: "success", approval: null });
    expect(env.last_deploy_conclusion).toBe("success");
  });
});

describe("POST /api/environments/:id/deployment/approval", () => {
  beforeEach(() => {
    Object.assign(env, { last_deploy_run_id: RUN_ID, last_deploy_at: new Date() });
  });

  it("comments the decision word with the person's token", async () => {
    await request(app)
      .post("/api/environments/env-1/deployment/approval")
      .send({ decision: "approve", issueNumber: 12 })
      .expect(202, { ok: true });
    const comment = req.calls.find((c) => c.path.endsWith("/comments"));
    expect(comment).toMatchObject({ token: USER_TOKEN, body: { body: "approve" } });
  });

  it("refuses an issue that is not this run's approval request", async () => {
    routes["GET /repos/acme/infra/issues/12"] = {
      data: approvalIssue({ title: "Approve Terraform apply (AWS) - run 1, attempt 1" }),
    };
    await request(app)
      .post("/api/environments/env-1/deployment/approval")
      .send({ decision: "approve", issueNumber: 12 })
      .expect(400);
    expect(req.calls.some((c) => c.path.endsWith("/comments"))).toBe(false);
  });

  it("refuses an issue someone else opened", async () => {
    routes["GET /repos/acme/infra/issues/12"] = {
      data: approvalIssue({ user: { login: "mallory" } }),
    };
    await request(app)
      .post("/api/environments/env-1/deployment/approval")
      .send({ decision: "reject", issueNumber: 12 })
      .expect(400);
  });

  it("rejects a decision that is not approve or reject", async () => {
    await request(app)
      .post("/api/environments/env-1/deployment/approval")
      .send({ decision: "lgtm", issueNumber: 12 })
      .expect(400);
  });

  it("asks to reconnect when the person's token is gone", async () => {
    github.userToken.mockRejectedValue(github.reconnectError());
    const res = await request(app)
      .post("/api/environments/env-1/deployment/approval")
      .send({ decision: "approve", issueNumber: 12 })
      .expect(409);
    expect(res.body.code).toBe("GITHUB_RECONNECT_REQUIRED");
  });
});

describe("GET /api/environments/:id/preflight", () => {
  it("passes for a ready environment", async () => {
    routes["GET /repos/acme/infra/branches/main/protection"] = { status: 404 };
    const res = await request(app).get("/api/environments/env-1/preflight").expect(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.checks.map((c) => c.id)).toEqual([
      "github-connection",
      "repository",
      "permissions",
      "aws-credential",
      "terraform-backend",
      "branch-protection",
    ]);
  });

  it("lists what blocks a deploy, each with a fix", async () => {
    routes["GET /repos/acme/infra/branches/main/protection"] = {
      data: { required_pull_request_reviews: {} },
    };
    routes["GET /repos/acme/infra/contents/.github/workflows/terraform-deploy.yml"] = {
      status: 404,
    };
    routes["GET /repos/acme/infra/actions/permissions"] = { data: { enabled: true } };
    jest.spyOn(github, "paginate").mockResolvedValue([{ name: "AWS_ACCESS_KEY_ID" }]);
    routes["GET /repos/acme/infra/keys/55"] = { status: 200, data: {} };
    env.terraform_backend = null;

    const res = await request(app)
      .get("/api/environments/env-1/preflight?stage=deploy")
      .expect(200);
    const failed = Object.fromEntries(res.body.checks.filter((c) => !c.ok).map((c) => [c.id, c]));
    expect(res.body.ok).toBe(false);
    expect(Object.keys(failed).sort()).toEqual(
      ["branch-protection", "secrets", "terraform-backend", "workflow"].sort(),
    );
    for (const check of Object.values(failed)) expect(check.fix).toEqual(expect.any(String));
    expect(failed.secrets.message).toMatch(/AWS_SECRET_ACCESS_KEY, TF_VAR_GIT_REPO_SSH_KEY/);
  });

  it("asks to reconnect before a deploy when the person's token is gone", async () => {
    github.userToken.mockRejectedValue(github.reconnectError());
    const res = await request(app)
      .get("/api/environments/env-1/preflight?stage=deploy")
      .expect(200);
    expect(res.body).toMatchObject({
      ok: false,
      checks: [{ id: "github-connection", ok: false }],
    });
  });

  it("reports a missing connection as a failed check", async () => {
    installationService.getOwnInstallation.mockRejectedValue(new Error("gone"));
    const res = await request(app).get("/api/environments/env-1/preflight").expect(200);
    expect(res.body).toMatchObject({ ok: false, checks: [{ id: "github-connection", ok: false }] });
  });
});

describe("parseApprovalIssue", () => {
  it("reads the title wait-for-approval.sh writes", () => {
    expect(
      deployService.parseApprovalIssue({
        title: "Approve Terraform destroy (Kubernetes) — run 5, attempt 2",
      }),
    ).toEqual({ action: "destroy", stack: "Kubernetes", runId: 5, attempt: 2 });
    expect(deployService.parseApprovalIssue({ title: "Something else" })).toBeNull();
  });
});
