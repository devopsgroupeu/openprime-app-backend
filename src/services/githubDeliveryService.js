// src/services/githubDeliveryService.js
// The push job for a GitHub App repository: everything the generated pipeline
// needs before it can run, then the code.
//
//   1. the read-only deploy key Argo CD pulls with, and its private half as
//      the TF_VAR_GIT_REPO_SSH_KEY secret (rotated together, since the
//      private half is never stored);
//   2. the AWS secrets, from the environment's cloud credential, every time
//      (the credential may have been rotated);
//   3. the push, over HTTPS with an installation token.
//
// Secrets come first: the push itself starts a pipeline run (on: push), which
// fails without them.
const { Environment, CloudCredential } = require("../models");
const { logger } = require("../utils/logger");
const { GITHUB_APP_PROVIDER } = require("../utils/sshKey");
const { generateDeployKeyPair } = require("../utils/sshKeyPair");
const github = require("./githubAppService");
const installationService = require("./githubInstallationService");
const pipelineSecrets = require("./pipelineSecrets");

// What a push job may do on the one repository, and nothing more.
const DELIVERY_PERMISSIONS = {
  administration: "write",
  contents: "write",
  workflows: "write",
  secrets: "write",
  metadata: "read",
};

function permanentError(message, code) {
  const error = new Error(message);
  error.permanent = true;
  if (code) error.publicCode = code;
  return error;
}

const repoPath = (git) => `/repos/${encodeURIComponent(git.owner)}/${encodeURIComponent(git.name)}`;

/**
 * The environment row, its GitHub repository settings and connection,
 * user-scoped. Shared with the deploy service.
 */
async function loadGithubContext(environmentId, userId) {
  const environment = await Environment.findOne({ where: { id: environmentId, user_id: userId } });
  if (!environment) {
    const error = new Error("Environment not found");
    error.status = 404;
    throw error;
  }
  const git = environment.git_repository;
  if (git?.provider !== GITHUB_APP_PROVIDER) {
    const error = permanentError(
      "This environment does not use a GitHub repository connected through OpenPrime",
      "GITHUB_NOT_CONNECTED",
    );
    error.status = 409;
    throw error;
  }
  let installation;
  try {
    installation = await installationService.getOwnInstallation(userId, git.installationId);
  } catch {
    throw github.reconnectError(
      "The GitHub connection this environment uses was removed. Connect GitHub again and pick the repository.",
    );
  }
  if (installation.revoked_at) throw github.reconnectError();
  return { environment, git, installation };
}

/**
 * The repository's Argo CD key is there, or a new one is registered.
 * `remember` stores a new key's id at once: a failure before its secret is
 * set must not leave a key on GitHub that the next try does not know about.
 */
async function ensureArgocdKey(token, git, { force = false, remember } = {}) {
  const base = repoPath(git);
  if (git.argocdDeployKeyId && !force) {
    const { status } = await github.request({
      token,
      path: `${base}/keys/${git.argocdDeployKeyId}`,
      operation: "keys",
      allow: [404],
    });
    if (status === 200 && git.secretsSetAt) return null;
  }

  const pair = generateDeployKeyPair();
  if (git.argocdDeployKeyId) {
    await github.request({
      token,
      method: "DELETE",
      path: `${base}/keys/${git.argocdDeployKeyId}`,
      operation: "keys",
      allow: [404],
    });
  }
  const { data: key } = await github.request({
    token,
    method: "POST",
    path: `${base}/keys`,
    body: { title: "OpenPrime Argo CD (read-only)", key: pair.publicKey, read_only: true },
    operation: "keys",
  });
  // No secretsSetAt until the secrets are set: the next try replaces this
  // key (its private half is gone) instead of keeping it.
  await remember({ argocdDeployKeyId: key.id, argocdKeyFingerprint: pair.fingerprint });
  await pipelineSecrets.setSecrets(token, git.owner, git.name, {
    [pipelineSecrets.ARGOCD_KEY_SECRET]: pair.privateKey,
  });
  return { id: key.id, fingerprint: pair.fingerprint };
}

async function awsSecretsFor(environment, userId) {
  if (!environment.cloud_credential_id) {
    throw permanentError("Pick an AWS account for this environment, then push again.");
  }
  const credential = await CloudCredential.findOne({
    where: { id: environment.cloud_credential_id, user_id: userId },
  });
  const secrets = pipelineSecrets.awsSecrets(credential?.credentials);
  if (!secrets) {
    throw permanentError(
      "The environment's AWS account has no access key stored. Update it in Settings, Cloud credentials.",
    );
  }
  return secrets;
}

/**
 * Run the push job for a GitHub App environment.
 * @param {{ environmentId: string, userId: string, zipBuffer: Buffer, force?: boolean }} args
 */
async function deliver({ environmentId, userId, zipBuffer, force = false }) {
  const environmentService = require("./environmentService");
  const { environment, git, installation } = await loadGithubContext(environmentId, userId);
  if (!git.repositoryId) {
    throw permanentError("Pick the repository again in the environment's settings.");
  }
  const awsSecrets = await awsSecretsFor(environment, userId);

  const { token } = await github.installationToken(installation.installation_id, {
    repositoryIds: [git.repositoryId],
    permissions: DELIVERY_PERMISSIONS,
  });

  const remember = async (keyFields) => {
    const { secretsSetAt: _unset, ...rest } = environment.git_repository;
    await environment.update({ git_repository: { ...rest, ...keyFields } });
  };
  const key = await ensureArgocdKey(token, git, { force, remember });
  const secretsSet = await pipelineSecrets.setSecrets(token, git.owner, git.name, awsSecrets);
  if (key) secretsSet.unshift(pipelineSecrets.ARGOCD_KEY_SECRET);

  const updated = {
    ...git,
    ...(key && { argocdDeployKeyId: key.id, argocdKeyFingerprint: key.fingerprint }),
    secretsSetAt: new Date().toISOString(),
  };
  await environment.update({ git_repository: updated });

  const pushResult = await environmentService.pushInfrastructure(
    zipBuffer,
    { url: `https://github.com/${git.owner}/${git.name}.git`, branch: git.branch },
    { https: { token } },
  );

  logger.info("GitHub delivery finished", {
    environmentId,
    argocdKeyAdded: Boolean(key),
    secretsSet,
    upToDate: pushResult.upToDate,
  });
  return { ...pushResult, argocdKeyAdded: Boolean(key), secretsSet };
}

module.exports = { deliver, loadGithubContext, ensureArgocdKey, DELIVERY_PERMISSIONS, repoPath };
