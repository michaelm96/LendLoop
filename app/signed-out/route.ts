// Sign-outs land here (leaveSession in components/SessionEndWatcher.tsx; Clerk's afterSignOutUrl in app/layout.tsx), to
// clear what the signed-in pages left in this browser (ASVS 14.3.1). A 200 HTML page, not a redirect: Next's client router
// can't render a non-RSC response, so it falls back to a full page load, which drops the JS heap and with it the Convex
// client's cached query results. It would follow a 303 to / as a soft navigation and keep them. No script, so the
// proxy's nonce CSP has nothing to allow.
const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Signed out · LendLoop</title>
<meta http-equiv="refresh" content="0;url=/">
</head>
<body>
<main><h1>You're signed out</h1><p><a href="/">Back to LendLoop</a></p></main>
</body>
</html>
`;

export function GET(): Response {
  return new Response(HTML, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // Not "cookies": cookies aren't port-scoped, so on localhost it would also sign the reviewer out of n8n and the
      // Convex dashboard (D5).
      "Clear-Site-Data": '"cache", "storage"',
    },
  });
}
