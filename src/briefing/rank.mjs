// What the briefer should see first. Retrieval (keyword scan or qmd) scores text; it does not know that a current FACT beats the source
// paragraph it came from, that an entity page is a hub, or that a review question is not knowledge. This re-ranks any retriever's results by kind:
//   0 current fact   1 entity/topic/project page   2 other notes   3 superseded or invalidated fact   4 evidence (originals, transcripts, digests)
// Registry (questions, resolutions) and the Inbox are dropped. Within a class the retriever's own order is kept. On a vault with no facts
// (the legacy layout) every note is class 2 and nothing changes.
import { currentMap, inRole, isEvidencePath } from "../vault-map.mjs";

export function classOf(r, map) {
  const p = r.path;
  if (p.startsWith(`${map.knowledge}/Facts/`)) return !r.status || r.status === "active" ? 0 : 3;
  if (p.startsWith(`${map.entities}/`) || p.startsWith(`${map.knowledge}/Topics/`) || p.startsWith(`${map.knowledge}/Projects/`)) return 1;
  if (isEvidencePath(map, p)) return 4;
  return 2;
}

export function kindLabel(c) { return ["fact", "page", "note", "past fact", "source"][c]; }

export function rerank(results, { map = currentMap() } = {}) {
  return results
    .filter((r) => !inRole(map, "registry", r.path) && !inRole(map, "inbox", r.path))
    .map((r, i) => ({ r, i, c: classOf(r, map) }))
    .sort((a, b) => a.c - b.c || a.i - b.i)
    .map(({ r, c }) => ({ ...r, kind: kindLabel(c) }));
}
