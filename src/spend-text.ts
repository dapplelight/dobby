/** What was spent, written one way on the Spend page and the ticket page: "{n}% of week" on a plan, "${x}" on an API key, "${x} at API rates" when a plan has no percent to show. */
export const spendText = (mode: "plan" | "apiKey" | undefined, usd: number, pct?: number | null): string =>
  mode === "apiKey" ? `$${usd.toFixed(2)}` : pct == null || !Number.isFinite(pct) ? `$${usd.toFixed(2)} at API rates` : `${+pct.toFixed(2)}% of week`
