// Recovering a geocoding batch a safety classifier declined (2026-12-04).
//
// A refusal is an HTTP 200 with stop_reason "refusal" and no usable text, and
// for category `reasoning_extraction` the server offers no fallback model — so
// the batch is only recovered by re-sending it. These tests drive the split
// with a stub client, so they cost nothing and still exercise the real
// callGeocoder parsing underneath.
import { describe, it, expect, vi } from 'vitest';
import { callGeocoderSplitting } from '../lib/geocode.js';

/** The shape the API returns when a classifier declines: 200, no text. */
const refusal = () => ({
  stop_reason: 'refusal',
  stop_details: { type: 'refusal', category: 'reasoning_extraction', recommended_model: null },
  content: [{ type: 'thinking', thinking: '' }],
  usage: { input_tokens: 10, output_tokens: 5 }
});

const answer = (items) => ({
  stop_reason: 'end_turn',
  content: [{
    type: 'text',
    text: JSON.stringify(items.map((it) => ({
      input: it.input, resolved_name: it.input, lat: 48, lng: -122.5,
      confidence: 'medium', reasoning: 'stub'
    })))
  }],
  usage: { input_tokens: 10, output_tokens: 50 }
});

/** Declines any batch holding a poisoned input; answers everything else. */
function stub(poison) {
  const calls = [];
  const client = {
    beta: { messages: { create: async (params) => {
      const items = JSON.parse(params.messages[0].content.slice(
        params.messages[0].content.indexOf('[')
      ));
      calls.push(items.length);
      return items.some((it) => poison.includes(it.input)) ? refusal() : answer(items);
    } } }
  };
  return { client, calls };
}

const items = (n, prefix = 'loc') =>
  Array.from({ length: n }, (_, i) => ({ input: `${prefix}${i}` }));

describe('callGeocoderSplitting', () => {
  it('passes a clean batch straight through, with no extra calls', async () => {
    const { client, calls } = stub([]);
    const out = await callGeocoderSplitting(client, items(60));
    expect(out).toHaveLength(60);
    expect(calls).toEqual([60]);
  });

  it('rescues the clean half of a declined batch', async () => {
    const { client, calls } = stub(['loc3']);           // poison sits in the first half
    const out = await callGeocoderSplitting(client, items(60));
    expect(calls).toEqual([60, 30, 15, 15, 30]);         // split, split again, then the clean half
    expect(out).toHaveLength(45);                        // 60 - the 15 that held the poison
    expect(out.map((r) => r.input)).not.toContain('loc3');
    expect(out.map((r) => r.input)).toContain('loc59');
  });

  it('stops splitting at the configured depth rather than calling per item', async () => {
    const { client, calls } = stub(['loc0', 'loc59']);   // one in each half
    const out = await callGeocoderSplitting(client, items(60));
    expect(out).toHaveLength(30);                        // the two clean quarters
    expect(Math.min(...calls)).toBe(15);                 // never slices below 60 -> 30 -> 15
  });

  it('gives up when every half still declines', async () => {
    const { client } = stub(['loc0', 'loc8', 'loc20', 'loc40', 'loc50']);
    await expect(callGeocoderSplitting(client, items(60))).rejects.toThrow(/declined by the API/);
  });

  it('does not retry an error that is not a refusal', async () => {
    const calls = [];
    const client = {
      beta: { messages: { create: async () => {
        calls.push(1);
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }], usage: {} };
      } } }
    };
    await expect(callGeocoderSplitting(client, items(60))).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('will not split a single location forever', async () => {
    const { client, calls } = stub(['loc0']);
    await expect(callGeocoderSplitting(client, items(1))).rejects.toThrow(/reasoning_extraction/);
    expect(calls).toEqual([1]);
  });
});
