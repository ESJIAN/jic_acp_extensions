#!/usr/bin/env node
import { DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT } from '@jlc-acp/protocol';
import { JlcAcpBridgeServer } from './server.js';

const port = Number(process.env.JLC_ACP_PORT || process.env.PORT || DEFAULT_BRIDGE_PORT);
const host = process.env.JLC_ACP_HOST || process.env.HOST || DEFAULT_BRIDGE_HOST;

const server = new JlcAcpBridgeServer({ host, port });

server
  .start()
  .then(() => {
    console.log(`[jlc-acp-bridge] Listening on ws://${host}:${server.addressPort}`);
    console.log(`[jlc-acp-bridge] Health check:  http://${host}:${server.addressPort}/health`);
    console.log(`[jlc-acp-bridge] MCP relay:     http://${host}:${server.addressPort}/internal/rpc`);
    console.log(
      `[jlc-acp-bridge] Default agent is the built-in mock ACP agent. Switch to any ACP CLI in the EasyEDA Pro panel.`
    );
  })
  .catch((err) => {
    console.error('[jlc-acp-bridge] Failed to start:', err);
    process.exit(1);
  });

const shutdown = async () => {
  console.log('\n[jlc-acp-bridge] Shutting down...');
  await server.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
