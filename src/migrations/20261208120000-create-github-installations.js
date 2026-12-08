"use strict";

// 20261208120000-create-github-installations.js
// GitHub App installations connected per user, with the user's GitHub tokens
// (encrypted by the application, see src/utils/credentialCrypto.js).
module.exports = {
  async up({ context: queryInterface, Sequelize }) {
    await queryInterface.createTable("github_installations", {
      id: { type: Sequelize.UUID, primaryKey: true, defaultValue: Sequelize.UUIDV4 },
      user_id: {
        type: Sequelize.UUID,
        allowNull: false,
        references: { model: "users", key: "id" },
        onUpdate: "CASCADE",
        onDelete: "CASCADE",
      },
      installation_id: { type: Sequelize.BIGINT, allowNull: false },
      account_login: { type: Sequelize.STRING, allowNull: true },
      account_type: { type: Sequelize.STRING, allowNull: true },
      account_id: { type: Sequelize.BIGINT, allowNull: true },
      repository_selection: { type: Sequelize.STRING, allowNull: true },
      github_user_id: { type: Sequelize.BIGINT, allowNull: true },
      github_user_login: { type: Sequelize.STRING, allowNull: true },
      user_token: { type: Sequelize.TEXT, allowNull: true },
      user_token_expires_at: { type: Sequelize.DATE, allowNull: true },
      refresh_token: { type: Sequelize.TEXT, allowNull: true },
      refresh_token_expires_at: { type: Sequelize.DATE, allowNull: true },
      revoked_at: { type: Sequelize.DATE, allowNull: true },
      created_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal("CURRENT_TIMESTAMP"),
      },
      updated_at: {
        type: Sequelize.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal("CURRENT_TIMESTAMP"),
      },
    });
    await queryInterface.addIndex("github_installations", ["user_id", "installation_id"], {
      unique: true,
    });
    await queryInterface.addIndex("github_installations", ["user_id"]);
  },

  async down({ context: queryInterface }) {
    await queryInterface.dropTable("github_installations");
  },
};
