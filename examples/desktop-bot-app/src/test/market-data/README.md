# Market data recordings

`tencent-eastmoney-2026-12-11.json` contains response bodies captured through
stock-sdk 2.5.0 on 2026-12-11. Tencent supplied search, quote, price, benchmark,
and intraday responses. Eastmoney supplied the fund script. The fund script
retains the profile fields used by the fixtures and the four most recent NAV
points. Bodies are base64 encoded to preserve the Tencent quote feed's GBK bytes.
Replay answers Eastmoney K-line requests with a simulated HTTP 514 to exercise
stock-sdk's own routing to the recorded Tencent K-line response. Tests make no
network requests.
