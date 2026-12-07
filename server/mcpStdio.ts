import dotenv from 'dotenv';

// CRITICAL: MCP Stdio reserves stdout exclusively for JSON-RPC frames.
// Redirect console.log to stderr and pass quiet:true so dotenv v17 never prints banners to stdout.
console.log = (...args: unknown[]) => {
  console.error(...args);
};
dotenv.config({ quiet: true });

function parseCliArg(flag: string): string | undefined {
  const prefix = `${flag}=`;
  const match = process.argv.find((a) => a.startsWith(prefix));
  if (match) return match.slice(prefix.length).trim();
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1].trim();
  return undefined;
}

const DEFAULT_RENDER_MCP_URL = 'https://colearn-backend-tzo9.onrender.com/mcp';

function isTransientTransportError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  const code = Number((err as any)?.code);
  if ([502, 503, 504, 429, 408].includes(code)) return true;
  return (
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('bad gateway') ||
    msg.includes('service unavailable')
  );
}

async function sendWithRetry(
  remote: { send: (msg: any) => Promise<void> },
  message: any,
  maxAttempts = 3
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await remote.send(message);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && isTransientTransportError(err)) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function main() {
  const [
    { StdioServerTransport },
    { StreamableHTTPClientTransport },
    { authenticateMcpBearerToken, mcpStore },
    { createCoLearnMcpServer },
  ] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    import('./mcpStore.js'),
    import('./mcpServer.js'),
  ]);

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
      console.error('[CoLearn MCP Bridge] Remote transport warning:', err?.message || err);
    };
    remote.onclose = () => {
      console.error('[CoLearn MCP Bridge] Remote transport closed.');
    };

    stdio.onmessage = (message) => {
      sendWithRetry(remote, message).catch((err: any) => {
        const errMsg = err?.message || String(err || 'Remote MCP request failed');
        console.error('[CoLearn MCP Bridge] Failed forwarding stdio -> remote:', errMsg);
        if (message && typeof message === 'object' && 'id' in message && message.id !== undefined) {
          stdio
            .send({
              jsonrpc: '2.0',
              id: message.id,
              error: {
                code: -32000,
                message: errMsg,
              },
            })
            .catch(() => {});
        }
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
