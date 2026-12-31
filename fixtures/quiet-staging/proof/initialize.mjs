import assert from 'node:assert/strict';

// Exercise the public Worker surface. The witness endpoint is never public.
export const initializeFixture = async (request, resource, operator) => {
  const check = async (path, method, expected, authenticated = false) => {
    const response = await request(
      new Request(new URL(path, resource), {
        headers: authenticated ? { authorization: `Bearer ${operator}` } : {},
        method,
      })
    );
    try {
      assert.equal(response.status, expected, path);
    } finally {
      await response.body?.cancel();
    }
  };
  await check('/mcp', 'POST', 503);
  await check('/operator/initialize', 'PUT', 401);
  await check('/operator/initialize', 'PUT', 200, true);
  await check('/operator/initialize', 'PUT', 409, true);
  await check('/private/continuity', 'POST', 404, true);
  await check('/operator/status', 'GET', 401);
  await check('/operator/status', 'POST', 405, true);
  await check('/operator/status', 'GET', 200, true);
};
