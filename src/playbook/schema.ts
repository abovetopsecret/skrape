/** What Claude writes for one lesson. The renderer owns every pixel; this is content only. */
export interface Playbook {
  kicker: string;
  title: string;
  speaker: string | null;
  summary: string;
  stats: Array<{ value: string; label: string }>;
  takeaways: string[];
  sections: Section[];
}

export interface Section {
  heading: string;
  timestamp: string | null;
  blocks: Block[];
}

export type Block =
  | { type: 'text'; text: string }
  | { type: 'cards'; cards: Array<{ label: string | null; timestamp: string | null; title: string; text: string }> }
  | { type: 'callout'; tone: 'warning' | 'note'; text: string; timestamp: string | null }
  | { type: 'table'; columns: string[]; rows: string[][]; blankRows: number }
  | { type: 'steps'; steps: Array<{ title: string; text: string; timestamp: string | null }> }
  | { type: 'checklist'; items: string[] }
  | { type: 'prompt'; label: string; text: string; timestamp: string | null }
  | { type: 'links'; links: Array<{ label: string; url: string | null; note: string | null }> };

const str = { type: 'string' } as const;
const ts = { type: ['string', 'null'], description: 'm:ss or h:mm:ss from the transcript markers, or null' } as const;
const obj = (properties: Record<string, unknown>) =>
  ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const block = (type: string, description: string, properties: Record<string, unknown>) =>
  ({ ...obj({ type: { const: type }, ...properties }), description });

export const PLAYBOOK_SCHEMA = obj({
  kicker: { ...str, description: 'Topic label, 3-6 words, e.g. "Meta ads playbook for ecommerce"' },
  title: { ...str, description: 'The lesson\'s promise in plain words; may reuse the lesson title' },
  speaker: { type: ['string', 'null'], description: 'Name of the person teaching, only if the transcript or description says it' },
  summary: { ...str, description: '"In short": 2-3 sentences on what the lesson teaches and why it matters' },
  stats: { type: 'array', maxItems: 3, description: 'Only numbers actually said in the lesson. Empty if none matter.', items: obj({ value: str, label: str }) },
  takeaways: { type: 'array', minItems: 2, maxItems: 6, items: str },
  sections: {
    type: 'array',
    items: obj({
      heading: str,
      timestamp: ts,
      blocks: {
        type: 'array',
        items: {
          anyOf: [
            block('text', 'A short paragraph', { text: str }),
            block('cards', 'Two or three side-by-side concepts (e.g. two drivers, two options)', {
              cards: { type: 'array', minItems: 2, maxItems: 3, items: obj({ label: { type: ['string', 'null'] }, timestamp: ts, title: str, text: str }) },
            }),
            block('callout', 'A warning, case-study insight or key rule set apart from the text', {
              tone: { enum: ['warning', 'note'] }, text: str, timestamp: ts,
            }),
            block('table', 'A comparison, case study, swap list, or a blank worksheet (rows empty, blankRows > 0)', {
              columns: { type: 'array', items: str },
              rows: { type: 'array', items: { type: 'array', items: str } },
              blankRows: { type: 'integer', minimum: 0, maximum: 8 },
            }),
            block('steps', 'An ordered process the viewer should follow', {
              steps: { type: 'array', items: obj({ title: str, text: str, timestamp: ts }) },
            }),
            block('checklist', 'Tick-box checks to run before or after acting', { items: { type: 'array', items: str } }),
            block('prompt', 'A prompt, script, template or exact wording shown in the lesson, verbatim', { label: str, text: str, timestamp: ts }),
            block('links', 'Tools, links and resources mentioned', {
              links: { type: 'array', items: obj({ label: str, url: { type: ['string', 'null'] }, note: { type: ['string', 'null'] } }) },
            }),
          ],
        },
      },
    }),
  },
});
