/** The order Leads opens in when the link or list doesn't name one. Leaf module: read by the server page
 *  and by the client Explorer.
 *
 *  Best first. It was newest first, and the newest stores are the emptiest (15% of a month's new ZA/KE/NG
 *  Shopify stores had an email, 2026-12-23), so the first screen was the least useful one we have. Two
 *  exceptions stay newest first: views that are about recent change, and saved lists with no stored order,
 *  which were saved when newest-first was the default and left out of the list for that reason. */
type View = { sort?: string; recency?: string; launched?: string; status?: string; checkedDays?: number; migratedDays?: number };

export function openingSort(v: View | null | undefined, savedList = false): string {
  if (v?.sort) return v.sort;
  return savedList || v?.recency || v?.launched || v?.status || v?.checkedDays || v?.migratedDays ? "new" : "score";
}
