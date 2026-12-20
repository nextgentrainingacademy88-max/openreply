// One-time: register OpenReply with TikTok's Social MCP server through Dynamic
// Client Registration and print the client_id (docs/social-replies.md).
// The client is public (PKCE, no secret), so the client_id is not a secret.
// Save it as TIKTOK_MCP_CLIENT_ID on Vercel and on the worker.
//
//   node scripts/register-tiktok-mcp-client.mjs https://openreply-seven-delta.vercel.app
//
// Re-run only if the app's base URL changes (the redirect URI is part of the
// registration).

const base = (process.argv[2] ?? process.env.NEXTAUTH_URL ?? "").replace(/\/$/, "");
if (!base.startsWith("https://")) {
  console.error("Pass the OpenReply base URL, e.g. https://openreply-seven-delta.vercel.app");
  process.exit(2);
}

const server =
  process.env.TIKTOK_MCP_SERVER_URL ??
  "https://business-api.tiktok.com/open_mcp/tt-ads-mcp-organic-social";
const redirectUri = `${base}/api/social/tiktok/callback`;

const response = await fetch(`${server}/oauth/tiktok/register`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    client_name: "OpenReply comment replies",
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  }),
});
const body = await response.json().catch(() => null);
if (!response.ok || !body?.client_id) {
  console.error(`Registration failed (${response.status}):`, JSON.stringify(body));
  process.exit(1);
}
console.log(`redirect_uri: ${redirectUri}`);
console.log(`TIKTOK_MCP_CLIENT_ID=${body.client_id}`);
