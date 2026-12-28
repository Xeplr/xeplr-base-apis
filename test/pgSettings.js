// Where the Postgres tests find a server: BASE_APIS_TEST_PG (JSON), else the
// PG_HOST / PG_PORT / PG_USER / PG_PASSWORD every xeplr package's tests and
// the commit gate use. null (the tests skip) with neither.
module.exports = function pgSettings() {
  if (process.env.BASE_APIS_TEST_PG) return JSON.parse(process.env.BASE_APIS_TEST_PG);
  if (process.env.PG_HOST) {
    return { host: process.env.PG_HOST, port: Number(process.env.PG_PORT || 5432), user: process.env.PG_USER, password: process.env.PG_PASSWORD || '' };
  }
  return null;
};
