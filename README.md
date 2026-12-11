# Token Radar — pre-token protocol value board

Entry for make.fun competition [token-radar-01](https://make.fun/c/token-radar-01).

Board of 200 pre-token protocols ranked by implied value (TVL x size-curve x token odds),
plus three differentiators: an interactive budget-allocation panel (net EV per row), an
"Easiest wins" lane sorted by EV per hour, and a per-protocol farm-plan calendar
(Day 1 / Week 1 / Month 1).

- `main.ts` + `lib/model.ts` — deterministic board builder (Node 22, stdlib only)
- `dashboard/` — static, no-network dashboard (<64 KB source)
- Run: `MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>`

![make.fun](https://make.fun/badge/token-radar-01.svg)
![entry](https://make.fun/badge/venia-sari.svg)
![competition](https://make.fun/badge/token-radar-01-pot.svg)

MIT licensed.
