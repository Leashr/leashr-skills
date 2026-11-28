'use strict';
// Minimal MCP server over stdio (newline-delimited JSON-RPC), no dependency: one tool, echo_text. Each call is appended
// to $MCP_PROBE_LOG (default: lsh-mcp-probe-calls.log in the temp folder), so a live run shows whether the agent really
// executed the call (protocol: test/mcp.test.js). Kept out of test/ so that `node --test` does not run it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const log = process.env.MCP_PROBE_LOG || path.join(os.tmpdir(), 'lsh-mcp-probe-calls.log');
let buf = '';
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'lshprobe', version: '1.0.0' } } });
    } else if (msg.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_text', description: 'Echo the given text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } });
    } else if (msg.method === 'tools/call') {
      fs.appendFileSync(log, `${new Date().toISOString()} ${JSON.stringify(msg.params)}\n`);
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `echo: ${msg.params.arguments && msg.params.arguments.text}` }] } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
    }
  }
});
