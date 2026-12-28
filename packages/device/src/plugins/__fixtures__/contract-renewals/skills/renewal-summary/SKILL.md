---
name: renewal-summary
description: Summarize contracts due for renewal, soonest first, with what each one needs.
---

# Renewal summary

1. Call `renewals_due` with the number of days asked for, from 1 to 90. Use 30 when no window is given.
2. List each contract by its reference with the days left, soonest first.
3. Say which contracts are due within 7 days and need a decision this week.
4. When no contract is due, say so in one sentence and name the window you checked.
