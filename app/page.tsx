import { SignInButton } from "@clerk/nextjs";
import { fetchQuery } from "convex/nextjs";
import { api } from "../convex/_generated/api";
import { CATEGORY_LABEL } from "../lib/labels";
import { btnPrimary } from "../lib/ui";

// Public and identical for everyone, so it is regenerated at most once a minute rather than per request.
export const revalidate = 60;
// fetchQuery always fetches with cache "no-store", which makes Next render the route per request and ignore
// revalidate (fetchCache can't override it). force-static keeps the 60 s regeneration; nothing here reads cookies.
export const dynamic = "force-static";

export default async function Home() {
  // listPublic is a publicQuery returning { name, category } only: no owner details (spec §4).
  const tools = await fetchQuery(api.tools.listPublic);
  return (
    <main className="mx-auto max-w-3xl space-y-6 p-4">
      <header className="space-y-3">
        <h1 className="text-3xl font-bold">LendLoop</h1>
        <p className="text-lg">Borrow what you need. Lend what you don&apos;t.</p>
        <SignInButton forceRedirectUrl="/tools">
          <button type="button" className={btnPrimary}>
            Sign in to lend or borrow
          </button>
        </SignInButton>
      </header>
      <section aria-labelledby="available" className="space-y-2">
        <h2 id="available" className="text-xl font-semibold">
          Available tools
        </h2>
        {tools.length === 0 ? (
          <p>No tools available right now.</p>
        ) : (
          <ul className="list-disc space-y-1 pl-6">
            {tools.map((t, i) => (
              <li key={i}>
                {t.name} <span className="text-sm">({CATEGORY_LABEL[t.category]})</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
