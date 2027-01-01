// Object detection for dropped images, by the detector service (POST /detect with the image bytes). Several addresses may be given, best first.
// The service saves every picture sent to /detect, and matches faces, unless asked not to (keep=0): the default here, as the vault already has the original.
// What it returns is untrusted: labels are cleaned, numbers checked. A label may be the name of a person the service recognised by face.
export async function detectObjects(urls, bytes, mimeType, { fetchImpl = fetch, timeoutMs = 5 * 60e3, keep = false } = {}) {
  for (const url of String(urls ?? "").split(/[\s,]+/).filter(Boolean)) {
    try {
      const res = await fetchImpl(`${url.replace(/\/+$/, "")}/detect${keep ? "" : "?keep=0"}`, { method: "POST", headers: { "content-type": mimeType }, body: bytes, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) continue;
      const text = await res.text();
      if (text.length > 256 * 1024) continue;
      const list = JSON.parse(text)?.detections;
      if (!Array.isArray(list)) continue;
      return list.flatMap((d) => {
        const label = String(d?.label ?? "").replace(/[^\p{L}\p{N} _'-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40);
        if (!label || !Number.isFinite(d.conf) || d.conf < 0.2 || d.conf > 1 || !Array.isArray(d.box) || d.box.length !== 4 || !d.box.every(Number.isFinite)) return [];
        return [{ label, conf: Math.round(d.conf * 100) / 100, box: d.box.map(Math.round) }];
      }).sort((a, b) => b.conf - a.conf).slice(0, 60);
    } catch { /* the next one */ }
  }
  return null;
}

/** "dog, person x2" */
export function summary(found) {
  const n = new Map();
  for (const d of found) n.set(d.label, (n.get(d.label) ?? 0) + 1);
  return [...n].sort(([a], [b]) => (a < b ? -1 : 1)).map(([l, c]) => (c > 1 ? `${l} x${c}` : l)).join(", ");
}
