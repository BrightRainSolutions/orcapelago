<template>
  <!--
    Full-bleed picker. The map is the surface and the panels float over it, the
    same arrangement as the public map. The previous 704px pane meant panning
    the map to reach a pin that was already on screen.

    MiniMap sits outside the v-if so it mounts once and survives every
    selection — re-centering is a watch on lat/lng, not a remount.
  -->
  <section class="review">
    <MiniMap class="review-map" :lat="form.lat" :lng="form.lng" :focus-key="selected?.id ?? null" :track="track" :fit-padding="fitPadding" @place="onPlace" />

    <aside class="review-queue">
      <div class="rq-head">
        <strong>Needs review</strong>
        <!-- Flagged rows only. A sighting opened by id may already be
             reviewed, so counting it here would misstate the backlog. -->
        <span class="rq-count">{{ flaggedCount }}</span>
      </div>
      <!--
        Two orderings, because they catch different mistakes. Distance is the
        mask's opinion and is blind to a pin sitting comfortably in the WRONG
        water; confidence is the model's own, and on the Sept 22 issue it ran
        65% in water for 'low' against 92% for 'high'. Distance stays the
        tiebreaker either way.
      -->
      <div class="rq-sort">
        <span>Sort</span>
        <button :class="{ active: sort === 'distance' }" @click="setSort('distance')">furthest inland</button>
        <button :class="{ active: sort === 'confidence' }" @click="setSort('confidence')">least confident</button>
      </div>
      <p v-if="sort === 'distance' && outOfWater" class="admin-hint">
        Furthest-inland first — {{ outOfWater }} of these sit 100&nbsp;m to
        5&nbsp;km from marine water. Freshwater and anything beyond the
        Washington coverage area are excluded, so this is an ordering, not a
        verdict.
      </p>
      <p v-if="sort === 'confidence'" class="admin-hint">
        Least-confident first, by the model's own rating, then furthest inland
        within each band. Catches pins that are in water but the wrong water.
      </p>
      <p v-if="truncated" class="admin-hint">
        Showing the first {{ rows.length }}; more remain.
      </p>
      <div class="review-list">
        <button
          v-for="s in rows"
          :key="s.id"
          :class="['review-item', { active: selected?.id === s.id }]"
          :aria-current="selected?.id === s.id ? 'true' : undefined"
          @click="select(s)"
        >
          <span class="ri-loc">
            {{ s.location_raw ?? '(no location given)' }}
            <!-- Opened by id from the map or Candidates; it may already be
                 reviewed, so say so rather than let it pass as a queue item. -->
            <em v-if="s.opened_by_id" class="ri-tag">opened</em>
          </span>
          <span class="ri-meta">
            {{ s.sighting_date }} · {{ s.species }} · {{ s.geo_method }}
            <!-- Distance inland, when the position is outside marine water.
                 Not a verdict — Canadian water and the Ballard ship canal are
                 outside the mask and perfectly correct. -->
            <em v-if="inland(s)" class="ri-inland">{{ inland(s) }} inland</em>
          </span>
        </button>
        <p v-if="!rows.length" class="admin-hint">Queue is clear.</p>
      </div>
    </aside>

    <aside v-if="selected" class="review-editor">
      <button type="button" class="sp-close" aria-label="Close" @click="selected = null">×</button>
      <div class="rq-head"><strong>Edit sighting</strong></div>

      <!-- The reporter's own words for the place. Read-only: it is the key the
           gazetteer is matched on, so editing it here would silently detach
           the row from it. -->
      <p class="review-raw">{{ selected.location_raw ?? '(no location given — see the sequence below)' }}</p>

      <!--
        The excerpt, not the summary.

        `summary` is the model's one-sentence paraphrase of `raw_excerpt`, so
        rendering both put the same sentence on screen twice — three times
        counting the location heading above — and pushed the reasoning and the
        buttons below the fold. In review the reporter's own words are the
        thing being judged; a paraphrase of them is noise. The summary is still
        stored and still shown on the public map.
      -->
      <blockquote v-if="selected.raw_excerpt" class="review-excerpt">{{ selected.raw_excerpt }}</blockquote>

      <!-- Why the model put the pin here. This is the fastest way to tell a
           misread of the text ("thought Langley was on the mainland") from a
           bad offset ("knew the vantage point, went the wrong way"), which is
           the difference between fixing the prompt and fixing the pin.
           Open by default: it is the first thing worth reading on a flagged
           row, and on a low-confidence one it usually says outright what is
           wrong ("No anchor provided"). -->
      <details v-if="selected.ai_reasoning" class="review-why" open>
        <summary>
          Why here?
          <span v-if="selected.ai_confidence" class="review-conf">{{ selected.ai_confidence }} confidence</span>
        </summary>
        <p>{{ selected.ai_reasoning }}</p>
      </details>

      <!--
        The newsletter header this report sat under, and every report filed
        with it (migration 009). Most "where is this?" questions are answered
        by the report before it: "now more mid channel in front of the
        lighthouse" means Admiralty Head when 15:56 said "well past Casey
        lighthouse".

        Only the few reports either side are shown by default, here and on
        the map. The whole day was tried first, joined by a line, and it was
        unreadable: a dozen observers reporting at once from different shores
        made the line zigzag across miles of water. The question a reviewer
        is answering is "does this pin belong between 12:10 and 12:17?", and
        only those neighbours answer it.
      -->
      <section v-if="sequence" class="review-seq">
        <div class="rs-head">
          <strong>{{ sequence.header_raw }}</strong>
          <span class="rs-meta">
            {{ seqRows.length }} reports<template v-if="seqSpan"> · {{ seqSpan }}</template><template v-if="seqCount"> · at least {{ seqCount }} seen</template>
          </span>
        </div>
        <p v-if="sequence.intro" class="rs-intro">{{ sequence.intro }}</p>
        <ol class="rs-list">
          <li v-for="m in listedRows" :key="m.id">
            <button
              type="button"
              :class="['rs-item', { active: m.id === selected.id, unplaced: m.lat == null }]"
              @click="selectFromSequence(m)"
            >
              <span class="rs-time">{{ m.sighting_time?.slice(0, 5) ?? '—' }}</span>
              <span class="rs-loc">{{ m.location_raw ?? '(no location)' }}</span>
              <span class="rs-tags">
                <em v-if="countText(m)">{{ countText(m) }}</em>
                <em>{{ m.geo_method }}</em>
              </span>
            </button>
          </li>
        </ol>
        <button
          v-if="neighbourRows.length < seqRows.length"
          type="button"
          class="rs-all"
          @click="showAllReports = !showAllReports"
        >{{ showAllReports ? 'Show nearby reports only' : `Show all ${seqRows.length} reports` }}</button>
        <button v-if="previousPlaced" type="button" class="rs-prev" @click="usePrevious()">
          Place at {{ previousPlaced.sighting_time?.slice(0, 5) ?? 'previous' }} position
        </button>
      </section>

      <div class="review-fields">
        <label>Species
          <select v-model="form.species">
            <option v-for="(def, key) in SPECIES" :key="key" :value="key">{{ def.label }}</option>
          </select>
        </label>
        <label>Pod/group <input v-model="form.pod_or_group" /></label>
        <label>Date <input v-model="form.sighting_date" type="date" /></label>
        <label>Time <input v-model="form.sighting_time" type="time" /></label>
        <label>Lat <input v-model.number="form.lat" type="number" step="0.0001" /></label>
        <label>Lng <input v-model.number="form.lng" type="number" step="0.0001" /></label>
      </div>

      <p class="review-hint">Click the map or drag the pin to place it. Either sets geo method to manual.</p>

      <!--
        Reviewing places the ANIMAL. Naming a PLACE is a different job and it
        moved to the Gazetteer tab.
        
        The two were one action here, and it produced wrong data: reviewing
        "300 yards out from Vashon Ferry Dock" meant typing the name down to
        "Vashon Ferry Dock" while the pin stayed 300 yards offshore, so the
        entry recorded the dock as being out in the water. 6 of 38 entries were
        built that way. Because entries are also ANCHORS, each one then taught
        the model a wrong origin for every future phrase naming that place.
      -->
      <div class="review-actions">
        <!--
          Some reports cannot be placed by anyone: timestamped updates in a
          running encounter — "Post meal breach", "same general area as
          previous report" — where the location lives in the PREVIOUS report.

          Clears the coordinates as well as the flag. That is the point: an
          unplaceable string the model guessed at anyway leaves a fictional pin
          on the public map, and dropping the row from the queue without
          dropping the pin would hide it rather than fix it.

          Not a delete. The sighting is real — species, time, pod, reporter,
          excerpt — and stays in the record.
        -->
        <button class="review-unplaceable" :disabled="saving" @click="markUnplaceable()">
          Cannot be placed
        </button>
        <button class="review-save" :disabled="saving" @click="save()">
          {{ saveLabel }}
        </button>
        <span v-if="message" class="review-msg">{{ message }}</span>
      </div>
    </aside>
  </section>
</template>

<script setup>
// Review queue (spec §8.4): flagged sightings with raw_excerpt beside
// editable fields; mini-map click-placement. Placing the pin is the whole job.
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../../api/client.js';
import { SPECIES } from '../../map/species.js';
import MiniMap from './MiniMap.vue';
import { countText } from '../../format.js';

/**
 * Optional sighting to open on arrival — the map's Edit link and the
 * Candidates "Map" link both deep-link here. It may not be in the queue at
 * all (already reviewed), so fall back to fetching it directly.
 */
const props = defineProps({
  openSightingId: { type: String, default: null }
});

const rows = ref([]);
const truncated = ref(false);
const selected = ref(null);
const form = reactive({});

/** Review ordering; the server sorts, so changing it refetches. */
const sort = ref('distance');
async function setSort(next) {
  if (sort.value === next) return;
  sort.value = next;
  selected.value = null;
  await load();
}

const flaggedCount = computed(() => rows.value.filter((r) => r.needs_review).length);

// Same band the API sorts on. Below 100m is shoreline noise; above 5km the
// distance is measuring the mask's coverage rather than a mistake — northern
// Vancouver Island sightings are 300km outside it and entirely correct.
const INLAND_MIN = 100;
const INLAND_MAX = 5000;

const outOfWater = computed(() => rows.value.filter((r) => inland(r)).length);

/** Human distance inland, or null when the pin is fine or out of scope. */
function inland(s) {
  const m = Number(s.water_dist_m);
  if (!Number.isFinite(m) || m < INLAND_MIN || m > INLAND_MAX) return null;
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

// "Clear flag" is only true when there is a flag; a sighting opened from the
// map may have been reviewed months ago.
const saveLabel = computed(() => {
  if (saving.value) return 'Saving…';
  return selected.value?.needs_review ? 'Save & clear flag' : 'Save changes';
});
const message = ref('');
const saving = ref(false);

// Was 500 while the backlog was ~1,100, so a third of the flagged sightings
// were invisible and the queue looked finished when it wasn't. 5000 matches the
// API's own default cap; beyond that this needs pagination rather than a bigger
// number, so say so instead of truncating silently.
const REVIEW_LIMIT = 5000;

async function load() {
  // admin: true — needs_review is no longer a public query, and reporter and
  // raw_excerpt only come back for an authenticated caller.
  const data = await api(`/sightings?needs_review=true&format=json&sort=${sort.value}&limit=${REVIEW_LIMIT}`, { admin: true });
  rows.value = data.sightings;
  truncated.value = data.sightings.length >= REVIEW_LIMIT;
}

/** Keep the highlighted row visible when selection moves on its own. */
function scrollActiveIntoView() {
  document.querySelector('.review-item.active')?.scrollIntoView({ block: 'nearest' });
}

function select(s) {
  selected.value = s;
  message.value = '';
  Object.assign(form, {
    species: s.species,
    sighting_date: s.sighting_date,
    sighting_time: s.sighting_time?.slice(0, 5) ?? '',
    pod_or_group: s.pod_or_group ?? '',
    lat: s.lat,
    lng: s.lng
  });
}

// --- Sequence (migration 009) ---------------------------------------------

const sequence = ref(null);
const seqRows = ref([]);

/** Load the selected row's sequence; kept when moving within the same one. */
watch(
  () => selected.value?.sequence_id ?? null,
  async (id) => {
    if (!id) { sequence.value = null; seqRows.value = []; return; }
    if (sequence.value?.id === id) return;
    try {
      const data = await api(`/sequences/${id}`, { admin: true });
      if (selected.value?.sequence_id !== id) return;   // moved on meanwhile
      sequence.value = data.sequence;
      seqRows.value = data.sightings;
    } catch {
      sequence.value = null;
      seqRows.value = [];
    }
  }
);

const seqSpan = computed(() => {
  const times = seqRows.value.map((m) => m.sighting_time?.slice(0, 5)).filter(Boolean);
  if (!times.length) return '';
  return times[0] === times[times.length - 1] ? times[0] : `${times[0]}–${times[times.length - 1]}`;
});

/** The largest single report's low end. Never a sum: reports overlap. */
const seqCount = computed(() =>
  Math.max(0, ...seqRows.value.map((m) => m.count ?? 0)) || null
);

/**
 * Room to leave for the panels floating over the map when framing a report
 * with its neighbours. Measured, because on narrow screens the panels stack
 * below the map instead and need no room at all.
 */
function fitPadding() {
  const side = (sel) => {
    const el = document.querySelector(sel);
    return el && getComputedStyle(el).position !== 'static' ? el.offsetWidth + 40 : 40;
  };
  return { top: 50, bottom: 50, left: side('.review-queue'), right: side('.review-editor') };
}

/** Reports shown either side of the selected one. */
const NEAR = 3;
const showAllReports = ref(false);
watch(() => selected.value?.id, () => { showAllReports.value = false; });

const hasPos = (m) => Number.isFinite(m.lat) && Number.isFinite(m.lng);

/**
 * The selected report and up to NEAR timed reports either side. Untimed rows
 * (photo captions, mostly) have no place in a sequence of times, so they only
 * appear under "show all" — unless the selected row is one of them, in which
 * case it is shown alone with the first timed reports for context.
 */
const neighbourRows = computed(() => {
  const id = selected.value?.id;
  const timed = seqRows.value.filter((m) => m.sighting_time);
  const i = timed.findIndex((m) => m.id === id);
  if (i === -1) {
    const self = seqRows.value.find((m) => m.id === id);
    return [...(self ? [self] : []), ...timed.slice(0, NEAR)];
  }
  return timed.slice(Math.max(0, i - NEAR), i + NEAR + 1);
});

const listedRows = computed(() => (showAllReports.value ? seqRows.value : neighbourRows.value));

/**
 * The neighbours with a position, for the map: dots labelled with their time.
 * The selected report itself is the draggable pin, not a dot.
 */
const track = computed(() => neighbourRows.value
  .filter((m) => m.id !== selected.value?.id && hasPos(m))
  .map((m) => ({ id: m.id, lat: m.lat, lng: m.lng, label: m.sighting_time?.slice(0, 5) ?? '' })));

/** Nearest earlier timed report in the sequence that has a position. */
const previousPlaced = computed(() => {
  const timed = seqRows.value.filter((m) => m.sighting_time);
  const i = timed.findIndex((m) => m.id === selected.value?.id);
  for (let j = i - 1; j >= 0; j--) if (hasPos(timed[j])) return timed[j];
  return null;
});

function usePrevious() {
  const m = previousPlaced.value;
  if (m) onPlace({ lat: m.lat, lng: m.lng });
}

/** Open a sibling in the editor. Edits there save like any other row. */
function selectFromSequence(m) {
  if (m.id === selected.value?.id) return;
  const inQueue = rows.value.find((r) => r.id === m.id);
  select(inQueue ?? m);
}

function onPlace({ lat, lng }) {
  form.lat = +lat.toFixed(6);
  form.lng = +lng.toFixed(6);
}

/**
 * Did a person move this coordinate? Compared against the loaded row rather
 * than tracked with a flag, because a flag only catches the map click and
 * drag — typing into the Lat/Lng fields is just as manual and was slipping
 * through as whatever geo_method the AI had assigned.
 */
function coordsMoved() {
  const s = selected.value;
  if (!s) return false;
  return form.lat !== s.lat || form.lng !== s.lng;
}

const router = useRouter();

/**
 * Retire the ?sighting= deep link once it has been acted on.
 *
 * The param is how the map opens one specific row, and it used to survive
 * every save. On each mount the component re-fetched that sighting and pinned
 * it to the top of the list tagged OPENED, so a row saved three times looked
 * three times like it had not saved at all. It had: geo_method manual,
 * needs_review false, correct position. Only the URL was stale.
 *
 * replace(), not push(): this is tidying an address, not navigation, and it
 * should not leave a back-button step behind.
 */
function clearDeepLink() {
  if (!props.openSightingId) return;
  const query = { ...router.currentRoute.value.query };
  delete query.sighting;
  router.replace({ query });
}

/**
 * Move to the next row after acting on one. The row just handled leaves the
 * queue, so the same index is now the next one down — losing your place after
 * every save is what makes a long backlog feel endless.
 */
async function advance() {
  clearDeepLink();
  const idx = rows.value.findIndex((r) => r.id === selected.value?.id);
  await load();
  const next = rows.value[Math.min(Math.max(idx, 0), rows.value.length - 1)];
  if (next) { select(next); await nextTick(); scrollActiveIntoView(); }
  else selected.value = null;
}

/** "This text does not locate anything." Clears the guess and the flag. */
async function markUnplaceable() {
  const s = selected.value;
  if (!s) return;
  if (!window.confirm(
    `Mark as unplaceable?\n\n${s.location_raw ?? '(no location given)'}\n\n` +
    'The sighting stays in the record, but its coordinates are cleared and it ' +
    'leaves the map and this queue.'
  )) return;
  saving.value = true;
  message.value = '';
  try {
    await api(`/sightings/${s.id}`, {
      method: 'PATCH',
      admin: true,
      body: { lat: null, lng: null, geo_method: 'unresolved', needs_review: false }
    });
    message.value = 'Marked unplaceable.';
    await advance();
  } catch (err) {
    message.value = `Failed: ${err.message}`;
  } finally {
    saving.value = false;
  }
}

async function save() {
  saving.value = true;
  message.value = '';
  try {
    const patch = {
      species: form.species,
      sighting_date: form.sighting_date,
      sighting_time: form.sighting_time || null,
      pod_or_group: form.pod_or_group || null,
      lat: Number.isFinite(form.lat) ? form.lat : null,
      lng: Number.isFinite(form.lng) ? form.lng : null,
      needs_review: false
    };
    if (coordsMoved()) patch.geo_method = 'manual';
    await api(`/sightings/${selected.value.id}`, { method: 'PATCH', admin: true, body: patch });
    message.value = 'Saved.';
    const member = seqRows.value.find((m) => m.id === selected.value.id);
    if (member) Object.assign(member, patch);

    await advance();
  } catch (err) {
    message.value = `Save failed: ${err.message}`;
  } finally {
    saving.value = false;
  }
}

onMounted(async () => {
  await load();
  if (!props.openSightingId) return;
  const inQueue = rows.value.find((r) => r.id === props.openSightingId);
  if (inQueue) { select(inQueue); await nextTick(); scrollActiveIntoView(); return; }
  try {
    const { sighting } = await api(`/sightings/${props.openSightingId}`, { admin: true });
    // Top of the list so it is findable, tagged so it is not mistaken for
    // a flagged row — it may well have been reviewed already.
    rows.value = [{ ...sighting, opened_by_id: true }, ...rows.value];
    select(rows.value[0]);
    await nextTick();
    scrollActiveIntoView();
  } catch (err) {
    message.value = `Could not open that sighting: ${err.message}`;
  }
});
</script>

<style scoped>
.review-seq { margin: 0.6rem 0; padding-top: 0.5rem; border-top: 1px solid var(--line); }
.rs-head { display: flex; flex-direction: column; gap: 0.1rem; font-size: 0.78rem; }
.rs-meta { color: var(--ink-2); font-size: 0.7rem; }
.rs-intro { margin: 0.35rem 0; font-size: 0.7rem; color: var(--ink-2); white-space: pre-line; max-height: 4.5em; overflow: auto; }
.rs-list { list-style: none; margin: 0.3rem 0; padding: 0; max-height: 14rem; overflow: auto; }
.rs-item {
  display: grid; grid-template-columns: 2.6rem 1fr auto; gap: 0.4rem; align-items: baseline;
  width: 100%; text-align: left; background: none; border: 0; border-left: 2px solid transparent;
  padding: 0.2rem 0.3rem; font: inherit; font-size: 0.72rem; cursor: pointer; color: inherit;
  text-transform: none; letter-spacing: normal; font-weight: 400;
}
.rs-item:hover { background: var(--wash, rgba(0, 0, 0, 0.04)); }
.rs-item.active { border-left-color: #0044AA; background: var(--wash, rgba(0, 0, 0, 0.06)); }
.rs-item.unplaced .rs-loc { font-style: italic; color: var(--ink-2); }
.rs-time { font-variant-numeric: tabular-nums; color: var(--ink-2); }
.rs-tags { display: flex; gap: 0.3rem; }
.rs-tags em { font-style: normal; font-size: 0.62rem; color: var(--ink-2); }
.rs-prev { font-size: 0.72rem; }
.rs-all {
  display: block; margin: 0 0 0.4rem; padding: 0; background: none; border: 0;
  font: inherit; font-size: 0.7rem; color: #0044AA; text-decoration: underline; cursor: pointer;
  text-transform: none; letter-spacing: normal;
}
</style>
