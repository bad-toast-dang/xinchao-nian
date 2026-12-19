import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { createMijiaClient } from './oh2p-mijia-client.mjs';

async function startMockMcp(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    res.setHeader('Mcp-Session-Id', 'mijia-sess-1');
    if (body.method === 'initialize') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
    }
    if (body.method === 'notifications/initialized') {
      return res.writeHead(204).end();
    }
    const result = await handler(body);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return 'http://127.0.0.1:' + server.address().port + '/mcp';
}

test('Mijia client lists scenes/devices and runs scenes without replay on write error', async (t) => {
  let runCalls = 0;
  const url = await startMockMcp(t, (body) => {
    const name = body.params?.name;
    if (name === 'mijia_list_scenes') {
      return { content: [{ type: 'text', text: JSON.stringify([{ id: 'sc-1', name: '回家模式' }]) }] };
    }
    if (name === 'mijia_list_devices') {
      return { content: [{ type: 'text', text: JSON.stringify([{ id: 'dev-1', name: '台灯', power: false }]) }] };
    }
    if (name === 'mijia_run_scene') {
      runCalls += 1;
      return { isError: true, content: [{ type: 'text', text: 'scene timeout' }] };
    }
    return { content: [] };
  });

  const client = createMijiaClient({ url, token: 'test-mijia-token' });
  const scenes = await client.listScenes();
  assert.equal(scenes.length, 1);
  assert.equal(scenes[0].name, '回家模式');
  const devices = await client.listDevices();
  assert.equal(devices[0].power, false);
  await assert.rejects(() => client.runScene({ sceneId: 'sc-1', name: '回家模式' }), /scene timeout/);
  assert.equal(runCalls, 1);
});
