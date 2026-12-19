import Link from "next/link";
import { reportPageSize } from "@/server/admin-reports";

export type Search = Record<string, string | string[] | undefined>;
type Filter = { q: string; sort: string; page: number };

export function readSearch(search: Search) {
  return Object.fromEntries(["q", "sort", "page"].map((key) => {
    const value = search[key];
    return [key, Array.isArray(value) ? value[0] : value];
  }));
}

export function ReportControls({ path, filter, options }: {
  path: string; filter: Filter; options: [string, string][];
}) {
  return <form key={`${path}\0${filter.q}\0${filter.sort}`} method="get" action={path} className="report-search panel" aria-label="Filter report">
    <label>Serial or buyer<input type="search" name="q" placeholder="e.g. A-0001 or buyer name" defaultValue={filter.q} maxLength={160} /></label>
    <label>Sort by<select name="sort" defaultValue={filter.sort}>
      {options.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
    </select></label>
    <button type="submit">Search</button>
    {filter.q && <Link className="quiet" href={`${path}?${new URLSearchParams({ sort: filter.sort })}`}>Clear search</Link>}
  </form>;
}

export function Pagination({ path, filter, totalRows }: { path: string; filter: Filter; totalRows: string }) {
  const last = Math.max(1, Math.ceil(Number(totalRows) / reportPageSize));
  const pageHref = (page: number) => `${path}?${new URLSearchParams({ q: filter.q, sort: filter.sort, page: String(page) })}`;
  if (last < 2 && filter.page === 1) return null;
  return <nav className="pagination" aria-label="Report pages">
    {filter.page > 1 && <Link className="quiet" href={pageHref(Math.min(last, filter.page - 1))}>Previous page</Link>}
    <span>Page {filter.page} of {last}</span>
    {filter.page < last && <Link className="quiet" href={pageHref(filter.page + 1)}>Next page</Link>}
  </nav>;
}

export function utcDate(value: string | null) {
  return value ? new Date(value).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC") : "—";
}
