import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

const origin = 'https://issuer.example.test';
const issuer = `${origin}/api/auth`;
const callback = 'https://claude.ai/api/mcp/auth_callback';

const offline = () => {
  throw new Error('Local issuer forbids outbound network requests');
};

const redirect = (response) => {
  const location = response.headers.get('location');
  if (response.status !== 302 || !location) {
    throw new Error(
      `Expected an issuer redirect, received HTTP ${response.status}`
    );
  }
  return new URL(location, origin);
};

// Mirror the issuer UI's signed query, session cookies and consent decision.
// Never follow a social sign-in URL or make a request to the hosted callback.
const localBrowser = (request, { BrowserCookies, interceptProviders }) => {
  const cookies = new BrowserCookies();
  let subject;
  let oauthSessionHash;
  let approvedClient;

  const visit = async (url, body) => {
    const headers = new Headers({ cookie: cookies.header(), origin });
    if (body) {
      headers.set('content-type', 'application/json');
    } else {
      headers.set('accept', 'text/html');
    }
    const response = await request(
      new Request(url, {
        body: JSON.stringify(body),
        headers,
        method: body ? 'POST' : 'GET',
      })
    );
    cookies.consume(response);
    return response;
  };

  const login = async (page) => {
    const callbackURL = page.pathname + page.search;
    const signIn = await visit(`${issuer}/sign-in/social`, {
      callbackURL,
      errorCallbackURL: callbackURL,
      oauth_query: page.search.slice(1),
      provider: 'github',
    });
    if (!signIn.ok) {
      throw new Error(`Local issuer sign-in failed with HTTP ${signIn.status}`);
    }
    const challenge = await signIn.json();
    const github = new URL(challenge.url);
    const state = github.searchParams.get('state');
    if (
      !state ||
      github.origin + github.pathname !==
        'https://github.com/login/oauth/authorize'
    ) {
      throw new Error('Expected a GitHub authorization challenge');
    }
    const upstream = interceptProviders();
    try {
      const code = upstream.add({
        email: 'user@example.test',
        id: 'synthetic-user',
        name: 'Synthetic user',
      });
      const query = new URLSearchParams({ code, state });
      const next = redirect(await visit(`${issuer}/callback/github?${query}`));
      const session = await visit(`${issuer}/get-session`);
      const identity = await session.json();
      const id = identity?.user?.id;
      if (
        !id ||
        !identity?.session?.id ||
        (subject && subject !== id) ||
        !upstream.requests.some((key) => key === 'https://api.github.com/user')
      ) {
        throw new Error('Expected an authenticated synthetic GitHub profile');
      }
      subject = id;
      oauthSessionHash = createHash('sha256')
        .update(identity.session.id)
        .digest('hex');
      return next;
    } finally {
      upstream.restore();
    }
  };

  const consent = async (authorizationUrl, accept = true) => {
    const url = new URL(authorizationUrl);
    if (
      url.origin + url.pathname !== `${issuer}/oauth2/authorize` ||
      url.searchParams.get('redirect_uri') !== callback
    ) {
      throw new Error('Unexpected authorization endpoint or callback');
    }
    let page = redirect(await visit(url));
    if (page.origin === origin && page.pathname === '/sign-in') {
      page = await login(page);
    }
    if (!subject) {
      throw new Error('Expected an initial sign-in');
    }
    if (page.origin === origin && page.pathname === '/consent') {
      const decision = await visit(`${issuer}/oauth2/consent`, {
        accept,
        oauth_query: page.search.slice(1),
      });
      if (!decision.ok) {
        throw new Error(
          `Local issuer consent failed with HTTP ${decision.status}`
        );
      }
      const result = await decision.json();
      page = new URL(result.url);
    } else if (
      !accept ||
      approvedClient !== url.searchParams.get('client_id')
    ) {
      throw new Error('Expected an explicit consent prompt');
    }
    if (
      page.origin + page.pathname !== callback ||
      page.username ||
      page.password ||
      page.hash ||
      page.searchParams.get('state') !== url.searchParams.get('state')
    ) {
      throw new Error('Unexpected hosted callback or state');
    }
    if (accept && page.searchParams.has('code')) {
      approvedClient = url.searchParams.get('client_id');
    }
    return page;
  };

  return {
    consent,
    enrollment: () => {
      if (!subject) {
        throw new Error('Missing synthetic issuer session');
      }
      return { oauthSessionHash, subject };
    },
  };
};

// Run alone in an opt-in Bun process. Auth's intercepted GitHub requests
// fall back to the network guard until the caller closes this fixture.
export const createLocalIssuer = async ({ resource, scopes }) => {
  const root = process.env.OUTFITTER_AUTH_DIR;
  if (!root || !isAbsolute(root)) {
    throw new Error(
      'Set OUTFITTER_AUTH_DIR to the absolute Auth checkout path'
    );
  }
  const database = new Database(':memory:');
  const original = globalThis.fetch;
  globalThis.fetch = offline;
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      globalThis.fetch = original;
      database.close();
    }
  };
  try {
    const { createIssuer } = await import(join(root, 'src/auth.ts'));
    const { handleIssuer } = await import(join(root, 'src/handler.ts'));
    const fixture = await import(join(root, 'test/linked-fixture.ts'));
    const { getMigrations } = await import(
      Bun.resolveSync('better-auth/db/migration', root)
    );
    const auth = createIssuer({
      database,
      fetchClientMetadataResource: offline,
      human: {
        github: {
          clientId: 'synthetic-client',
          clientSecret: crypto.randomUUID(),
        },
        passkeys: false,
      },
      mcpOnboarding: true,
      origin,
      ownerId: crypto.randomUUID(),
      resources: [{ defaultScopes: scopes, resource, scopes }],
      secret: crypto.randomUUID(),
    });
    const migrations = await getMigrations(auth.options);
    await migrations.runMigrations();
    const request = async (input) => {
      if (closed || new URL(input.url).origin !== origin) {
        throw new Error('Local issuer request refused');
      }
      return await handleIssuer(input, auth);
    };
    return { close, issuer, request, ...localBrowser(request, fixture) };
  } catch (error) {
    close();
    throw error;
  }
};
