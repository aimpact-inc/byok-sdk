---
schemaVersion: archcontext.adr/v1
title: "Web-sourced figures: a third data class between Host-verified and model-filled"
decidedAt: 2026-12-27
appliesTo:
  - capability.desktop.desktop-bot-app
  - component.desktop.host
  - component.desktop.nsh-app
---

# ADR-0095: Web-sourced figures

> **Source**: the owner approved this direction on 2026-12-27. [#3614](https://github.com/aimpact-inc/byok-sdk/pull/3614) adds this file; merging it approves the text.
> **Revises**: [ADR-0053](./ADR-0053-chat-dynamic-widgets.md) D5, D7.4, D8 and § 3, [ADR-0056](./ADR-0056-desktop-dynamic-reports.md) D3, D8, D12, O4, O11 and § 3, [ADR-0058](./ADR-0058-external-effect-tools.md) D1 and D3, [ADR-0068](./ADR-0068-gen-ui-a2ui.md) D3.3, D3.6 and § 4, [ADR-0073](./ADR-0073-desktop-in-app-browser.md) D1, [ADR-0090](./ADR-0090-one-answer-one-object.md) D2 and D7. Each of them links back here.
> **State**: nothing in this ADR is built. Until the work in § 5 lands, the current rules apply as written.

## 1. Context

A report's `sources[]` accepts only Host-bound data: the result of a data tool that the product trusts. A Bot that researches the web can show its figures only in base widgets, which cannot back a report and which fin-ui's charts cannot draw. The rule has a purpose: a number that a model wrote must never pass for a verified one. This ADR keeps that purpose.

What the Host lacks today is evidence of what a page said:

- The agent's own web search and fetch have no MCP identity, so the Host never holds what they returned.
- The Host's own browser returns an accessibility snapshot cut at 16 KiB (`OBSERVATION_MAX_BYTES`). On one long page that was under 3% of the content. A PDF in the browser gave no text.

A probe on 2026-12-27 tested the core of the approach below, typed figures checked against quotes, on 20 public pages: 10 company filings in PDF and 10 web pages. Three engines filled in 419 figures. It did not test the capture session, the drawing or the exports.

| Measured | Result |
| --- | --- |
| Filings with readable text | 10 of 10. Two lost every Chinese character, but kept their digits, until the PDF reader was given its character maps |
| Web pages with readable text | 5 of 10. The browser reported success for the five that were blocked |
| Figures wrong although their quote was on the page | 5 (1.2%): four per-share amounts in cents read as whole units, one EBITDA filed as operating profit |

The same model read the figures twice and no person checked the full set, so 1.2% describes this sample only. The rules in D3 on cents, on the comparison of text and on row names come from what went wrong there.

## 2. Decision

### D1. Three classes

| Class | Who supplies the number | What the Host checked | In a report |
| --- | --- | --- | --- |
| Verified (`host_bound`) | A trusted data tool | The whole snapshot | Yes |
| **Web-sourced (`web_sourced`)** | The model, as typed fields with quotes | The page was read, the quote is on it, the digits are in the quote | Yes, always marked |
| Model-filled (`model_filled`) | The model | The shape only | No, as today |

A web-sourced figure never becomes verified, and a refused one never falls back to a weaker class. One block holds one class.

### D2. Capture: `read_web_source`

A new read tool in the `byok-desktop-browser` toolset takes `{ url, find? }`. It returns a `captureId` and the passages around `find`, marked untrusted.

- **Permissions**: the browser switch, the per-tool allow, ask or deny decision, and the first-use grant per site apply as in ADR-0058 D1. It does not join the widget toolset, whose tools are pre-approved: an address that the model chooses can carry conversation text to a site.
- **Signed out**: each capture runs in its own session with an empty profile. The shared profile of ADR-0073 D1 holds the owner's logins, and an account page must not reach a shared report.
- **Public addresses only**: `http` and `https`, no credentials in the address, no loopback or private network. The runner checks the resolved address again after each redirect.
- **In the runner**: the effects runner loads the page and reads the PDF. Untrusted bytes are not parsed in the Host (ADR-0058 D3). The Host receives bounded text.
- **PDF**: the reader ships its character maps. A document with a font that it cannot decode is refused, because its figures would arrive without their labels.
- **Refusals**: a bot check, an error page or a nearly empty page is a refused capture, whatever status the browser reported. The refusal says so, and the Bot can try another source.
- **Lifetime**: the Host keeps the text in memory for the task, with the final address, title, capture time, publish date if the page states one, and SHA-256 of the text. The full text is dropped when the task ends.

### D3. Figures: `web_data`

`render_widget` gains one component, `web_data`, supplied by the finance assembly. A product without finance does not get it.

```jsonc
{ "component": "web_data", "props": {
  "view": "statement_chart",
  "subject": "0700.HK",
  "asOf": { "date": "2025-12-31", "cite": "q1" },
  "currency": { "code": "CNY", "cite": "q2" },
  "unit": "hundred_million",
  "reportKind": "income_statement",
  "metrics": [{ "id": "revenue", "label": "Revenue", "kind": "amount" }],
  "periods": [{ "periodEnd": "2025-12-31", "periodType": "FY", "cite": "q1" },
              { "periodEnd": "2024-12-31", "periodType": "FY", "cite": "q3" }],
  "figures": [{ "at": "/periods/0/metrics/revenue", "row": "Revenue", "digits": "751.8", "sign": "positive",
                "scale": { "value": "billion", "cite": "q2" }, "cite": "q2" }],
  "missing": ["/periods/1/metrics/revenue"],
  "quotes": [{ "id": "q1", "captureId": "c_…", "text": "Fiscal year ended 31 December 2025" },
             { "id": "q2", "captureId": "c_…", "text": "Revenue CN¥751.8 billion (2025)" },
             { "id": "q3", "captureId": "c_…", "text": "Fiscal year ended 31 December 2024" }] } }
```

`at` is a pointer into the fin-ui snapshot of the view. The model sends that snapshot's shape without its numbers. Every number in the shape is in `figures` or in `missing`, once.

- **Version 1 views**: `kpi_strip`, `metric_table`, `statement_chart`, `peer_comparison`. Price charts stay with market data tools.
- **Several companies**: `metric_table` and `peer_comparison` take `companies: [{ code, currency, asOf }]` in place of the block's `currency` and `asOf`. Each company has its own code check and its own quotes for currency and data date. `peer_comparison` keeps `subject`, which is one of those codes, and its companies must share one data date. `metric_table` has no `subject`, and each of its figures may carry its own `asOf` with a quote. The rules of the fin-ui snapshot, such as one currency in a peer comparison, still apply.

The model names every part of a figure. The Host checks each part:

| Part | Host check |
| --- | --- |
| Quote, up to 200 characters | It is in the text of that capture, from this task |
| `row`, the row's name as the page prints it | It is in the figure's own quote |
| `digits` | Digits, optional commas every three, optional decimal point. It is in the quote as a whole number: `438` does not match `1,438` or `438.5` |
| `scale` | One of `hundredth`, `one`, `thousand`, `ten_thousand`, `million`, `hundred_million`, `billion`, `trillion`, with its own quote. Per-share amounts need one too |
| `sign`, currency, metric `kind` | Allowed for this kind of figure. Currency has a quote |
| Data date, periods | Valid, quoted, and not later than the capture |
| Security code | The product's security lookup, `resolve_security` in the reference app, returned this code in this task. The name comes from that result |

- **The Host never takes a number out of text.** It asks whether the digits that the model already committed to are in the quote. `+$438 億` enters only as `digits: "438"`, `scale: "hundred_million"`, and a stated sign and currency.
- **Comparison**: both sides are normalized with Unicode NFKC and one form of quotation marks. White space is dropped, except between two Latin letters, digits, commas or full stops, so that two table cells cannot join into one number.
- **Value**: the Host computes digits × scale in exact decimal arithmetic and converts to `unit`.
- **Figures the model worked out itself** (totals, growth rates) are refused, because their digits are not on the page. A figure that is not on the page is sent in `missing` and drawn blank. A block with no figures is refused.
- **All or nothing**: one failed check refuses the whole block and names the figure.
- **Metric names**: `label` is model text and passes the same checks as titles. The drawing shows `row` beside it wherever the two differ. The tool description says that EBITDA and other non-standard measures do not fill a standard metric, and that a company's headline income line may fill revenue. The Host cannot check that `label` and `row` mean the same thing; showing both lets the reader see it.

### D4. What the check proves

These digits were in this sentence on this public page when the Host read it. It does not prove that the page is right, or that the metric, period, sign, scale or currency was read correctly. All five wrong figures in § 1 passed the check as it was then. The `hundredth` scale and the quote for a per-share scale were added because of four of them, and a second run read that page correctly on all three engines. An error like the fifth, EBITDA in the place of operating profit, can still pass. So the class is never called verified, and every figure opens its quote.

### D5. Binding and catalog

- The `web_data` resolver returns `sourceId: "web-evidence"`. The desktop's trusted sources become `task-observation` and `web-evidence`. `read_web_source` and `render_widget` are **not** added to `snapshotSources`, so the ban on echo tools in ADR-0068 D3.3 stands.
- fin-ui publishes one component, `WebSourced`, in a **separate catalog**, `aimpact-inc/fin-ui/finance-web/v1`. It wraps an existing fin-ui snapshot and draws it with the existing chart code. Its snapshot adds `sources[]` (address, site, title, publish date or null, capture time, text hash), `quotes[]`, the quote of each figure, date, currency and scale, and each figure's `row`, `digits`, `sign` and `scale` as sent. The drawing takes the page's wording from these fields and never from the quote.
- The class is not an optional field on today's snapshots. An older renderer would ignore the field and draw the figures as verified. An unknown catalog is replaced with `UpgradeRequired`.
- The desktop Host derives the catalog and the `sourceId` of a binding from its class, in one place, and refuses a pair that disagrees before it submits the surface. gen-ui cannot do this: its trusted sources are one flat set, checked without the catalog. The renderer and the exports do not receive `sourceId`; they go by catalog.
- `ReportSourceKindClass` gains `web_sourced`, and `read_report` returns the class, so that a later Turn cannot take the figures for verified ones.
- The accepted snapshot is the only record. Retry stays `unavailable`. A page that changes or disappears later does not remove the block; the quote and capture time still show what was read.

### D6. The mark

- The words are 網頁來源 · 未核實, 网页来源 · 未核实, "From the web · not verified". They are text in the drawing itself, so a cropped image keeps them. Color or line style alone is not enough.
- Beside them: the site, the data date and the capture date. These dates and the publish date are never merged, and the capture time never stands in for a missing data date.
- The page address is the final one that the Host recorded, never model text. It opens as a chat link does (ADR-0073 D5): in the app's page panel, or in the default browser only when its origin is on the app's list. Otherwise, and in every export, it is plain text.
- A figure opens its quote and the page address. When the Host converted a unit, the page's wording and the result stand side by side, for example `32.47分 → CNY 0.3247`.
- A report header counts both classes. An AI passage that cites a web-sourced block says so in its label.
- Every export carries the mark: print, PDF, image, shared page, CSV (columns for status, address, data date, capture time and quote) and Markdown.
- The confirmation before a report is shared (ADR-0090 D7) also lists its page addresses. A link can carry its own key, and the Host cannot always tell.

### D7. Ways a web figure could still look verified

1. A web-sourced block has no `headline`, so it never becomes a figure chip (ADR-0090 D5).
2. Its numbers support only text that cites the block, and the block's own title. They do not support uncited headings.
3. The security code comes from `resolve_security`, because codes are exempt from the number check.
4. A calculation tool that accepts web figures must not be in `snapshotSources`.
5. "Data as of" in a report header, an export header, and the chips of a report or a Turn's data (ADR-0090 D2) counts verified blocks only. Today it is the earliest date of any block. The date of a web-sourced block appears with its mark.

## 3. Constraints on downstream products

| Constraint | Invariant it protects | How a product does the same job within it |
| --- | --- | --- |
| Base widgets still cannot back `sources[]` | A number without evidence does not enter a report | Read the page with `read_web_source` and send `web_data`, or keep the figure in a base widget |
| The mark is part of the catalog component and cannot be turned off | A reader can tell the classes apart on screen and in every export | Change its wording through i18n and its look through theme tokens; for unmarked data, register a data tool as a trusted source |
| Capture is signed out and limited to public addresses | Account pages and local services do not reach a report | Offer licensed or internal data through a data tool with its own authorization |
| The Host does not read numbers out of text | A wrong guess about unit, sign or currency is not made by code that looks authoritative | Let the model state each part with a quote, or build a structured source |

## 4. Not chosen

- **The model names its source and the app adds a label.** An invented figure would gain a real link beside it.
- **A tool that takes the model's numbers and returns a snapshot.** This is the echo tool that ADR-0068 D3.3 forbids.
- **Pattern matching on text such as `+$438 億`.** The same text can be HKD or USD, a level or a change.
- **A second model as the checker.** Agreement between models is not evidence, and it would look like verification.
- **A structured extractor per site.** It is the most reliable, and it remains the way to *verified* data for a source that proves popular. It needs no new class.

## 5. Order of work

| Step | Repository | Content |
| --- | --- | --- |
| 1 | gen-ui | A label per AI passage. Today one string serves the whole report |
| 1 | fin-ui | `WebSourced`, its catalog, static drawing and tables; the ADR-0001 rule against model-typed numbers gains this one case |
| 2 | byok-sdk | Capture, `web_data`, source class, number-check scope, exports, bridge version. Starts after the release of stage E ([#3526](https://github.com/aimpact-inc/byok-sdk/issues/3526)), which changes the same files |
| 3 | Downstream | Take the release, set the wording |

No change to the Host store schema is expected: gen-ui already stores the `sourceId` of each binding. Under [ADR-0094](./ADR-0094-align-with-rust.md) § 1 item 3 this is a one-sided question: `byok-rust` has no generated reports.

**Accepted when**: an older renderer shows `UpgradeRequired`; every static drawing contains the mark; each refusal in D2 and D3 and each item in D7 is covered at the tool boundary; and a real Bot Turn produces a report with both classes whose PDF and CSV a person has checked.

## 6. Costs

- A figure that the Bot saw only in a search result cannot enter a report. The Bot has to open the page.
- Pages behind a login, a bot check or an image-only PDF stay out. In the probe that was half of the ordinary web pages. Bots are told to prefer company filings.
- Version 1 covers listed securities only.
- Quoting every figure makes the tool call longer.
