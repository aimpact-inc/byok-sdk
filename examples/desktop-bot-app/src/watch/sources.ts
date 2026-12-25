/**
 * The data sources of this app's watch Worker template (ADR-059 D4, D5). The descriptors are the catalog the Host loads;
 * the read code runs only in the Worker. Both come from this one file, so the Host's catalog and the deployed template
 * cannot drift apart within one build: the template's `templateDigest` covers the bytes built from it.
 *
 * The example ships one public, keyless source, so watches work out of the box; a fork replaces this file with its own
 * sources. A source that needs a key names it in `secrets` and sends it with `secretHeader`: the Profile then asks the
 * owner for it, key custody keeps it, and custody writes it into the Worker (ADR-058 D7).
 *
 * - Frankfurter v2 rate, `GET https://api.frankfurter.dev/v2/rate/{base}/{quote}`, no key; `{ date, base, quote, rate }`,
 *   ECB reference rates published on TARGET working days around 16:00 CET (https://frankfurter.dev/,
 *   https://api.frankfurter.dev/v2/openapi.json), read 2026-12-04.
 * - TARGET2 closing days (New Year, Good Friday, Easter Monday, 1 May, 25 and 26 December), ECB.
 *
 * The holiday table ends with 2027: from 2028 its watches stop with `calendar_expired` until an app update brings the
 * next table and the owner updates the Worker (D4). Nothing guesses holidays.
 */
import { jsonNumberPullChannel, type WatchSourceBinding } from '@byok-sdk/watch-worker';
import { watchManagedSecrets, type WatchCatalog } from '@byok-sdk/watch-worker/contract';

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'] as const;

const CURRENCIES = ['EUR', 'USD', 'GBP', 'JPY', 'CNY', 'HKD', 'CHF', 'AUD', 'CAD', 'SGD'];

const fxRate: WatchSourceBinding = {
  descriptor: {
    id: 'fx-rate', label: 'ECB reference exchange rate (Frankfurter)', unit: '',
    params: {
      base: { type: 'string', maxLength: 3, enum: CURRENCIES, description: 'Currency priced' },
      quote: { type: 'string', maxLength: 3, enum: CURRENCIES, description: 'Currency it is priced in' },
    },
    tz: 'Europe/Berlin',
    channel: {
      mode: 'do_alarm_pull', cadence: 'daily', release: '16:30',
      calendar: {
        days: WEEKDAYS, sessions: [{ from: '00:00', to: '24:00' }],
        holidays: {
          through: 2027,
          dates: ['2026-01-01', '2026-04-03', '2026-04-06', '2026-05-01', '2026-12-25', '2026-12-26', '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-01', '2027-12-25', '2027-12-26'],
        },
      },
    },
    secrets: [],
  },
  pull: jsonNumberPullChannel({ url: 'https://api.frankfurter.dev/v2/rate/{base}/{quote}', pointer: '/rate', asOfPointer: '/date', asOfUnit: 'iso' }),
};

/** The template's sources, in catalog order. */
export const WATCH_SOURCES: readonly WatchSourceBinding[] = [fxRate];

/** The catalog the Host loads: the descriptors of {@link WATCH_SOURCES}. */
export const WATCH_CATALOG: WatchCatalog = WATCH_SOURCES.map(source => source.descriptor);

/** Every Worker secret custody may manage across the catalog (required secrets + optional rotation slots), in catalog order. */
export const WATCH_SOURCE_SECRETS: readonly string[] = [...new Set(WATCH_CATALOG.flatMap(watchManagedSecrets))];
