// src/models/GithubInstallation.js
// A GitHub App installation a user connected, with that user's GitHub user
// access token. The user token is what creates repositories in a personal
// account and posts approval comments as the person (the generated pipeline's
// wait-for-approval.sh ignores bot comments); everything else uses short-lived
// installation tokens minted per call.
const { DataTypes } = require("sequelize");
const { sequelize } = require("../config/database");

const GithubInstallation = sequelize.define(
  "GithubInstallation",
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    user_id: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: "users", key: "id" },
    },
    installation_id: { type: DataTypes.BIGINT, allowNull: false },
    account_login: { type: DataTypes.STRING, allowNull: true },
    account_type: { type: DataTypes.STRING, allowNull: true },
    account_id: { type: DataTypes.BIGINT, allowNull: true },
    repository_selection: { type: DataTypes.STRING, allowNull: true },
    github_user_id: { type: DataTypes.BIGINT, allowNull: true },
    github_user_login: { type: DataTypes.STRING, allowNull: true },
    // Encrypted with utils/credentialCrypto (iv:tag:ciphertext). Kept as the
    // stored form here; githubAppService decrypts at the point of use.
    user_token: { type: DataTypes.TEXT, allowNull: true },
    user_token_expires_at: { type: DataTypes.DATE, allowNull: true },
    refresh_token: { type: DataTypes.TEXT, allowNull: true },
    refresh_token_expires_at: { type: DataTypes.DATE, allowNull: true },
    revoked_at: { type: DataTypes.DATE, allowNull: true },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    updated_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  },
  {
    tableName: "github_installations",
    indexes: [{ unique: true, fields: ["user_id", "installation_id"] }, { fields: ["user_id"] }],
  },
);

// Tokens never leave the process in a serialised row.
GithubInstallation.prototype.toJSON = function toJSON() {
  const { user_token: _u, refresh_token: _r, ...rest } = this.get({ plain: true });
  return rest;
};

module.exports = GithubInstallation;
