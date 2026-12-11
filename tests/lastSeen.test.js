// tests/lastSeen.test.js
// users.last_seen_at: the user service writes behind it. The throttle in the
// auth middleware is in authMiddleware.test.js, the migration that adds the
// column runs against a real Postgres in usagePostgres.test.js.
const { Op } = require("sequelize");

const HOUR = 60 * 60 * 1000;

describe("userService", () => {
  // The real service against the mocked models of tests/setup.js.
  const userService = jest.requireActual("../src/services/userService");
  const { User } = require("../src/models");

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-12-09T12:00:00Z") });
    User.update = jest.fn().mockResolvedValue([1]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe("touchLastSeen", () => {
    it("writes now, only on a row not seen within the interval, without touching updated_at", async () => {
      await expect(userService.touchLastSeen("kc-1", HOUR)).resolves.toBe(true);

      expect(User.update).toHaveBeenCalledWith(
        { last_seen_at: new Date("2026-12-09T12:00:00Z") },
        {
          where: {
            keycloak_id: "kc-1",
            [Op.or]: [
              { last_seen_at: null },
              { last_seen_at: { [Op.lt]: new Date("2026-12-09T11:00:00Z") } },
            ],
          },
          silent: true,
        },
      );
    });

    it("reports false when another pod already wrote within the hour, or there is no row", async () => {
      User.update.mockResolvedValue([0]);

      await expect(userService.touchLastSeen("kc-1", HOUR)).resolves.toBe(false);
    });
  });

  describe("findOrCreateUser", () => {
    const tokenUser = {
      id: "kc-new",
      username: "new",
      email: "new@example.com",
      firstName: "New",
      lastName: "User",
      fullName: "New User",
    };

    it("creates the row with last_seen_at set, so a first request is never lost", async () => {
      User.findOrCreate = jest.fn().mockResolvedValue([{ id: 1, username: "new" }, true]);

      await userService.findOrCreateUser(tokenUser);

      expect(User.findOrCreate.mock.calls[0][0].defaults).toEqual(
        expect.objectContaining({
          keycloak_id: "kc-new",
          last_seen_at: new Date("2026-12-09T12:00:00Z"),
        }),
      );
    });

    it("leaves last_seen_at to the hourly write when the row exists", async () => {
      const user = { id: 1, username: "new", update: jest.fn().mockResolvedValue() };
      User.findOrCreate = jest.fn().mockResolvedValue([user, false]);

      await userService.findOrCreateUser(tokenUser);

      expect(user.update.mock.calls[0][0]).not.toHaveProperty("last_seen_at");
    });
  });
});
