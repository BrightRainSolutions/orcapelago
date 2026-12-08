-- 009: sighting sequences, count ranges, location-less reports.
--
-- A sequence is one date/location header of a newsletter ("Sat, Nov 28 -
-- Puget Sound (J Pod)") and every report beneath it. The newsletter's editors
-- already grouped those reports as one encounter; this keeps that grouping
-- instead of discarding it at extraction. Identity is the header's position
-- in its newsletter (ordinal), not its text: two headers can read the same.
--
-- Count was a single integer holding the LOW end of whatever the report said,
-- so "5 to 7", "at least 10" and "12 or more?" all lost their meaning.
--   count       low end (unchanged, so existing readers keep working)
--   count_max   high end; equal to count when exact; null when open-ended
--   count_text  the report's own words for the number, verbatim
-- Rows from before this migration have count_text null and are shown as a
-- plain number.
--
-- location_raw becomes nullable: a timestamped update with no location of its
-- own ("Still going nowhere in a hurry") is a real report in a sequence, and
-- its position comes from its neighbours. Those rows are unresolved and never
-- reach the public map until placed.
--
-- NB: no semicolons inside string literals in this file. The apply-NNN runners
-- split statements on ';', so one inside a quoted string truncates it.

create table if not exists sequences (
  id            uuid primary key default gen_random_uuid(),
  newsletter_id uuid not null references newsletters(id) on delete cascade,
  ordinal       int not null,          -- header position within the newsletter
  species       text not null,         -- the species section it sits in
  header_raw    text not null,         -- "Sat, Nov 28 - Puget Sound (J Pod)"
  sighting_date date,
  water_body    text,                  -- "Puget Sound"
  pod_or_group  text,                  -- "J Pod", from the parentheses
  intro         text,                  -- prose under the header before the first report. Admin-only: carries photo credits
  unique (newsletter_id, ordinal)
);

alter table sightings add column if not exists sequence_id uuid references sequences(id) on delete set null;
alter table sightings add column if not exists count_max int;
alter table sightings add column if not exists count_text text;
alter table sightings alter column location_raw drop not null;

create index if not exists idx_sightings_sequence on sightings (sequence_id);

comment on column sightings.geo_method is
  'How this position was determined: gps | gazetteer | landmark | ai | sequence | manual | unresolved';
