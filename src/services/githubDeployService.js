// src/services/githubDeployService.js
// Starting and following the generated pipeline on GitHub.
//
// A run lasts far longer than a job may (two approval waits of up to 55
// minutes each), so it is not a worker job: Deploy dispatches the workflow
// and GET .../deployment reads the run from GitHub on request, cached briefly.
//
// Approvals: the pipeline's wait-for-approval.sh opens an issue per stack and
// reads only comments by human accounts with write access. OpenPrime posts
// the decision with the person's user token, so it counts as theirs; a
// comment by the App's bot would be ignored.
const { CloudCredential } = require("../models");
const { logger } = require("../utils/logger");
const { githubDeploysTotal } = require("../utils/metrics");
const github = require("./githubAppService");
const pipelineSecrets = require("./pipelineSecrets");
const { loadGithubContext, repoPath, DELIVERY_PERMISSIONS } = require("./githubDeliveryService");

const WORKFLOW_FILE = "terraform-deploy.yml";
const WORKFLOW_PATH = `.github/workflows/${WORKFLOW_FILE}`;
const ACTIONS = ["plan", "apply", "destroy"];
// Series at zero, so the first deploy after a restart is seen by increase().
for (const action of ACTIONS) githubDeploysTotal.inc({ action }, 0);
const APPROVAL_JOBS = ["apply:aws", "apply:k8s", "destroy:aws", "destroy:k8s"];
// wait-for-approval.sh gives up after 55 minutes.
const APPROVAL_TIMEOUT_MS = 55 * 60 * 1000;
const STATUS_CACHE_MS = 10 * 1000;
const APPROVING_PERMISSIONS = new Set(["admin", "maintain", "write"]);

const DEPLOY_PERMISSIONS = {
  actions: "write",
  issues: "write",
  contents: "read",
  metadata: "read",
};

// Replaced in tests.
const deps = { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

const statusCache = new Map();

function invalidate(environmentId) {
  for (const key of statusCache.keys()) {
    if (key.endsWith(`:${environmentId}`)) statusCache.delete(key);
  }
}

function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.publicCode = code;
  return error;
}

async function repoToken(installation, git, permissions = DEPLOY_PERMISSIONS) {
  const { token } = await github.installationToken(installation.installation_id, {
    repositoryIds: [git.repositoryId],
    permissions,
  });
  return token;
}

// The person's token where available, so GITHUB_ACTOR is the person and not
// the bot (the approval script's second-approver mode compares against it).
async function userTokenOrNull(installation) {
  try {
    return await github.userToken(installation);
  } catch (error) {
    if (error.publicCode !== "GITHUB_RECONNECT_REQUIRED") throw error;
    return null;
  }
}

async function deliveryBranch(token, git) {
  if (git.branch && git.branch !== "HEAD") return git.branch;
  const { data } = await github.request({ token, path: repoPath(git), operation: "repos" });
  return data.default_branch;
}

/** The newest workflow_dispatch run of the workflow on `branch` since `since`. */
async function findDispatchedRun(token, git, branch, since) {
  const { data } = await github.request({
    token,
    path: `${repoPath(git)}/actions/workflows/${WORKFLOW_FILE}/runs`,
    params: {
      event: "workflow_dispatch",
      branch,
      created: `>=${new Date(since.getTime() - 5000).toISOString()}`,
      per_page: 10,
    },
    operation: "actions",
  });
  const runs = (data.workflow_runs || []).sort(
    (a, b) => new Date(b.created_at) - new Date(a.created_at),
  );
  return runs[0] || null;
}

async function fetchRun(token, git, runId) {
  const { data } = await github.request({
    token,
    path: `${repoPath(git)}/actions/runs/${runId}`,
    operation: "actions",
  });
  return data;
}

async function deploy(
  userId,
  environmentId,
  { action, skipFinalSnapshot = false, confirm, force = false },
) {
  if (!ACTIONS.includes(action)) throw httpError(400, "action must be plan, apply or destroy");
  const { environment, git, installation } = await loadGithubContext(environmentId, userId);
  if (environment.last_push_status !== "succeeded" || !git.secretsSetAt) {
    throw httpError(409, "Push the code to GitHub first.", "NOT_PUSHED");
  }
  if (action === "destroy" && confirm !== environment.name) {
    throw httpError(400, "Type the environment's name to confirm destroying it");
  }

  // The run is started as the person, never as the App: its actor is who
  // second-approver mode keeps from approving (wait-for-approval.sh), and as
  // the App bot anyone could approve their own run. Without the person's
  // token this asks to reconnect GitHub.
  const dispatchToken = await github.userToken(installation);
  const token = await repoToken(installation, git);
  if (environment.last_deploy_run_id && environment.last_deploy_status !== "completed" && !force) {
    const run = await fetchRun(token, git, environment.last_deploy_run_id).catch(() => null);
    if (run && run.status !== "completed") {
      throw httpError(
        409,
        "A deployment is already running. Wait for it or cancel it on GitHub.",
        "DEPLOY_IN_PROGRESS",
      );
    }
  }

  const branch = await deliveryBranch(token, git);
  const dispatchedAt = new Date();
  const inputs = { terraform_action: action };
  if (action === "destroy") inputs.skip_final_snapshot = Boolean(skipFinalSnapshot);
  const { data } = await github.request({
    token: dispatchToken,
    method: "POST",
    path: `${repoPath(git)}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
    body: { ref: branch, inputs, return_run_details: true },
    operation: "actions",
  });

  // Newer GitHub answers with the run; otherwise find it, it shows up within
  // seconds.
  let runId = data?.workflow_run_id || null;
  let runUrl = data?.html_url || null;
  for (let attempt = 0; !runId && attempt < 10; attempt++) {
    await deps.sleep(2000);
    const run = await findDispatchedRun(token, git, branch, dispatchedAt);
    if (run) {
      runId = run.id;
      runUrl = run.html_url;
    }
  }

  await environment.update({
    last_deploy_run_id: runId,
    last_deploy_action: action,
    last_deploy_at: dispatchedAt,
    last_deploy_status: "queued",
    last_deploy_conclusion: null,
  });
  invalidate(environmentId);
  githubDeploysTotal.inc({ action });
  logger.info("Deployment dispatched", { environmentId, action, runId });
  return {
    runId,
    url: runUrl || `https://github.com/${git.owner}/${git.name}/actions/workflows/${WORKFLOW_FILE}`,
  };
}

const ISSUE_TITLE_RE =
  /^Approve Terraform (apply|destroy) \((AWS|Kubernetes)\) .* run (\d+), attempt (\d+)$/;

function parseApprovalIssue(issue) {
  const match = ISSUE_TITLE_RE.exec(issue.title || "");
  if (!match) return null;
  return { action: match[1], stack: match[2], runId: Number(match[3]), attempt: Number(match[4]) };
}

async function findApprovalIssue(token, git, run) {
  const { data } = await github.request({
    token,
    path: `${repoPath(git)}/issues`,
    params: { state: "open", creator: "github-actions[bot]", sort: "created", per_page: 30 },
    operation: "issues",
  });
  return (
    (data || []).find((issue) => {
      const parsed = parseApprovalIssue(issue);
      return parsed && parsed.runId === run.id && parsed.attempt === (run.run_attempt || 1);
    }) || null
  );
}

async function secondApproverMode(token, git) {
  const { status, data } = await github
    .request({
      token,
      path: `${repoPath(git)}/actions/variables/OPENPRIME_REQUIRE_SECOND_APPROVER`,
      operation: "actions",
      allow: [403, 404],
    })
    .catch(() => ({ status: 0 }));
  return status === 200 && String(data?.value).trim() === "true";
}

/** Whether this person may decide, and why not, per wait-for-approval.sh. */
async function approvalRights(installation, git, run, token) {
  const userToken = await userTokenOrNull(installation);
  if (!userToken) {
    return { canDecide: false, reason: "Connect GitHub again to approve from OpenPrime." };
  }
  const login = installation.github_user_login;
  const { data } = await github.request({
    token,
    path: `${repoPath(git)}/collaborators/${encodeURIComponent(login)}/permission`,
    operation: "repos",
  });
  if (!APPROVING_PERMISSIONS.has(data?.permission)) {
    return {
      canDecide: false,
      reason: `${login} needs write access to the repository to approve.`,
    };
  }
  const requesters = [run.actor?.login, run.triggering_actor?.login].filter(Boolean);
  if (requesters.includes(login) && (await secondApproverMode(token, git))) {
    return {
      canDecide: false,
      reason:
        "Second-approver mode is on: someone other than the person who started the run has to approve. Share the issue link.",
    };
  }
  return { canDecide: true, reason: null };
}

async function approvalFor(installation, git, run, jobs, token) {
  if (run.status === "completed") return null;
  const waiting = jobs.some(
    (job) => APPROVAL_JOBS.includes(job.name) && job.status === "in_progress",
  );
  if (!waiting) return null;
  const issue = await findApprovalIssue(token, git, run);
  if (!issue) return null;
  const parsed = parseApprovalIssue(issue);
  const artifact = /https:\/\/[^\s)]+\/actions\/runs\/\d+\/artifacts\/\d+/.exec(issue.body || "");
  return {
    stack: parsed.stack,
    action: parsed.action,
    issueNumber: issue.number,
    issueUrl: issue.html_url,
    planArtifactUrl: artifact ? artifact[0] : null,
    expiresAt: new Date(new Date(issue.created_at).getTime() + APPROVAL_TIMEOUT_MS).toISOString(),
    ...(await approvalRights(installation, git, run, token)),
  };
}

async function readDeployment(userId, environmentId) {
  const { environment, git, installation } = await loadGithubContext(environmentId, userId);
  if (!environment.last_deploy_at && !environment.last_deploy_run_id) return null;
  const token = await repoToken(installation, git);

  let runId = environment.last_deploy_run_id;
  if (!runId) {
    const branch = await deliveryBranch(token, git);
    const found = await findDispatchedRun(token, git, branch, new Date(environment.last_deploy_at));
    if (!found) {
      return {
        runId: null,
        url: null,
        action: environment.last_deploy_action,
        status: "queued",
        conclusion: null,
        startedAt: environment.last_deploy_at,
        updatedAt: environment.last_deploy_at,
        jobs: [],
        approval: null,
      };
    }
    runId = found.id;
  }

  const run = await fetchRun(token, git, runId);
  const { data: jobsData } = await github.request({
    token,
    path: `${repoPath(git)}/actions/runs/${runId}/attempts/${run.run_attempt || 1}/jobs`,
    params: { per_page: 100 },
    operation: "actions",
  });
  const jobs = (jobsData.jobs || []).map((job) => ({
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    url: job.html_url,
  }));
  const approval = await approvalFor(installation, git, run, jobs, token);

  const cached = {
    last_deploy_run_id: run.id,
    last_deploy_status: run.status,
    last_deploy_conclusion: run.conclusion || null,
  };
  if (
    environment.last_deploy_run_id !== cached.last_deploy_run_id ||
    environment.last_deploy_status !== cached.last_deploy_status ||
    environment.last_deploy_conclusion !== cached.last_deploy_conclusion
  ) {
    await environment.update(cached);
  }

  return {
    runId: run.id,
    url: run.html_url,
    action: environment.last_deploy_action,
    status: run.status,
    conclusion: run.conclusion || null,
    startedAt: run.run_started_at || run.created_at,
    updatedAt: run.updated_at,
    jobs,
    approval,
  };
}

async function getDeployment(userId, environmentId) {
  const key = `${userId}:${environmentId}`;
  const hit = statusCache.get(key);
  if (hit && hit.at + STATUS_CACHE_MS > Date.now()) return hit.value;
  const value = await readDeployment(userId, environmentId);
  statusCache.set(key, { at: Date.now(), value });
  return value;
}

async function decide(userId, environmentId, { decision, issueNumber }) {
  if (!["approve", "reject"].includes(decision)) {
    throw httpError(400, "decision must be approve or reject");
  }
  const number = Number(issueNumber);
  if (!Number.isInteger(number) || number < 1) throw httpError(400, "issueNumber is required");

  const { environment, git, installation } = await loadGithubContext(environmentId, userId);
  if (!environment.last_deploy_run_id)
    throw httpError(409, "No deployment is waiting for approval");
  const token = await repoToken(installation, git);
  const { data: issue } = await github.request({
    token,
    path: `${repoPath(git)}/issues/${number}`,
    operation: "issues",
  });
  const parsed = parseApprovalIssue(issue);
  // Only the approval issue of this environment's current run: the endpoint
  // must not become a way to comment on any issue in the repository.
  if (
    !parsed ||
    issue.user?.login !== "github-actions[bot]" ||
    parsed.runId !== Number(environment.last_deploy_run_id)
  ) {
    throw httpError(400, "That issue is not an approval request of this environment's deployment");
  }
  if (issue.state !== "open") throw httpError(409, "This approval request is already closed");

  const userToken = await github.userToken(installation);
  await github.request({
    token: userToken,
    method: "POST",
    path: `${repoPath(git)}/issues/${number}/comments`,
    body: { body: decision },
    operation: "issues",
  });
  invalidate(environmentId);
  logger.info("Deployment decision posted", { environmentId, decision, issueNumber: number });
  return { ok: true };
}

function check(id, ok, message, fix = null) {
  return { id, ok: Boolean(ok), message, fix: ok ? null : fix };
}

/**
 * What would make a push or a deploy fail, checked before it is started.
 * Each check that cannot run says so and fails, rather than hiding behind
 * the one before it.
 */
async function preflight(userId, environmentId, stage = "push") {
  const checks = [];
  let context;
  try {
    context = await loadGithubContext(environmentId, userId);
    // A deploy is started with the person's own token (see deploy).
    if (stage === "deploy") await github.userToken(context.installation);
    checks.push(check("github-connection", true, "GitHub is connected"));
  } catch (error) {
    if (error.status === 404) throw error;
    checks.push(
      check("github-connection", false, error.message, "Connect GitHub and pick the repository."),
    );
    return { ok: false, checks };
  }
  const { environment, git, installation } = context;

  let token = null;
  let granted = {};
  try {
    const minted = await github.installationToken(installation.installation_id, {
      repositoryIds: [git.repositoryId],
    });
    token = minted.token;
    granted = minted.permissions;
    checks.push(check("repository", true, `OpenPrime can reach ${git.owner}/${git.name}`));
  } catch (error) {
    checks.push(
      check(
        "repository",
        false,
        `OpenPrime cannot reach ${git.owner}/${git.name}: ${error.message}`,
        "Give the OpenPrime GitHub App access to this repository on GitHub.",
      ),
    );
  }

  if (token) {
    const required = { ...DELIVERY_PERMISSIONS, actions: "write", issues: "write" };
    const missing = Object.entries(required)
      .filter(([name, level]) => !(granted[name] === "write" || granted[name] === level))
      .map(([name]) => name);
    checks.push(
      check(
        "permissions",
        missing.length === 0,
        missing.length === 0
          ? "The GitHub App has the permissions it needs"
          : `The GitHub App is missing permissions: ${missing.join(", ")}`,
        "Accept the App's new permissions on GitHub (the installation's settings page).",
      ),
    );
  }

  const credential = environment.cloud_credential_id
    ? await CloudCredential.findOne({
        where: { id: environment.cloud_credential_id, user_id: userId },
      })
    : null;
  checks.push(
    check(
      "aws-credential",
      Boolean(pipelineSecrets.awsSecrets(credential?.credentials)),
      credential ? "AWS account with an access key" : "No AWS account picked",
      "Pick an AWS account with an access key in the environment's settings.",
    ),
  );
  checks.push(
    check(
      "terraform-backend",
      Boolean(environment.terraform_backend?.enabled),
      environment.terraform_backend?.enabled
        ? "Terraform state storage is set"
        : "No Terraform state storage",
      "Create the state storage (Create backend) in the environment's settings; the pipeline refuses to run without it.",
    ),
  );

  if (token) {
    const branch = git.branch && git.branch !== "HEAD" ? git.branch : null;
    if (branch) {
      const { status, data } = await github
        .request({
          token,
          path: `${repoPath(git)}/branches/${encodeURIComponent(branch)}/protection`,
          operation: "repos",
          allow: [403, 404],
        })
        .catch(() => ({ status: 0 }));
      const blocking =
        status === 200 && (data?.required_pull_request_reviews || data?.restrictions);
      checks.push(
        check(
          "branch-protection",
          !blocking,
          blocking
            ? `Branch ${branch} only accepts changes through pull requests or from listed people`
            : `OpenPrime may push to ${branch}`,
          "Pick another branch, or allow the OpenPrime GitHub App to push to this one in the branch protection rules.",
        ),
      );
    }
  }

  if (stage === "deploy") {
    checks.push(
      check(
        "pushed",
        environment.last_push_status === "succeeded",
        environment.last_push_status === "succeeded"
          ? "The code is in the repository"
          : "The code has not been pushed yet",
        "Click Push to GitHub first.",
      ),
    );
    if (token) {
      const ref = await deliveryBranch(token, git).catch(() => undefined);
      const workflow = await github
        .request({
          token,
          path: `${repoPath(git)}/contents/${WORKFLOW_PATH}`,
          params: ref ? { ref } : undefined,
          operation: "repos",
          allow: [404],
        })
        .catch(() => ({ status: 0 }));
      checks.push(
        check(
          "workflow",
          workflow.status === 200,
          workflow.status === 200
            ? "The pipeline is in the repository"
            : `${WORKFLOW_PATH} is missing`,
          "Push to GitHub again.",
        ),
      );
      const actions = await github
        .request({ token, path: `${repoPath(git)}/actions/permissions`, operation: "actions" })
        .catch(() => ({ data: null }));
      checks.push(
        check(
          "actions-enabled",
          actions.data?.enabled !== false,
          actions.data?.enabled === false ? "GitHub Actions is turned off" : "GitHub Actions is on",
          "Turn on Actions in the repository's settings (Actions, General).",
        ),
      );
      const names = await pipelineSecrets
        .listSecretNames(token, git.owner, git.name)
        .catch(() => []);
      const missingSecrets = pipelineSecrets.REQUIRED_SECRETS.filter(
        (name) => !names.includes(name),
      );
      checks.push(
        check(
          "secrets",
          missingSecrets.length === 0,
          missingSecrets.length === 0
            ? "The pipeline secrets are set"
            : `Missing pipeline secrets: ${missingSecrets.join(", ")}`,
          "Push to GitHub again; OpenPrime sets them.",
        ),
      );
      const key = git.argocdDeployKeyId
        ? await github
            .request({
              token,
              path: `${repoPath(git)}/keys/${git.argocdDeployKeyId}`,
              operation: "keys",
              allow: [404],
            })
            .catch(() => ({ status: 0 }))
        : { status: 404 };
      checks.push(
        check(
          "argocd-key",
          key.status === 200,
          key.status === 200 ? "Argo CD can read the repository" : "The Argo CD key is missing",
          "Push to GitHub again; OpenPrime adds it.",
        ),
      );
    }
  }

  return { ok: checks.every((item) => item.ok), checks };
}

function clearStatusCache() {
  statusCache.clear();
}

module.exports = {
  deploy,
  getDeployment,
  decide,
  preflight,
  parseApprovalIssue,
  clearStatusCache,
  deps,
  ACTIONS,
};
