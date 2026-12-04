// Ticket refs: the "why" pointers a project's own docblocks already carry
// ("Around-plugin on toHtml() (GH #465 task 005)", "#490: retained, by the
// owner's explicit decision"). Parsed at query time from the docstring
// column codegraph already stores, so no reindex and no schema change.
//
// Surfaced as `ticket_refs` on nodes in find_symbol / context / impact /
// query results, so an impact blast radius shows which ticket each affected
// plugin or observer exists for without opening the files. The tickets
// themselves (and the decisions in them) live in pb-graphiti, which ingests
// the project's GitHub issues: pb-codegraph owns structure, pb-graphiti owns
// the why. The `symbols_for_ticket` query template is the reverse lookup.
//
// Idea credit: Graphify (Graphify-Labs/graphify, Apache-2.0) turns
// rationale comments into graph nodes. This is our own, smaller take: refs
// as a node attribute, no new nodes or edges.
import type Database from 'better-sqlite3';

// `#465`, `GH #465`, `GH#465`, `GITHUB_452`. 2-5 digits. Not when the `#`
// follows a word char, `&`, `#` or `.` (URL fragments like `parse-url.php#114817`,
// HTML entities like `&#039;`), a `: ` (CSS colours like `color: #000`) or
// "order " (`Order #1234` in sample text).
const TICKET_REF = /(?<![\w&#.])(?<!:\s?)(?<!order\s)(?:GH\s?#|GITHUB_|#)(\d{2,5})(?!\d)/gi;

// Third-party code: a `#123` there is an upstream issue, not this project's
// ticket. Core indexes (mageos/hyva/deps) store vendor/... paths too.
const THIRD_PARTY_PATH = /(^|\/)vendor\//;

// SQLite bound-parameter ceiling is 32766 on current builds; stay far below.
const ID_CHUNK = 500;

export function parseTicketRefs(docstring: string | null | undefined): string[] {
  if (!docstring) return [];
  const seen = new Set<string>();
  for (const m of docstring.matchAll(TICKET_REF)) seen.add(`#${Number(m[1])}`);
  return [...seen];
}

export function isThirdPartyPath(filePath: string): boolean {
  return THIRD_PARTY_PATH.test(filePath);
}

/** id -> ticket refs, for the given node ids that have any (project code only). */
export function fetchTicketRefs(db: Database.Database, ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += ID_CHUNK) {
    const chunk = unique.slice(i, i + ID_CHUNK);
    const rows = db
      .prepare(
        `SELECT id, file_path, docstring FROM nodes
         WHERE id IN (${chunk.map(() => '?').join(', ')}) AND docstring IS NOT NULL AND docstring != ''`,
      )
      .all(...chunk) as { id: string; file_path: string; docstring: string }[];
    for (const row of rows) {
      if (isThirdPartyPath(row.file_path)) continue;
      const refs = parseTicketRefs(row.docstring);
      if (refs.length > 0) out.set(row.id, refs);
    }
  }
  return out;
}

/** Sets `ticket_refs` on each node that has any; nodes without refs are left untouched. */
export function attachTicketRefs<T extends { id: string; ticket_refs?: string[] }>(
  db: Database.Database,
  nodes: T[],
): void {
  if (nodes.length === 0) return;
  const refs = fetchTicketRefs(
    db,
    nodes.map((n) => n.id),
  );
  for (const node of nodes) {
    const r = refs.get(node.id);
    if (r) node.ticket_refs = r;
  }
}
