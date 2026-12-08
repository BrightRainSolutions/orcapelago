// GET /api/sequences/:id — admin. One newsletter header and every sighting
// filed under it, in time order (migration 009).
//
// Admin-only because it is review apparatus: it returns reporter, raw_excerpt
// and the header's intro, which carries photo credits.
import { getSql } from '../../lib/db.js';
import { isAdmin, unauthorized } from '../../lib/auth.js';

export default async (req) => {
  if (!isAdmin(req)) return unauthorized();
  if (req.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405 });
  const id = new URL(req.url).pathname.split('/').filter(Boolean).pop();
  if (!/^[0-9a-f-]{36}$/i.test(id ?? '')) return Response.json({ error: 'Bad id' }, { status: 400 });

  try {
    const sql = getSql();
    const [sequence] = await sql`
      select q.id, q.newsletter_id, q.ordinal, q.species, q.header_raw, q.sighting_date::text,
             q.water_body, q.pod_or_group, q.intro, n.title as newsletter_title
      from sequences q join newsletters n on n.id = q.newsletter_id
      where q.id = ${id}`;
    if (!sequence) return Response.json({ error: 'Not found' }, { status: 404 });

    // Newsletters list a sequence newest-first; time order is the one a track
    // is read in. Untimed rows (usually the header's own caption) go first.
    const sightings = await sql`
      select id, newsletter_id, sighting_date::text, sighting_time::text, species,
             species_raw, pod_or_group, individual_ids, count, count_max, count_text,
             direction, behaviors, detection_methods, location_raw, gazetteer_id,
             landmark_id, lat, lng, geo_method, needs_review, summary, raw_excerpt,
             reporter, report_kind, ai_reasoning, ai_confidence, sequence_id
      from sightings where sequence_id = ${id}
      order by sighting_time asc nulls first, id`;
    return Response.json({ sequence, sightings }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('sequences:', err);
    return Response.json({ error: 'Query failed' }, { status: 500 });
  }
};
