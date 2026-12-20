/**
 * The dev-ui leaf fixtures both sides test against (#3405, leaf catalog proposal §4 item 1): the Host pre-check
 * (`src/host/genui/dev-assembly.test.ts`) and the NSH dev plugin (`nsh-app/src/features/conversation/genui/`). One list,
 * so a rule cannot pass on one side and fail on the other. Kept beside the shared rules in `src/widgets/`, the layer the
 * NSH app already imports runtime code from; a TypeScript module rather than JSON because it builds the 65,536 and
 * 65,537 character samples instead of storing them. Every name and figure is fictional.
 */

export type DevLeafComponent = 'CodeSample' | 'MetricCards' | 'StructuredDetails';

export interface DevLeafFixture {
  readonly name: string;
  readonly component: DevLeafComponent;
  /** The leaf's props as a plugin result gives them, without `component`. */
  readonly props: Readonly<Record<string, unknown>>;
  /** Every JSON Pointer the Host pre-check refuses, in order; empty when it accepts the leaf. */
  readonly refusedAt: readonly string[];
  /**
   * How the NSH dev plugin draws these props from a stored card: the dev-ui leaf, the plain-text summary of a
   * `CodeSample` stored over the cap, or the block's notice when a rule both sides share refuses them. Absent when only
   * the schema refuses them: the Host refuses those before a card is stored, so no renderer receives them.
   */
  readonly drawn?: 'leaf' | 'summary' | 'notice';
}

/** The new-input cap on `CodeSample.sourceCode` that dev-ui 0.8.0's catalog states. */
export const CODE_SAMPLE_CAP = 65_536;

const stat = (id: string, label: string, value: string, extra: Readonly<Record<string, unknown>> = {}) => ({ id, label, value, ...extra });
const series = (length: number) => Array.from({ length }, (_, index) => 40 + ((index * 7) % 13));

const row = (id: string, label: string, extra: Readonly<Record<string, unknown>> = {}) => ({ id, label, ...extra });

export const DEV_LEAF_FIXTURES: readonly DevLeafFixture[] = [
  // CodeSample
  {
    name: 'code sample, minimum',
    component: 'CodeSample',
    props: { sourceCode: 'print("Build finished")' },
    refusedAt: [],
    drawn: 'leaf',
  },
  {
    name: 'code sample at the cap',
    component: 'CodeSample',
    props: { sourceCode: 'x'.repeat(CODE_SAMPLE_CAP), codeLanguage: 'text' },
    refusedAt: [],
    drawn: 'leaf',
  },
  {
    // The cap counts characters (code points), not UTF-16 units: this sample is twice as long in UTF-16.
    name: 'code sample at the cap in characters outside the basic plane',
    component: 'CodeSample',
    props: { sourceCode: '\u{1F600}'.repeat(CODE_SAMPLE_CAP) },
    refusedAt: [],
    drawn: 'leaf',
  },
  {
    name: 'code sample one character over the cap',
    component: 'CodeSample',
    props: { sourceCode: 'x'.repeat(CODE_SAMPLE_CAP + 1), codeLanguage: 'text' },
    refusedAt: ['/sourceCode'],
    drawn: 'summary',
  },
  {
    name: 'code sample with an empty source',
    component: 'CodeSample',
    props: { sourceCode: '' },
    refusedAt: ['/sourceCode'],
  },
  {
    name: 'code sample with a number for its source',
    component: 'CodeSample',
    props: { sourceCode: 42 },
    refusedAt: ['/sourceCode'],
  },
  {
    name: 'code sample with a language name over its bound',
    component: 'CodeSample',
    props: { sourceCode: 'SELECT 1;', codeLanguage: 'l'.repeat(65) },
    refusedAt: ['/codeLanguage'],
  },
  {
    name: 'code sample asking to be verified',
    component: 'CodeSample',
    props: { sourceCode: 'SELECT revenue FROM ledger;', codeLanguage: 'sql', verified: true },
    refusedAt: ['/verified'],
    drawn: 'notice',
  },

  // MetricCards
  {
    name: 'metric cards, minimum',
    component: 'MetricCards',
    props: { stats: [stat('builds', 'Builds', '12')] },
    refusedAt: [],
    drawn: 'leaf',
  },
  {
    name: 'metric cards at every bound',
    component: 'MetricCards',
    props: {
      compare: 'c'.repeat(128),
      stats: [
        stat('build-time', 'Build time', '4m 12s', { detail: 'Median of the last 20 builds', delta: '-18s', trend: 'down', values: series(2) }),
        stat('pass-rate', 'Tests passing', '98.4%', { delta: '+0.6 pts', trend: 'up', values: series(64) }),
        stat('open-reviews', 'Open reviews', '7'),
        stat('flaky', 'Flaky tests', '3', { trend: 'down' }),
        stat('deploys', 'Deploys', '14', { values: [-2.5, 0, 3.25] }),
        stat('rollbacks', 'Rollbacks', '1'),
        stat('coverage', 'Coverage', '81%'),
        stat('queue', 'Queue wait', '35s'),
      ],
    },
    refusedAt: [],
    drawn: 'leaf',
  },
  {
    name: 'metric cards with more stats than the bound',
    component: 'MetricCards',
    props: { stats: Array.from({ length: 9 }, (_, index) => stat(`metric-${index}`, `Metric ${index + 1}`, String(index))) },
    refusedAt: ['/stats'],
  },
  {
    name: 'metric cards with a value that is a number',
    component: 'MetricCards',
    props: { stats: [stat('builds', 'Builds', '12'), { id: 'deploys', label: 'Deploys', value: 14 }] },
    refusedAt: ['/stats/1/value'],
  },
  {
    name: 'metric cards with a trend outside its choices',
    component: 'MetricCards',
    props: { stats: [stat('builds', 'Builds', '12', { trend: 'sideways' })] },
    refusedAt: ['/stats/0/trend'],
  },
  {
    name: 'metric cards with a one-point series',
    component: 'MetricCards',
    props: { stats: [stat('builds', 'Builds', '12', { values: [12] })] },
    refusedAt: ['/stats/0/values'],
    drawn: 'notice',
  },
  {
    name: 'metric cards with a series point that is not finite',
    component: 'MetricCards',
    props: { stats: [stat('builds', 'Builds', '12', { values: [10, Number.POSITIVE_INFINITY, 12] })] },
    refusedAt: ['/stats/0/values/1'],
    drawn: 'notice',
  },
  {
    name: 'metric cards repeating a metric id',
    component: 'MetricCards',
    props: { stats: [stat('builds', 'Builds', '12'), stat('deploys', 'Deploys', '14'), stat('builds', 'Builds today', '3')] },
    refusedAt: ['/stats/2/id'],
    drawn: 'notice',
  },
  {
    name: 'metric cards asking to be verified',
    component: 'MetricCards',
    props: { stats: [stat('revenue', 'Revenue', '$1.2M')], verified: true },
    refusedAt: ['/verified'],
    drawn: 'notice',
  },
  {
    name: 'metric cards naming a snapshot',
    component: 'MetricCards',
    props: { stats: [stat('revenue', 'Revenue', '$1.2M')], snapshotRef: 'snap_quarterly_revenue' },
    refusedAt: ['/snapshotRef'],
    drawn: 'notice',
  },

  // StructuredDetails
  {
    name: 'structured details, minimum',
    component: 'StructuredDetails',
    props: { title: 'Release checklist', sections: [{ id: 'steps', label: 'Steps', rows: [row('build', 'Build')] }] },
    refusedAt: [],
    drawn: 'leaf',
  },
  {
    name: 'structured details of a contract renewal',
    component: 'StructuredDetails',
    props: {
      title: 'Northwind support renewal',
      kind: 'Renewal review',
      sections: [
        {
          id: 'terms',
          label: 'Terms',
          rows: [
            row('term', 'Term', { value: '12 months', detail: 'Starts 1 March' }),
            row('notice', 'Notice period', { value: '60 days', tags: ['auto-renews'] }),
          ],
        },
        {
          id: 'risks',
          label: 'Open questions',
          collapsed: true,
          rows: [row('cap', 'Price increase cap', { detail: 'Not stated in the draft', tags: ['ask legal', 'blocking'] })],
        },
      ],
    },
    refusedAt: [],
    drawn: 'leaf',
  },
  {
    // dev-ui 0.8.0 bounds no title: the standard catalog's `title` has no maximum, and a prop name keeps one meaning.
    name: 'structured details with a long title',
    component: 'StructuredDetails',
    props: { title: 'Quarterly vendor review '.repeat(12).trim(), sections: [{ id: 'steps', label: 'Steps', rows: [row('build', 'Build')] }] },
    refusedAt: [],
    drawn: 'leaf',
  },
  {
    name: 'structured details reusing a row id in another section',
    component: 'StructuredDetails',
    props: {
      title: 'Release checklist',
      sections: [
        { id: 'web', label: 'Web', rows: [row('build', 'Build')] },
        { id: 'desktop', label: 'Desktop', rows: [row('build', 'Build')] },
      ],
    },
    refusedAt: [],
    drawn: 'leaf',
  },
  {
    name: 'structured details repeating a section id',
    component: 'StructuredDetails',
    props: {
      title: 'Release checklist',
      sections: [
        { id: 'steps', label: 'Steps', rows: [row('build', 'Build')] },
        { id: 'steps', label: 'More steps', rows: [row('ship', 'Ship')] },
      ],
    },
    refusedAt: ['/sections/1/id'],
    drawn: 'notice',
  },
  {
    name: 'structured details repeating a row id in one section',
    component: 'StructuredDetails',
    props: { title: 'Release checklist', sections: [{ id: 'steps', label: 'Steps', rows: [row('build', 'Build'), row('build', 'Build again')] }] },
    refusedAt: ['/sections/0/rows/1/id'],
    drawn: 'notice',
  },
  {
    name: 'structured details with more tags than the bound',
    component: 'StructuredDetails',
    props: {
      title: 'Release checklist',
      sections: [{ id: 'steps', label: 'Steps', rows: [row('build', 'Build', { tags: Array.from({ length: 9 }, (_, index) => `tag ${index + 1}`) })] }],
    },
    refusedAt: ['/sections/0/rows/0/tags'],
  },
  {
    name: 'structured details with text for a yes-or-no field',
    component: 'StructuredDetails',
    props: { title: 'Release checklist', sections: [{ id: 'steps', label: 'Steps', collapsed: 'yes', rows: [row('build', 'Build')] }] },
    refusedAt: ['/sections/0/collapsed'],
  },
  {
    name: 'structured details without a title',
    component: 'StructuredDetails',
    props: { sections: [{ id: 'steps', label: 'Steps', rows: [row('build', 'Build')] }] },
    refusedAt: ['/title'],
  },
  {
    name: 'structured details carrying a snapshot',
    component: 'StructuredDetails',
    props: {
      title: 'Quarter close',
      sections: [{ id: 'figures', label: 'Figures', rows: [row('revenue', 'Revenue', { value: '$1.2M' })] }],
      snapshot: { ref: 'snap_quarter_close' },
    },
    refusedAt: ['/snapshot'],
    drawn: 'notice',
  },
];
