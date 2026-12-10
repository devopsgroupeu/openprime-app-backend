// src/config/githubApp.js
const crypto = require("crypto");
// GitHub App settings. Read per call, not at module load, so tests can switch
// the feature on and off, and a backend without an App still starts: the
// feature is on once an App is configured (GITHUB_APP_ID), no separate flag.

const DEFAULT_API_URL = "https://api.github.com";
const DEFAULT_WEB_URL = "https://github.com";

function isGithubAppEnabled() {
  return Boolean(process.env.GITHUB_APP_ID?.trim());
}

// The PEM may arrive from a secret store with escaped line breaks, or pasted
// as one line with them gone or turned into spaces. A PEM without its line
// breaks is not a key to jsonwebtoken, so the body is wrapped again at 64.
const PEM = /^(-----BEGIN [A-Z ]+-----)([\s\S]*?)(-----END [A-Z ]+-----)$/;

function normalisePem(value) {
  if (!value) return "";
  const pem = value.replace(/\\n/g, "\n").trim();
  const match = PEM.exec(pem);
  if (!match) return `${pem}\n`;
  const [, begin, body, end] = match;
  const lines = body.replace(/\s+/g, "").match(/.{1,64}/g) || [];
  return `${[begin, ...lines, end].join("\n")}\n`;
}

/**
 * The key the OAuth state is signed with, without GITHUB_OAUTH_STATE_SECRET:
 * derived from the credentials encryption key (HKDF), so that key is not
 * also a signing key.
 */
function derivedStateSecret() {
  const key = process.env.CREDENTIALS_ENCRYPTION_KEY;
  if (!key) return "";
  return Buffer.from(
    crypto.hkdfSync("sha256", key, "", "openprime github oauth state", 32),
  ).toString("hex");
}

/**
 * The App's settings. Throws when the feature is on but a value is missing, so
 * a misconfigured install fails on the first GitHub call with a clear message
 * instead of a 401 from GitHub.
 */
function getGithubAppConfig() {
  const config = {
    appId: process.env.GITHUB_APP_ID || "",
    slug: process.env.GITHUB_APP_SLUG || "",
    clientId: process.env.GITHUB_APP_CLIENT_ID || "",
    clientSecret: process.env.GITHUB_APP_CLIENT_SECRET || "",
    privateKey: normalisePem(process.env.GITHUB_APP_PRIVATE_KEY),
    apiUrl: (process.env.GITHUB_API_URL || DEFAULT_API_URL).replace(/\/+$/, ""),
    webUrl: (process.env.GITHUB_WEB_URL || DEFAULT_WEB_URL).replace(/\/+$/, ""),
    stateSecret: process.env.GITHUB_OAUTH_STATE_SECRET || derivedStateSecret(),
  };
  const missing = ["appId", "slug", "clientId", "clientSecret", "privateKey", "stateSecret"].filter(
    (key) => !config[key],
  );
  if (missing.length > 0) {
    throw new Error(`GitHub App is not configured: missing ${missing.join(", ")}`);
  }
  return config;
}

module.exports = { isGithubAppEnabled, getGithubAppConfig };
