import dotenv from 'dotenv';
dotenv.config();

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { authenticateMcpBearerToken, mcpStore } from './mcpStore.js';
import { createCoLearnMcpServer } from './mcpServer.js';

function parseCliArg(flag: string): string | undefined {
  const prefix = `${flag}=`;
  const match = process.argv.find((a) => a.startsWith(prefix));
  if (match) return match.slice(prefix.length).trim();
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1].trim();
  return undefined;
}

const DEFAULT_RENDER_MCP_URL = 'https://colearn-backend-tzo9.onrender.com/mcp';

async function main() {
  const rawToken =
    parseCliArg('--token') ||
    (process.env.COLEARN_MCP_TOKEN && process.env.COLEARN_MCP_TOKEN.trim()) ||
    '';

  const forceLocal = process.argv.includes('--local');

  const remoteUrl = forceLocal
    ? ''
    : parseCliArg('--url') ||
      (process.env.COLEARN_MCP_URL && process.env.COLEARN_MCP_URL.trim()) ||
      DEFAULT_RENDER_MCP_URL;

  if (!rawToken) {
    console.error(
      '[CoLearn MCP Stdio] Missing MCP token. Pass --token=<token> (generated in Admin Panel -> MCP Crosscheck) or set COLEARN_MCP_TOKEN.'
    );
    process.exit(1);
  }

  // Mode 1: Remote Streamable HTTP bridge via local Stdio (defaults to Render backend)
  if (remoteUrl) {
    const parsedUrl = new URL(remoteUrl);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      console.error('[CoLearn MCP Stdio] Invalid MCP URL protocol. Expected http or https.');
      process.exit(1);
    }

    const stdio = new StdioServerTransport();
    const remote = new StreamableHTTPClientTransport(parsedUrl, {
      requestInit: {
        headers: {
          Authorization: `Bearer ${rawToken}`,
        },
      },
    });

    remote.onmessage = (message) => {
      stdio.send(message).catch((err) => {
        console.error('[CoLearn MCP Bridge] Failed forwarding remote -> stdio:', err);
      });
    };
    remote.onerror = (err) => {
      console.error('[CoLearn MCP Bridge] Remote transport error:', err?.message || err);
    };
    remote.onclose = () => {
      console.error('[CoLearn MCP Bridge] Remote session closed.');
      process.exit(0);
    };

    stdio.onmessage = (message) => {
      remote.send(message).catch((err) => {
        console.error('[CoLearn MCP Bridge] Failed forwarding stdio -> remote:', err);
      });
    };
    stdio.onerror = (err) => {
      console.error('[CoLearn MCP Bridge] Stdio transport error:', err?.message || err);
    };
    stdio.onclose = () => {
      remote.close().catch(() => {});
      process.exit(0);
    };

    await remote.start();
    await stdio.start();
    console.error(`[CoLearn MCP Stdio] Connected via remote bridge to ${parsedUrl.toString()}`);
    return;
  }

  // Mode 2: Direct local Stdio against Firestore
  const ctx = await authenticateMcpBearerToken(rawToken);
  const mcpServer = createCoLearnMcpServer(ctx, mcpStore);
  const stdio = new StdioServerTransport();
  await mcpServer.connect(stdio);
  console.error(
    `[CoLearn MCP Stdio] Running direct stdio for ${ctx.adminUsername} (Level ${ctx.adminLevel}, Campus: ${ctx.isOverseer ? 'ALL' : ctx.scopedCampus.toUpperCase()})`
  );
}

main().catch((err) => {
  console.error('[CoLearn MCP Stdio] Fatal error:', err?.message || err);
  process.exit(1);
});
