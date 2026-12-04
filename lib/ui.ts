// Shared Tailwind class strings, so every control looks and behaves the same. Neutral greys plus one accent colour
// (`accent-*`, defined in app/globals.css). Focus rings come from the global :focus-visible rule there.
const control =
  "inline-flex items-center justify-center gap-2 rounded-md px-3.5 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50";
export const btn = `${control} border border-neutral-300 bg-white text-neutral-900 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800`;
export const btnPrimary = `${control} bg-accent-600 text-white hover:bg-accent-700`;
// neutral-500 borders: an input's outline is what identifies it, so it needs 3:1 against the page (WCAG 1.4.11).
export const field =
  "block w-full min-w-0 rounded-md border border-neutral-500 bg-white px-3 py-2 text-sm text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100 aria-invalid:border-2 aria-invalid:border-red-600 dark:aria-invalid:border-red-400";
export const badge = "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium";
export const card = "rounded-lg border border-neutral-200 bg-white p-5 shadow-xs dark:border-neutral-800 dark:bg-neutral-900";
export const pageTitle = "text-2xl font-semibold tracking-tight";
export const sectionTitle = "text-lg font-semibold";
export const muted = "text-sm text-neutral-600 dark:text-neutral-400";
export const link = "font-medium text-accent-600 underline-offset-4 hover:underline dark:text-accent-400";
export const emptyState =
  "rounded-lg border border-dashed border-neutral-300 px-6 py-12 text-center text-sm text-neutral-600 dark:border-neutral-700 dark:text-neutral-400";
// The page column: the top bar and every page share it, so their edges line up.
export const pageWidth = "mx-auto w-full max-w-6xl px-4 sm:px-6";
