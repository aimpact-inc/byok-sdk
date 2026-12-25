## Limits on the answer of a poll

A device ends a `GET /byok/events` that takes more than 120 seconds, from the request to the last byte of its answer, or whose answer is over 64 MiB. It then connects again and polls from its last acknowledged message.

- **Host steps:** Keep `longPollHoldMs` (`createByokServer`, `createByokCloud`) at or below 90 seconds. The default, 50 seconds, needs no change. Keep a full page under 64 MiB: a page has up to `eventsPageLimit` messages, 50 by default, so this holds when the average message is under 1.3 MiB. A Host that sends longer offers lowers `eventsPageLimit`.
