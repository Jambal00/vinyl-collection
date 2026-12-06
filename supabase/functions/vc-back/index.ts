// vc-back: finds the back cover of one of the owner's records and saves it on the record.
// 1. Cover Art Archive images marked "Back" for the MusicBrainz release.
// 2. Otherwise Discogs photos of the pressing (owner's token from vc_settings). Discogs doesn't label
//    which photo is the back, and many extra photos are just more shots of the front, so each photo is
//    compared with the front (perceptual hash of a small thumbnail) and look-alikes are skipped.
// Body: {id} → finds and saves; {id, candidates:true} → also lists the Discogs photos for "Pick another".
import { createClient } from "npm:@supabase/supabase-js@2";
import { decode } from "https://deno.land/x/imagescript@1.3.0/mod.ts";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const UA = { "User-Agent": "PetesVinylCollection/1.0 +https://jambal00.github.io/vinyl-collection/" };
const https = (u: string) => String(u || "").replace(/^http:/, "https:");

// 64-bit difference hash: 9x8 grayscale, compare neighbours.
async function dhash(url: string): Promise<bigint | null> {
  try {
    const r = await fetch(url, { headers: UA });
    if (!r.ok) return null;
    const img: any = await decode(new Uint8Array(await r.arrayBuffer()));
    if (!img || !img.resize) return null;
    img.resize(9, 8);
    let h = 0n;
    for (let y = 1; y <= 8; y++) for (let x = 1; x <= 8; x++) {
      const a = img.getRGBAAt(x, y), b = img.getRGBAAt(x + 1 > 9 ? 9 : x + 1, y);
      const g = (c: any) => c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114;
      h = (h << 1n) | (g(a) > g(b) ? 1n : 0n);
    }
    return h;
  } catch { return null; }
}
const dist = (a: bigint, b: bigint) => { let x = a ^ b, n = 0; while (x) { n += Number(x & 1n); x >>= 1n; } return n; };
const SAME = 20; // out of 64: at or below this, it's another photo of the front

async function findBack(r: any, owner: string, wantCandidates: boolean, tokCache: Map<string, string>) {
  let out = { url: "", full: "", src: "" };
  const candidates: { thumb: string; url: string; front: boolean }[] = [];
  // 1. Cover Art Archive
  const mb = (String(r.cover_url || "").match(/coverartarchive\.org\/release\/([0-9a-f-]{36})/) || [])[1] || (r.source === "mb" && /^[0-9a-f-]{36}$/.test(r.source_id || "") ? r.source_id : null);
  if (mb) {
    try {
      const res = await fetch("https://coverartarchive.org/release/" + mb + "/", { headers: UA });
      if (res.ok) {
        const j = await res.json();
        const im = (j.images || []).find((i: any) => i.back || (i.types || []).includes("Back"));
        if (im) out = { url: https(im.thumbnails?.["500"] || im.thumbnails?.large || im.image), full: https(im.image), src: "Cover Art Archive" };
      }
    } catch { /* fall through to Discogs */ }
  }
  // 2. Discogs, skipping photos that look like the front
  const dgid = r.discogs_release_id || (r.source === "discogs" ? r.source_id : null);
  if ((!out.url || wantCandidates) && dgid) {
    if (!tokCache.has(owner)) { const { data: st } = await db.from("vc_settings").select("discogs_token").eq("owner", owner).maybeSingle(); tokCache.set(owner, st?.discogs_token || ""); }
    const tok = tokCache.get(owner);
    if (tok) {
      try {
        const res = await fetch("https://api.discogs.com/releases/" + dgid + "?token=" + encodeURIComponent(tok), { headers: UA });
        if (res.ok) {
          const j = await res.json();
          const imgs: any[] = j.images || [];
          const fronts: bigint[] = [];
          for (const im of imgs.filter((i) => i.type === "primary")) { const h = await dhash(im.uri150 || im.uri); if (h !== null) fronts.push(h); }
          if (r.cover_url) { const h = await dhash(String(r.cover_url).replace(/front-500$/, "front-250")); if (h !== null) fronts.push(h); }
          for (const im of imgs.filter((i) => i.type === "secondary").slice(0, 12)) {
            const h = await dhash(im.uri150 || im.uri);
            const d = h === null ? 99 : Math.min(99, ...fronts.map((f) => dist(f, h)));
            candidates.push({ thumb: im.uri150 || im.uri, url: im.uri || im.resource_url, front: d <= SAME, d } as any);
          }
          if (!out.url) { const pick = candidates.find((c: any) => !c.front && c.d < 99); if (pick) out = { url: pick.url, full: pick.url, src: "Discogs" }; }
        }
      } catch { /* leave as none */ }
    }
  }
  return { out, candidates };
}
const save = (r: any, owner: string, out: any) => db.from("vc_records").update({ back_url: out.url, back_full: out.full, back_src: out.src, back_checked_at: new Date().toISOString() }).eq("id", r.id).eq("owner", owner);
const COLS = "id,owner,title,cover_url,source,source_id,discogs_release_id";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const body = await req.json().catch(() => ({}));
  const tokCache = new Map<string, string>();
  const cron = req.headers.get("x-cron-secret");
  if (cron) { // batch: records never checked (or all with redo:true), oldest first, ~50s budget
    const { data } = await db.from("vc_internal").select("v").eq("k", "cron_secret").maybeSingle();
    if (!data || data.v !== cron) return json({ ok: false }, 401);
    let q = db.from("vc_records").select(COLS).eq("status", "owned").order("created_at").limit(60);
    if (!body.redo) q = q.is("back_checked_at", null); else q = q.or("back_src.is.null,back_src.neq.picked");
    const { data: list } = await q;
    const done: any[] = []; const end = Date.now() + 50000;
    for (const r of list || []) { if (Date.now() > end) break; const { out, candidates } = await findBack(r, r.owner, false, tokCache); await save(r, r.owner, out); done.push({ t: r.title, src: out.src, n: candidates.length, d: candidates.map((c: any) => c.d) }); }
    return json({ ok: true, done });
  }
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await db.auth.getUser(jwt);
  if (!u?.user) return json({ ok: false, reason: "auth" }, 401);
  const { data: r } = await db.from("vc_records").select(COLS).eq("id", String(body.id || "")).eq("owner", u.user.id).maybeSingle();
  if (!r) return json({ ok: false, reason: "missing" }, 404);
  const { out, candidates } = await findBack(r, u.user.id, !!body.candidates, tokCache);
  if (!body.candidates) await save(r, u.user.id, out);
  return json({ ok: true, ...out, candidates: body.candidates ? candidates : undefined });
});
