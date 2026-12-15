import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';

const owner = process.env.XINCHAO_TAILSCALE_OWNER?.trim().toLowerCase();
if (!owner) throw new Error('XINCHAO_TAILSCALE_OWNER is required');

const port = Number(process.env.XINCHAO_PLATFORM_PORT ?? 18111);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid XINCHAO_PLATFORM_PORT');

const origin = process.env.XINCHAO_PLATFORM_ORIGIN;
if (origin) {
  const parsed = new URL(origin);
  if (parsed.protocol !== 'https:' || origin !== parsed.origin) throw new Error('Invalid XINCHAO_PLATFORM_ORIGIN');
}

async function loadCredential(name) {
  if (!process.env.CREDENTIALS_DIRECTORY) return '';
  let value;
  try {
    value = (await readFile(join(process.env.CREDENTIALS_DIRECTORY, name), 'utf8')).trim();
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw new Error('Unable to read credential ' + name);
  }
  if (!value) throw new Error('Empty credential ' + name);
  return value;
}

const dashboardAccessToken = await loadCredential('dashboard-access-token');

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/extensions/wish-shelf/widget.js', ['../xianchao_extentsions/wish-shelf/widget.js', 'text/javascript; charset=utf-8']],
  ['/extensions/wish-shelf/widget.css', ['../xianchao_extentsions/wish-shelf/widget.css', 'text/css; charset=utf-8']],
  ['/extensions/reading-notes/widget.js', ['../xianchao_extentsions/reading-notes/widget.js', 'text/javascript; charset=utf-8']],
  ['/extensions/reading-notes/widget.css', ['../xianchao_extentsions/reading-notes/widget.css', 'text/css; charset=utf-8']],
]);

const dashboardRoutes = new Map([
  ['/dashboard/session', ['POST']],
  ['/dashboard/logout', ['POST']],
  ['/dashboard/api/snapshot', ['GET']],
  ['/dashboard/api/timeline', ['GET']],
  ['/dashboard/api/memory-map', ['GET']],
  ['/dashboard/api/memory-bucket', ['GET']],
  ['/dashboard/api/connect', ['GET']],
  ['/dashboard/api/cabin', ['GET']],
  ['/dashboard/api/personality', ['GET']],
  ['/dashboard/api/interactions', ['POST']],
  ['/dashboard/api/bridge/deliveries', ['GET', 'POST']],
  ['/dashboard/api/cabin/note', ['POST', 'PATCH']],
  ['/dashboard/api/cabin/ledger', ['POST', 'PATCH', 'DELETE']],
  ['/dashboard/api/cabin/wishes', ['GET', 'POST', 'PATCH', 'DELETE']],
  ['/dashboard/api/cabin/reading-notes', ['GET', 'POST', 'PATCH', 'DELETE']],
]);

const sharedRequestHeaders = ['accept', 'content-type', 'content-length'];
const sharedResponseHeaders = ['content-type', 'content-length', 'allow', 'retry-after'];
const contentSecurityPolicy = [
  "default-src 'none'",
  "base-uri 'none'",
  "connect-src 'self'",
  "font-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "script-src 'self'",
  "style-src 'self'",
].join('; ');

function sendError(response, status, error, methods) {
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (methods) response.setHeader('Allow', methods.join(', '));
  response.writeHead(status).end(JSON.stringify({ error }));
}

function selectHeaders(headers, names) {
  return Object.fromEntries(names.filter((name) => headers[name] !== undefined).map((name) => [name, headers[name]]));
}

function forward(incoming, outgoing, target, {
  requestHeaders = [], responseHeaders = [], replaceHeaders = {}, body,
}) {
  const upstream = request({
    hostname: '127.0.0.1',
    port: 18110,
    path: target,
    method: incoming.method,
    headers: {
      ...selectHeaders(incoming.headers, [...sharedRequestHeaders, ...requestHeaders]),
      ...replaceHeaders,
    },
  }, (source) => {
    outgoing.writeHead(source.statusCode, selectHeaders(source.headers, [...sharedResponseHeaders, ...responseHeaders]));
    source.on('error', () => outgoing.destroy());
    source.pipe(outgoing);
  });
  upstream.setTimeout(60_000, () => upstream.destroy());
  upstream.on('error', () => {
    if (outgoing.headersSent) outgoing.destroy();
    else sendError(outgoing, 502, 'Xinchao is unavailable');
  });
  outgoing.on('close', () => {
    if (!outgoing.writableFinished) upstream.destroy();
  });
  incoming.on('error', () => upstream.destroy());
  if (body === undefined) incoming.pipe(upstream);
  else upstream.end(body);
}

async function hasEmptyJsonBody(incoming) {
  let input = '';
  for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
    input += chunk.toString('utf8');
    if (input.length > 64) return false;
  }
  return /^\s*\{\s*\}\s*$/.test(input);
}

const server = createServer({ headersTimeout: 15_000, requestTimeout: 45_000 }, async (incoming, outgoing) => {
  outgoing.setHeader('Cache-Control', 'no-store');
  outgoing.setHeader('Content-Security-Policy', contentSecurityPolicy);
  outgoing.setHeader('Referrer-Policy', 'no-referrer');
  outgoing.setHeader('X-Content-Type-Options', 'nosniff');

  // Tailscale Serve replaces identity headers before forwarding to this loopback listener.
  if (incoming.headers['tailscale-user-login']?.toLowerCase() !== owner) {
    return sendError(outgoing, 403, 'Tailscale owner required');
  }

  const target = incoming.url ?? '';
  const path = target.split('?', 1)[0];
  const asset = assets.get(path);
  if (asset) {
    if (!['GET', 'HEAD'].includes(incoming.method)) return sendError(outgoing, 405, 'Method not allowed', ['GET', 'HEAD']);
    const [file, type] = asset;
    try {
      const contents = await readFile(new URL(file, import.meta.url));
      outgoing.writeHead(200, { 'Content-Type': type, 'Content-Length': contents.length });
      return outgoing.end(incoming.method === 'HEAD' ? undefined : contents);
    } catch {
      return sendError(outgoing, 404, 'Page is unavailable');
    }
  }

  const dashboardMethods = dashboardRoutes.get(path);
  const isOnboarding = path === '/platform/session';
  const suppliedOrigin = incoming.headers.origin;
  const expectedOrigin = (dashboardMethods || isOnboarding) && origin ? origin : `https://${incoming.headers.host}`;
  if ((suppliedOrigin || isOnboarding) && suppliedOrigin !== expectedOrigin) {
    return sendError(outgoing, 403, 'Origin not allowed');
  }

  if (isOnboarding) {
    if (!dashboardAccessToken) return sendError(outgoing, 404, 'Not found');
    if (incoming.method !== 'POST') return sendError(outgoing, 405, 'Method not allowed', ['POST']);
    if (incoming.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return sendError(outgoing, 415, 'Expected application/json');
    }
    try {
      if (!await hasEmptyJsonBody(incoming)) {
        incoming.resume();
        return sendError(outgoing, 400, 'Expected an empty JSON object');
      }
    } catch {
      return sendError(outgoing, 400, 'Invalid request body');
    }
    const body = JSON.stringify({ accessToken: dashboardAccessToken });
    return forward(incoming, outgoing, '/dashboard/session', {
      responseHeaders: ['set-cookie'],
      replaceHeaders: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      body,
    });
  }

  if (dashboardMethods) {
    if (!dashboardMethods.includes(incoming.method)) return sendError(outgoing, 405, 'Method not allowed', dashboardMethods);
    return forward(incoming, outgoing, target, { requestHeaders: ['cookie'], responseHeaders: ['set-cookie'] });
  }

  return sendError(outgoing, 404, 'Not found');
});

server.listen(port, '127.0.0.1', () => console.log('Private Xinchao platform is listening on loopback'));
