"use strict";

// 20261208120001-add-environment-deploy-run.js
// The last pipeline run OpenPrime started on GitHub for an environment. A
// cached copy for the list and the setup guide; GitHub stays the source of
// truth (GET /api/environments/:id/deployment reads it live).
const COLUMNS = {
  last_deploy_run_id: "BIGINT",
  last_deploy_action: "STRING",
  last_deploy_at: "DATE",
  last_deploy_status: "STRING",
  last_deploy_conclusion: "STRING",
};

module.exports = {
  async up({ context: queryInterface, Sequelize }) {
    for (const [column, type] of Object.entries(COLUMNS)) {
      await queryInterface.addColumn("environments", column, {
        type: Sequelize[type],
        allowNull: true,
        defaultValue: null,
      });
    }
  },

  async down({ context: queryInterface }) {
    for (const column of Object.keys(COLUMNS).reverse()) {
      await queryInterface.removeColumn("environments", column);
    }
  },
};
