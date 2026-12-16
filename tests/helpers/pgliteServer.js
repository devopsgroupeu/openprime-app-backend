// tests/helpers/pgliteServer.js
// A throwaway Postgres for tests: PGlite (Postgres compiled to WebAssembly)
// behind its wire-protocol server, in memory. Run as a child process, outside
// Jest's module sandbox, which blocks the dynamic import() PGlite needs.
//   node tests/helpers/pgliteServer.js <port>
// Prints "ready" once it accepts connections; exits when its parent goes.
const { PGlite } = require("@electric-sql/pglite");
const { PGLiteSocketServer } = require("@electric-sql/pglite-socket");

async function main() {
  const port = Number(process.argv[2]);
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 10 });
  await server.start();
  process.stdout.write("ready\n");
  // The test closes stdin (or dies): shut down with it.
  process.stdin.resume();
  process.stdin.on("end", async () => {
    await server.stop();
    await db.close();
    process.exit(0);
  });
}

main().catch((error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exit(1);
});
