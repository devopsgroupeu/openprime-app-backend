// tests/sshKeyPair.test.js
// The Argo CD deploy key OpenPrime generates: an OpenSSH ed25519 pair whose
// fingerprint matches what the environment page and GitHub show.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { generateDeployKeyPair } = require("../src/utils/sshKeyPair");
const { sshKeyFingerprint } = require("../src/utils/sshKey");

describe("generateDeployKeyPair", () => {
  it("returns an authorized_keys line and an OpenSSH private key", () => {
    const pair = generateDeployKeyPair();
    expect(pair.publicKey).toMatch(
      /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]+ openprime-argocd$/,
    );
    expect(pair.privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
    // The template's guard (terraform/kubernetes/_variables.tf).
    expect(pair.privateKey).toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
  });

  it("has the fingerprint OpenPrime computes from the private key", () => {
    const pair = generateDeployKeyPair();
    expect(sshKeyFingerprint(pair.privateKey)).toBe(pair.fingerprint);
  });

  it("is a new key every time", () => {
    expect(generateDeployKeyPair().publicKey).not.toBe(generateDeployKeyPair().publicKey);
  });

  // ssh-keygen ships with git on every CI image this repository uses; skip
  // where it is missing rather than fail.
  const hasKeygen = (() => {
    try {
      execFileSync("ssh-keygen", ["-?"], { stdio: "ignore" });
      return true;
    } catch (error) {
      return error.code !== "ENOENT";
    }
  })();

  (hasKeygen ? it : it.skip)("is read by ssh-keygen, which derives the same public key", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "op-keypair-"));
    try {
      const file = path.join(dir, "key");
      const pair = generateDeployKeyPair();
      fs.writeFileSync(file, pair.privateKey, { mode: 0o600 });
      const derived = execFileSync("ssh-keygen", ["-y", "-f", file]).toString().trim();
      expect(derived).toBe(pair.publicKey);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
