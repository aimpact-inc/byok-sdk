---
name: deep-research
description: Conduct structured, primary-source research on complex topics by decomposing sub-questions, running parallel or staged search tracks, verifying original sources, and synthesizing cited reports. Use for broad surveys, multi-angle investigations, or exhaustive comparisons; skip for single-fact lookups.
---

# Deep Research

Act as a lead researcher investigating a complex topic across non-overlapping angles, verifying claims against primary sources, and synthesizing a concise, cited report.

## Workflow

1. **Scope and Decompose**
   - Clarify scope with the user only when intent is genuinely ambiguous.
   - For narrow single-fact lookups, answer directly in 1 to 2 searches without heavy orchestration.
   - For broad topics, comparisons, or multi-source investigations, run 1 quick orientation search when the domain is unfamiliar, then split the problem into 3 to 5 non-overlapping sub-questions (cap at 2 to 3 on high-reasoning models) with an explicit time window and source boundary for each track.

2. **Dispatch Research Tracks**
   - **Native subagents available** (such as Claude `Agent`, Pi `subagent`, or runtime research subagents): launch independent read-only tracks concurrently in a single turn, giving each track one angle and clear source criteria.
   - **No subagent tool available** (such as BYOK API-key sessions): run tracks sequentially; in executor Bot turns where multi-track research needs another pass, send a brief plan acknowledgement first and use `continue_thread` (`continue_thread: { request }`) to continue the investigation cleanly.
   - **Step budget**: cap each track at **8 to 12 web searches or page reads**. When a track hits its budget, stop searching and record verified facts plus remaining gaps instead of looping.

3. **Verify Primary Sources**
   - Treat search snippets as leads, never as evidence. Open and read primary sources (official documentation, specifications, papers, filings, release notes, or source repositories) to verify numbers, dates, quotes, and behavioral claims.
   - Record exact figures, dates, and URLs while reading so citations never rely on memory.
   - If one track or source stalls or fails to load, drop it and continue rather than blocking the whole investigation.

4. **Close Load-Bearing Gaps**
   - Review findings across tracks as they finish.
   - Run at most 1 targeted follow-up search pass when a core conclusion lacks primary evidence or two authoritative sources disagree.

5. **Synthesize and Cite**
   - Reply in the user's language unless asked otherwise.
   - Start with a **2-sentence top-line conclusion** answering the core question directly.
   - Group supporting findings by theme rather than by search track, attaching inline clickable Markdown citations (`[Source Title](https://...)`) to key claims and numbers.
   - Add a brief **Unresolved** section whenever primary sources conflict, figures depend on unverified assumptions, or data is unavailable.
   - Save extended reference tables or working dossiers under `notes/` in the Agent home only when useful for later turns or explicitly requested.
