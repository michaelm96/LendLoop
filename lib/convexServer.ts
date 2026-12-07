// Where the server reaches Convex (C7b, ASVS 13.4.1). The browser uses NEXT_PUBLIC_CONVEX_URL, which next build inlines;
// inside the app image that address (127.0.0.1) is the container itself, so compose sets CONVEX_SERVER_URL to the Convex
// service, read at request time. npm run start sets none and uses the public URL. Every convex/nextjs call takes this as
// its options (tests/unit/convex-server.test.ts).
export function convexServerOptions(token?: string): { url: string; token?: string } {
  const url = process.env.CONVEX_SERVER_URL ?? process.env.NEXT_PUBLIC_CONVEX_URL;
  if (!url) throw new Error("CONVEX_SERVER_URL or NEXT_PUBLIC_CONVEX_URL is not set"); // names the variables, never a value
  return token === undefined ? { url } : { url, token };
}
