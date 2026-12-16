"use strict";

// 20261209120000-add-user-last-seen-at.js
// Adds users.last_seen_at: when the user last made an authenticated request,
// written at most once an hour per user (src/middleware/auth.js). It feeds the
// active-user counts of the usage metrics (src/services/usageMetrics.js).
//
// Existing rows start from last_login, the last time the user's row was synced
// from a token, so the active-user gauges are not empty until everyone has come
// back. It is a time the user was certainly active, so it can only undercount.
//
// One transaction, and every step can run twice: a failed PreSync attempt
// leaves nothing behind, and a retry after a partial run (should one ever
// happen) does not fail on "column already exists". No index: the usage
// queries count the whole table, and an index would cost every hourly write.
module.exports = {
  async up({ context: queryInterface }) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP WITH TIME ZONE",
        { transaction },
      );
      await queryInterface.sequelize.query(
        "UPDATE users SET last_seen_at = last_login WHERE last_seen_at IS NULL",
        { transaction },
      );
    });
  },

  async down({ context: queryInterface }) {
    await queryInterface.sequelize.query("ALTER TABLE users DROP COLUMN IF EXISTS last_seen_at");
  },
};
