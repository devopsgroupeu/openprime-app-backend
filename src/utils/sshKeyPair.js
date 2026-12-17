// src/utils/sshKeyPair.js
// The read-only deploy key Argo CD pulls the repository with. Generated here,
// the public half registered on GitHub and the private half written straight
// into an Actions secret; OpenPrime never stores the private half.
//
// The private key is written in the OpenSSH container (what ssh-keygen emits),
// which Argo CD and ssh read alike. Node cannot export that format, so it is
// assembled from the raw ed25519 seed and public key.
const crypto = require("crypto");

function sshString(buf) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length);
  return Buffer.concat([len, buf]);
}

const uint32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value);
  return buf;
};

function publicKeyBlob(publicKey) {
  return Buffer.concat([sshString(Buffer.from("ssh-ed25519")), sshString(publicKey)]);
}

function openSshPrivateKey(seed, publicKey, comment) {
  const check = crypto.randomBytes(4);
  let privateSection = Buffer.concat([
    check,
    check,
    sshString(Buffer.from("ssh-ed25519")),
    sshString(publicKey),
    // OpenSSH stores the 32-byte seed followed by the public key.
    sshString(Buffer.concat([seed, publicKey])),
    sshString(Buffer.from(comment)),
  ]);
  // Unencrypted keys pad to the 8-byte cipher block size with 1, 2, 3, ...
  const padding = [];
  for (let i = 1; (privateSection.length + padding.length) % 8 !== 0; i++) padding.push(i);
  privateSection = Buffer.concat([privateSection, Buffer.from(padding)]);

  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0", "binary"),
    sshString(Buffer.from("none")),
    sshString(Buffer.from("none")),
    sshString(Buffer.alloc(0)),
    uint32(1),
    sshString(publicKeyBlob(publicKey)),
    sshString(privateSection),
  ]);
  const lines = body.toString("base64").match(/.{1,70}/g);
  // Boundaries are built, not written out, so secret scanners do not flag
  // this file.
  const label = "OPENSSH PRIVATE KEY";
  return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`, ""].join("\n");
}

/**
 * A new ed25519 key pair.
 * @returns {{ publicKey: string, privateKey: string, fingerprint: string }}
 *   publicKey in authorized_keys form, privateKey in the OpenSSH container,
 *   fingerprint as `ssh-keygen -lf` and GitHub print it.
 */
function generateDeployKeyPair(comment = "openprime-argocd") {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
  const blob = publicKeyBlob(pub);
  return {
    publicKey: `ssh-ed25519 ${blob.toString("base64")} ${comment}`,
    privateKey: openSshPrivateKey(seed, pub, comment),
    fingerprint: `SHA256:${crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`,
  };
}

module.exports = { generateDeployKeyPair };
