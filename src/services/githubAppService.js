// src/services/githubAppService.js
// Every GitHub call and every GitHub token of the GitHub App integration goes
// through this module; nothing else reads a token.
//
// Two kinds of token:
//   - installation tokens (1 h), minted from the App JWT per call and scoped
//     down to the one repository and the permissions the caller needs. Used
//     for pushing, keys, secrets, dispatch and reading runs.
//   - the user access token (8 h, refreshable for 6 months), stored encrypted
//     per installation row. Used only where GitHub or the pipeline needs the
//     person: listing their installations, creating a repository in a
//     personal account, and posting approval comments (wait-for-approval.sh
//     ignores comments by bots).
const axios = require("axios");
const jwt = require("jsonwebtoken");
const { logger } = require("../utils/logger");
const { getRequestId } = require("../utils/requestContext");
const { encryptCredentials, decryptCredentials } = require("../utils/credentialCrypto");
const { maskTokens } = require("../utils/redact");
const { getGithubAppConfig } = require("../config/githubApp");
const { githubRequestsTotal } = require("../utils/metrics");

const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 30000;
// Refresh or re-mint this long before GitHub's expiry, so a token never
// expires in the middle of a push.
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

const OPERATIONS = [
  "app",
  "installation_token",
  "oauth",
  "user",
  "repos",
  "keys",
  "secrets",
  "actions",
  "issues",
];
for (const operation of OPERATIONS) {
  for (const outcome of ["success", "error"]) {
    githubRequestsTotal.inc({ operation, outcome }, 0);
  }
}

/**
 * A GitHub failure, already mapped to what OpenPrime answers: `status` is the
 * HTTP status for our client, `githubStatus` what GitHub said. `permanent`
 * marks failures a job retry cannot fix; `response.status` lets the job
 * worker's isRetryable see GitHub's status.
 */
class GithubApiError extends Error {
  constructor(message, { status = 502, githubStatus, code, permanent = false } = {}) {
    super(maskTokens(message));
    this.name = "GithubApiError";
    this.status = status;
    this.githubStatus = githubStatus;
    this.publicCode = code;
    this.code = code;
    this.permanent = permanent;
    // GitHub's own message, tokens masked: safe and useful to show, even
    // for an outage (502/503).
    this.expose = true;
    if (githubStatus) this.response = { status: githubStatus };
  }
}

function reconnectError(
  message = "Connect GitHub again: OpenPrime's access to GitHub has expired or was revoked.",
) {
  return new GithubApiError(message, {
    status: 409,
    code: "GITHUB_RECONNECT_REQUIRED",
    permanent: true,
  });
}

function mapError(error, operation) {
  if (error instanceof GithubApiError) return error;
  const githubStatus = error.response?.status;
  const data = error.response?.data;
  const detail =
    (data && typeof data === "object" && (data.message || data.error_description)) || error.message;
  const errors = Array.isArray(data?.errors)
    ? data.errors.map((e) => (typeof e === "string" ? e : e.message || e.code)).filter(Boolean)
    : [];
  const message = `GitHub ${operation}: ${detail}${errors.length ? ` (${errors.join("; ")})` : ""}`;
  if (!githubStatus) {
    // Network failure: retryable, keep the errno for isRetryable.
    const mapped = new GithubApiError(message, { status: 502 });
    mapped.code = error.code;
    return mapped;
  }
  const rateLimited =
    (githubStatus === 403 || githubStatus === 429) &&
    (error.response.headers?.["x-ratelimit-remaining"] === "0" || /rate limit/i.test(detail));
  if (rateLimited) return new GithubApiError(message, { status: 503, githubStatus: 503 });
  if (githubStatus >= 500) return new GithubApiError(message, { status: 502, githubStatus });
  // A token GitHub no longer accepts (revoked there, or an App key that does
  // not match). Never OpenPrime's own 401, which signs the user out.
  if (githubStatus === 401) {
    const reconnect = reconnectError();
    reconnect.githubStatus = 401;
    return reconnect;
  }
  if (githubStatus === 422) {
    return new GithubApiError(message, { status: 400, githubStatus, permanent: true });
  }
  return new GithubApiError(message, { status: githubStatus, githubStatus, permanent: true });
}

/**
 * One GitHub REST call. `token` is a bearer token (installation, user or App
 * JWT). Returns the axios response; non-2xx statuses throw a GithubApiError
 * unless listed in `allow`.
 */
async function request({ token, method = "GET", path, body, params, operation, allow = [] }) {
  const { apiUrl } = getGithubAppConfig();
  try {
    const response = await axios({
      method,
      url: `${apiUrl}${path}`,
      data: body,
      params,
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "openprime-backend",
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(getRequestId() && { "X-Request-ID": getRequestId() }),
      },
      validateStatus: (status) => (status >= 200 && status < 300) || allow.includes(status),
    });
    githubRequestsTotal.inc({ operation, outcome: "success" });
    return response;
  } catch (error) {
    githubRequestsTotal.inc({ operation, outcome: "error" });
    const mapped = mapError(error, operation);
    logger.warn("GitHub request failed", {
      operation,
      method,
      path,
      githubStatus: mapped.githubStatus,
      error: mapped.message,
    });
    throw mapped;
  }
}

/** Follow `page` until a page is short, up to `maxPages`. */
async function paginate({ token, path, params = {}, operation, pick, maxPages = 10 }) {
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    const { data } = await request({
      token,
      path,
      params: { ...params, per_page: 100, page },
      operation,
    });
    const batch = pick ? pick(data) : data;
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

function appJwt(now = Date.now()) {
  const { appId, privateKey } = getGithubAppConfig();
  const iat = Math.floor(now / 1000) - 60;
  // GitHub accepts at most 10 minutes.
  return jwt.sign({ iat, exp: iat + 9 * 60, iss: String(appId) }, privateKey, {
    algorithm: "RS256",
  });
}

const tokenCache = new Map();

/**
 * An installation token, scoped to `repositoryIds` and `permissions` when
 * given. Cached per scope until shortly before it expires. A 404/401 means the
 * App was uninstalled or lost access: that needs the user, not a retry.
 * @returns {Promise<{ token: string, expiresAt: Date, permissions: object }>}
 */
async function installationToken(installationId, { repositoryIds, permissions } = {}) {
  const key = JSON.stringify([String(installationId), repositoryIds || null, permissions || null]);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt.getTime() - TOKEN_MARGIN_MS > Date.now()) return cached;

  let response;
  try {
    response = await request({
      token: appJwt(),
      method: "POST",
      path: `/app/installations/${installationId}/access_tokens`,
      body: {
        ...(repositoryIds && { repository_ids: repositoryIds }),
        ...(permissions && { permissions }),
      },
      operation: "installation_token",
    });
  } catch (error) {
    if ([401, 404].includes(error.githubStatus)) {
      throw reconnectError(
        "The OpenPrime GitHub App is no longer installed on this account, or lost access to the repository. Connect GitHub again.",
      );
    }
    throw error;
  }
  const minted = {
    token: response.data.token,
    expiresAt: new Date(response.data.expires_at),
    permissions: response.data.permissions || {},
  };
  // One entry per installation and scope: drop the ones that have expired,
  // so the cache does not grow for the life of the pod.
  for (const [cachedKey, entry] of tokenCache) {
    if (entry.expiresAt.getTime() - TOKEN_MARGIN_MS <= Date.now()) tokenCache.delete(cachedKey);
  }
  tokenCache.set(key, minted);
  return minted;
}

function clearTokenCache() {
  tokenCache.clear();
}

const tokenCacheSize = () => tokenCache.size;

const expiryFrom = (seconds, now = Date.now()) =>
  seconds ? new Date(now + Number(seconds) * 1000) : null;

async function oauthTokenRequest(params) {
  const { clientId, clientSecret, webUrl } = getGithubAppConfig();
  let data;
  try {
    ({ data } = await axios.post(
      `${webUrl}/login/oauth/access_token`,
      { client_id: clientId, client_secret: clientSecret, ...params },
      { headers: { Accept: "application/json" }, timeout: REQUEST_TIMEOUT_MS },
    ));
    githubRequestsTotal.inc({ operation: "oauth", outcome: "success" });
  } catch (error) {
    githubRequestsTotal.inc({ operation: "oauth", outcome: "error" });
    throw mapError(error, "oauth");
  }
  // The OAuth endpoint answers 200 with an `error` field.
  if (data?.error) {
    const error = new GithubApiError(
      `GitHub sign-in failed: ${data.error_description || data.error}`,
      {
        status: 400,
        code:
          data.error === "bad_refresh_token" ? "GITHUB_RECONNECT_REQUIRED" : "GITHUB_OAUTH_FAILED",
        permanent: true,
      },
    );
    error.oauthError = data.error;
    throw error;
  }
  const now = Date.now();
  return {
    token: data.access_token,
    expiresAt: expiryFrom(data.expires_in, now),
    refreshToken: data.refresh_token || null,
    refreshExpiresAt: expiryFrom(data.refresh_token_expires_in, now),
  };
}

/** Exchange the code GitHub sent to the callback for a user access token. */
function exchangeCode(code) {
  return oauthTokenRequest({ code });
}

/** Columns of a github_installations row for a set of user tokens. */
function tokenColumns(tokens) {
  return {
    user_token: tokens.token ? encryptCredentials(tokens.token) : null,
    user_token_expires_at: tokens.expiresAt,
    refresh_token: tokens.refreshToken ? encryptCredentials(tokens.refreshToken) : null,
    refresh_token_expires_at: tokens.refreshExpiresAt,
  };
}

const refreshing = new Map();

const fresh = (row) => {
  const token = decryptCredentials(row.user_token);
  const expiresAt = row.user_token_expires_at
    ? new Date(row.user_token_expires_at).getTime()
    : null;
  return token && (expiresAt === null || expiresAt - TOKEN_MARGIN_MS > Date.now()) ? token : null;
};

const TOKEN_FIELDS = [
  "user_token",
  "user_token_expires_at",
  "refresh_token",
  "refresh_token_expires_at",
];

/**
 * The installation row's user access token, refreshed when it is about to
 * expire.
 *
 * One sign-in stores its token pair on every installation it listed (a
 * personal account and an organization), and a refresh token is single use.
 * So the refresh holds a row lock on all of that sign-in's rows (SELECT ...
 * FOR UPDATE) and reads them again once it has it: a refresh by another pod
 * (the API's replicas, the worker) finishes first, and this one then finds
 * the new pair instead of spending the old one and giving the connection up
 * as revoked. Within one process the same refresh is shared.
 */
async function userToken(installation) {
  const current = fresh(installation);
  if (current) return current;
  if (!decryptCredentials(installation.refresh_token)) throw reconnectError();

  const signIn =
    installation.user_id && installation.github_user_id
      ? { user_id: installation.user_id, github_user_id: installation.github_user_id }
      : { id: installation.id };
  const key = signIn.id || `${signIn.user_id}:${signIn.github_user_id}`;

  if (!refreshing.has(key)) {
    const run = (async () => {
      const { sequelize, GithubInstallation } = require("../models");
      let revoked = false;
      const token = await sequelize.transaction(async (transaction) => {
        const rows = await GithubInstallation.findAll({
          where: signIn,
          order: [["id", "ASC"]],
          lock: transaction.LOCK.UPDATE,
          transaction,
        });
        const row = rows.find((r) => r.id === installation.id) || rows[0];
        if (!row) return null;
        // Refreshed by someone else while this one waited for the lock.
        const refreshed = fresh(row);
        if (refreshed) {
          for (const field of TOKEN_FIELDS) installation[field] = row[field];
          return refreshed;
        }
        const refreshToken = decryptCredentials(row.refresh_token);
        if (!refreshToken) return null;
        let tokens;
        try {
          tokens = await oauthTokenRequest({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
          });
        } catch (error) {
          if (error.oauthError !== "bad_refresh_token") throw error;
          revoked = true;
          return null;
        }
        const columns = tokenColumns(tokens);
        await GithubInstallation.update(columns, { where: signIn, transaction });
        Object.assign(installation, columns);
        return tokens.token;
      });
      if (token) return token;
      // GitHub refused the newest pair: the authorization is gone.
      if (revoked) {
        await installation.update({ revoked_at: new Date() });
      }
      throw reconnectError();
    })().finally(() => refreshing.delete(key));
    refreshing.set(key, run);
  }
  return refreshing.get(key);
}

/** Revoke a user access token on GitHub (best effort, on disconnect). */
async function revokeUserToken(token) {
  if (!token) return;
  const { clientId, clientSecret, apiUrl } = getGithubAppConfig();
  try {
    await axios.delete(`${apiUrl}/applications/${clientId}/token`, {
      auth: { username: clientId, password: clientSecret },
      data: { access_token: token },
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": API_VERSION },
      timeout: REQUEST_TIMEOUT_MS,
    });
  } catch (error) {
    logger.warn("Could not revoke the GitHub user token", { error: maskTokens(error.message) });
  }
}

module.exports = {
  GithubApiError,
  reconnectError,
  request,
  paginate,
  appJwt,
  installationToken,
  clearTokenCache,
  tokenCacheSize,
  exchangeCode,
  tokenColumns,
  userToken,
  revokeUserToken,
};
