// src/services/pipelineSecrets.js
// The Actions secrets the generated pipeline reads
// (templates/.github/workflows/terraform-deploy.yml), sealed with the
// repository's public key as GitHub requires (libsodium sealed box).
const sodium = require("libsodium-wrappers");
const github = require("./githubAppService");

const AWS_SECRET_NAMES = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
const ARGOCD_KEY_SECRET = "TF_VAR_GIT_REPO_SSH_KEY";

async function sealSecret(value, publicKeyBase64) {
  await sodium.ready;
  const sealed = sodium.crypto_box_seal(
    sodium.from_string(value),
    sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL),
  );
  return sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
}

function repoPath(owner, name) {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/**
 * Set `secrets` ({ NAME: value }) on the repository. A null value deletes the
 * secret, so a stale one (a session token from an earlier credential) does not
 * linger. Returns the names that were set.
 */
async function setSecrets(token, owner, name, secrets) {
  const base = repoPath(owner, name);
  const { data: publicKey } = await github.request({
    token,
    path: `${base}/actions/secrets/public-key`,
    operation: "secrets",
  });
  const set = [];
  for (const [secretName, value] of Object.entries(secrets)) {
    if (value === null || value === undefined || value === "") {
      await github.request({
        token,
        method: "DELETE",
        path: `${base}/actions/secrets/${secretName}`,
        operation: "secrets",
        allow: [404],
      });
      continue;
    }
    await github.request({
      token,
      method: "PUT",
      path: `${base}/actions/secrets/${secretName}`,
      body: { encrypted_value: await sealSecret(value, publicKey.key), key_id: publicKey.key_id },
      operation: "secrets",
    });
    set.push(secretName);
  }
  return set;
}

/** Names (never values) of the repository's Actions secrets. */
async function listSecretNames(token, owner, name) {
  const secrets = await github.paginate({
    token,
    path: `${repoPath(owner, name)}/actions/secrets`,
    operation: "secrets",
    pick: (data) => data.secrets || [],
  });
  return secrets.map((secret) => secret.name);
}

/** The pipeline's AWS secrets from a decrypted cloud credential. */
function awsSecrets(credentials) {
  const accessKey = credentials?.accessKey ?? credentials?.accessKeyId;
  const secretKey = credentials?.secretKey ?? credentials?.secretAccessKey;
  if (!accessKey || !secretKey) return null;
  return {
    AWS_ACCESS_KEY_ID: accessKey,
    AWS_SECRET_ACCESS_KEY: secretKey,
    AWS_SESSION_TOKEN: credentials?.sessionToken || null,
  };
}

module.exports = {
  sealSecret,
  setSecrets,
  listSecretNames,
  awsSecrets,
  AWS_SECRET_NAMES,
  ARGOCD_KEY_SECRET,
  REQUIRED_SECRETS: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", ARGOCD_KEY_SECRET],
};
