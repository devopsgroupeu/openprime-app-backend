// src/services/githubInstallationService.js
// Connecting GitHub: the install redirect, the callback, the user's
// installations and their repositories.
const { Op } = require("sequelize");
const { GithubInstallation } = require("../models");
const { logger } = require("../utils/logger");
const { getGithubAppConfig } = require("../config/githubApp");
const { createState, verifyState } = require("../utils/oauthState");
const { decryptCredentials } = require("../utils/credentialCrypto");
const github = require("./githubAppService");

// GitHub's own rule for repository names, minus the names git cannot use.
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.publicCode = code;
  return error;
}

function settingsUrl(row) {
  const { webUrl } = getGithubAppConfig();
  return row.account_type === "Organization"
    ? `${webUrl}/organizations/${row.account_login}/settings/installations/${row.installation_id}`
    : `${webUrl}/settings/installations/${row.installation_id}`;
}

function serializeInstallation(row) {
  return {
    id: row.id,
    installationId: Number(row.installation_id),
    accountLogin: row.account_login,
    accountType: row.account_type,
    repositorySelection: row.repository_selection,
    githubUserLogin: row.github_user_login,
    revoked: Boolean(row.revoked_at),
    settingsUrl: settingsUrl(row),
  };
}

function serializeRepository(repo) {
  return {
    id: repo.id,
    owner: repo.owner?.login,
    name: repo.name,
    fullName: repo.full_name,
    private: Boolean(repo.private),
    defaultBranch: repo.default_branch || null,
    // GitHub reports a repository without commits as size 0.
    empty: repo.size === 0,
  };
}

function installUrl(userId) {
  const { slug, webUrl, stateSecret } = getGithubAppConfig();
  const state = createState(userId, stateSecret);
  return {
    url: `${webUrl}/apps/${slug}/installations/new?state=${encodeURIComponent(state)}`,
    state,
  };
}

/**
 * Connect starts on GitHub's sign-in page rather than the install page: an
 * account that already has the App installed is sent from the install page to
 * the App's settings and never comes back with a code.
 */
function authorizeUrl(userId) {
  const { clientId, webUrl, stateSecret } = getGithubAppConfig();
  const state = createState(userId, stateSecret);
  return {
    url: `${webUrl}/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}&state=${encodeURIComponent(state)}`,
    state,
  };
}

/** Store (or refresh) one installation for this user, with the user's tokens. */
async function saveInstallation(userId, installation, me, tokens) {
  const values = {
    user_id: userId,
    installation_id: installation.id,
    account_login: installation.account?.login || null,
    account_type: installation.account?.type || null,
    account_id: installation.account?.id || null,
    repository_selection: installation.repository_selection || null,
    github_user_id: me.id,
    github_user_login: me.login,
    revoked_at: null,
    ...github.tokenColumns(tokens),
  };
  let row = await GithubInstallation.findOne({
    where: { user_id: userId, installation_id: installation.id },
  });
  if (row) {
    await row.update(values);
  } else {
    row = await GithubInstallation.create(values);
  }
  logger.info("GitHub installation connected", {
    userId,
    installationId: installation.id,
    accountType: values.account_type,
  });
  return row;
}

/**
 * The browser comes back from GitHub with a code, and with an installation id
 * when it comes from the install page. That id is only trusted once GitHub
 * lists it among the installations this person's token can see; otherwise
 * anyone could attach someone else's installation by editing the callback URL.
 * Without an id (back from the sign-in page) every installation of the App the
 * token sees is stored, or, if there is none, the install page is next.
 */
async function connect(userId, { code, installationId, state, setupAction }) {
  const { stateSecret } = getGithubAppConfig();
  if (!verifyState(state, userId, stateSecret)) {
    throw httpError(400, "The GitHub sign-in expired or was started by someone else. Try again.");
  }
  if (setupAction === "request") {
    // An organization member asked an owner to install the App; nothing to
    // store until an owner approves it.
    return { pending: true, account: null };
  }
  if (!code) throw httpError(400, "GitHub did not send an authorization code. Try again.");

  const tokens = await github.exchangeCode(code);
  const { data: me } = await github.request({
    token: tokens.token,
    path: "/user",
    operation: "user",
  });
  const installations = await github.paginate({
    token: tokens.token,
    path: "/user/installations",
    operation: "user",
    pick: (data) => data.installations || [],
  });
  if (!installationId) {
    if (installations.length === 0) {
      return { needsInstall: true, installUrl: installUrl(userId).url };
    }
    const rows = [];
    for (const installation of installations) {
      rows.push(await saveInstallation(userId, installation, me, tokens));
    }
    const serialized = rows.map(serializeInstallation);
    return { installations: serialized, installation: serialized[0] };
  }

  const wanted = Number(installationId);
  const installation = installations.find((item) => item.id === wanted);
  if (!installation) {
    throw httpError(403, "This GitHub installation is not available to your GitHub account.");
  }
  const row = await saveInstallation(userId, installation, me, tokens);
  return { installation: serializeInstallation(row) };
}

/** The caller's installation row, or a 404 that does not say whether it exists. */
async function getOwnInstallation(userId, id) {
  const row = await GithubInstallation.findOne({ where: { id, user_id: userId } });
  if (!row) throw httpError(404, "GitHub connection not found");
  return row;
}

/**
 * The caller's installations, refreshed from GitHub (account name, which
 * repositories it may use); one GitHub no longer knows is flagged revoked.
 */
async function listInstallations(userId) {
  const rows = await GithubInstallation.findAll({
    where: { user_id: userId },
    order: [["created_at", "ASC"]],
  });
  await Promise.all(
    rows.map(async (row) => {
      try {
        const { data } = await github.request({
          token: github.appJwt(),
          path: `/app/installations/${row.installation_id}`,
          operation: "app",
        });
        await row.update({
          account_login: data.account?.login || row.account_login,
          account_type: data.account?.type || row.account_type,
          repository_selection: data.repository_selection || row.repository_selection,
          ...(data.suspended_at ? { revoked_at: new Date(data.suspended_at) } : {}),
        });
      } catch (error) {
        if (error.githubStatus === 404) {
          await row.update({ revoked_at: row.revoked_at || new Date() });
        } else {
          logger.warn("Could not refresh a GitHub installation", {
            installationId: row.installation_id,
            error: error.message,
          });
        }
      }
    }),
  );
  return rows.map(serializeInstallation);
}

/** Forget a connection in OpenPrime; uninstalling the App stays on GitHub. */
async function removeInstallation(userId, id) {
  const row = await getOwnInstallation(userId, id);
  const url = settingsUrl(row);
  // The other connections of the same GitHub sign-in hold the same token:
  // revoke it with the last of them only.
  const sharing = row.github_user_id
    ? await GithubInstallation.count({
        where: {
          user_id: userId,
          github_user_id: row.github_user_id,
          id: { [Op.ne]: row.id },
        },
      })
    : 0;
  if (sharing === 0) await github.revokeUserToken(decryptCredentials(row.user_token));
  await row.destroy();
  logger.info("GitHub installation disconnected", { userId, installationId: row.installation_id });
  return { settingsUrl: url };
}

async function listRepositories(userId, id) {
  const row = await getOwnInstallation(userId, id);
  if (row.revoked_at) throw github.reconnectError();
  const token = await github.userToken(row);
  const repositories = await github.paginate({
    token,
    path: `/user/installations/${row.installation_id}/repositories`,
    operation: "repos",
    pick: (data) => data.repositories || [],
  });
  return repositories.map(serializeRepository);
}

/**
 * Create an empty private repository in the installation's account. The user
 * token is used for both account types: an installation token cannot create a
 * repository in a personal account. One call: see below.
 */
async function createRepository(userId, id, { name }) {
  if (typeof name !== "string" || !REPO_NAME_RE.test(name) || name === "." || name === "..") {
    throw httpError(
      400,
      "Repository name may contain letters, digits, '.', '-' and '_', at most 100 characters",
    );
  }
  const row = await getOwnInstallation(userId, id);
  if (row.revoked_at) throw github.reconnectError();
  const personal = row.account_type !== "Organization";
  if (personal && row.account_login && row.github_user_login !== row.account_login) {
    throw httpError(400, `Only ${row.account_login} can create repositories in that account.`);
  }
  const token = await github.userToken(row);

  let repo;
  try {
    ({ data: repo } = await github.request({
      token,
      method: "POST",
      path: personal ? "/user/repos" : `/orgs/${encodeURIComponent(row.account_login)}/repos`,
      body: { name, private: true, auto_init: false, has_wiki: false, has_projects: false },
      operation: "repos",
    }));
  } catch (error) {
    if (error.githubStatus === 422 && /already exists/i.test(error.message)) {
      throw httpError(
        409,
        `A repository named ${name} already exists. Pick it from the list instead.`,
        "REPOSITORY_EXISTS",
      );
    }
    throw error;
  }

  // Nothing to add to the installation: GitHub gives it the repository the
  // App created, also when it is limited to selected repositories. Adding it
  // by hand takes a classic personal access token; with the App's token it
  // answers 403 "Resource not accessible by integration".
  logger.info("GitHub repository created", { userId, repositoryId: repo.id });
  return { repository: serializeRepository(repo) };
}

module.exports = {
  authorizeUrl,
  installUrl,
  connect,
  getOwnInstallation,
  listInstallations,
  removeInstallation,
  listRepositories,
  createRepository,
  serializeInstallation,
  serializeRepository,
  settingsUrl,
};
