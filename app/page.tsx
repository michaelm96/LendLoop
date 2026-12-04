import { SignInButton } from "@clerk/nextjs";
import { fetchQuery } from "convex/nextjs";
import TopBar from "../components/TopBar";
import { api } from "../convex/_generated/api";
import { CATEGORY_LABEL } from "../lib/labels";
import { btn, btnPrimary, card, emptyState, link, muted, pageWidth, sectionTitle } from "../lib/ui";

const SHOWN = 12;

// Rendered per request, because the CSP nonce is per response (ASVS 3.4.3).
export default async function Home() {
  // listPublic is a publicQuery returning { name, category } only: no owner details (spec §4).
  const tools = await fetchQuery(api.tools.listPublic);
  return (
    <>
      <TopBar
        account={
          <SignInButton forceRedirectUrl="/tools">
            <button type="button" className={btn}>
              Sign in
            </button>
          </SignInButton>
        }
      />
      <main className={`${pageWidth} space-y-12 py-12 sm:py-16`}>
        <header className="max-w-2xl space-y-6">
          <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
            Borrow what you need. Lend what you don&apos;t.
          </h1>
          <SignInButton forceRedirectUrl="/tools">
            <button type="button" className={btnPrimary}>
              Sign in to lend or borrow
            </button>
          </SignInButton>
        </header>
        <section aria-labelledby="available" className="space-y-4">
          <h2 id="available" className={sectionTitle}>
            Available tools
          </h2>
          {tools.length === 0 ? (
            <p className={emptyState}>No tools available right now.</p>
          ) : (
            <>
              <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {tools.slice(0, SHOWN).map((t, i) => (
                  <li key={i} className={`${card} min-w-0 space-y-1`}>
                    <h3 className="font-medium wrap-anywhere">{t.name}</h3>
                    <p className={muted}>{CATEGORY_LABEL[t.category]}</p>
                  </li>
                ))}
              </ul>
              {/* A plain link, so a full page load: Link would prefetch and fetch /tools, and a signed-out fetch follows
                  the sign-in redirect to Clerk, which the CSP's connect-src refuses. */}
              {tools.length > SHOWN && (
                <a href="/tools" className={`${link} inline-block text-sm`}>
                  Sign in to see all tools
                </a>
              )}
            </>
          )}
        </section>
      </main>
    </>
  );
}
