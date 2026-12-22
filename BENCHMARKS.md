> **TL;DR**: `raw-http` posted the highest median req/s in the first benchmarked scenario on this box — see the single-box caveat below before reading anything into the absolute numbers.

# green-tea Benchmarks

## Environment

- **Date**: 2026-12-22
- **Commit**: f0ab908
- **Node**: v22.23.5
- **OS**: linux
- **CPU**: AMD Ryzen 7 3700X 8-Core Processor (16 cores)
- **RAM**: 64 GB
- **Core-pinned**: no
- **autocannon config**: 100 connections, 10s duration, 5 interleaved rounds, each on a fresh server (1 warmup discarded per round), pipelining 1; servers run as bundled JavaScript on plain node

> **A note on honesty: this is a single-box benchmark.** All frameworks were driven with autocannon over
> loopback on the same machine, sharing the same cores as the server processes they measured. That
> contention overstates absolute throughput for every framework and compresses the differences *between*
> frameworks — do not read the raw req/s numbers as what you would see on separate client/server hardware.
> The honest takeaway is the **ratio** between frameworks in the same table, not any single absolute
> number. Note also that green-tea runs with `security:false` in the cross-framework tables below, purely
> for response-header parity with the other frameworks (none of which set the same security headers by
> default) — the real cost of running green-tea secure-by-default is measured separately in its own
> section further down.

## Cross-framework scenarios

### JSON hello (overhead)

| Framework | req/s (median) | p50 (ms) | p99 (ms) | p999 (ms) | CV | min–max req/s |
| --- | --- | --- | --- | --- | --- | --- |
| raw-http | 46,337 | 2.00 | 3.00 | 4.00 | 0.9% | 45,817–46,911 |
| fastify | 44,074 | 2.00 | 3.00 | 4.00 | 2.0% | 43,014–45,316 |
| green-tea | 35,527 | 2.00 | 4.00 | 5.00 | 1.0% | 35,024–36,071 |
| nestjs-fastify | 32,912 | 2.00 | 4.00 | 6.00 | 1.5% | 32,084–33,358 |
| express | 10,981 | 8.00 | 13.00 | 18.00 | 0.5% | 10,880–11,048 |
| nestjs-express | 9,655 | 9.00 | 14.00 | 16.00 | 0.8% | 9,542–9,791 |

### Route param

| Framework | req/s (median) | p50 (ms) | p99 (ms) | p999 (ms) | CV | min–max req/s |
| --- | --- | --- | --- | --- | --- | --- |
| raw-http | 46,506 | 2.00 | 3.00 | 5.00 | 1.5% | 45,599–47,617 |
| fastify | 43,225 | 2.00 | 4.00 | 4.00 | 1.3% | 42,777–44,391 |
| green-tea | 33,165 | 3.00 | 5.00 | 8.00 | 1.4% | 32,243–33,631 |
| nestjs-fastify | 31,608 | 3.00 | 5.00 | 7.00 | 1.1% | 31,230–32,167 |
| express | 10,587 | 8.00 | 13.00 | 16.00 | 1.4% | 10,355–10,793 |
| nestjs-express | 9,276 | 10.00 | 15.00 | 18.00 | 0.7% | 9,157–9,339 |

### Pipeline (3 steps) (approximation)

| Framework | req/s (median) | p50 (ms) | p99 (ms) | p999 (ms) | CV | min–max req/s |
| --- | --- | --- | --- | --- | --- | --- |
| raw-http | 44,516 | 2.00 | 4.00 | 6.00 | 1.6% | 43,894–46,044 |
| fastify | 41,852 | 2.00 | 3.00 | 5.00 | 1.0% | 41,543–42,605 |
| green-tea | 33,936 | 2.00 | 4.00 | 5.00 | 1.2% | 33,360–34,483 |
| nestjs-fastify | 27,284 | 3.00 | 6.00 | 9.00 | 1.5% | 26,910–28,098 |
| express | 10,760 | 8.00 | 13.00 | 16.00 | 0.8% | 10,659–10,922 |
| nestjs-express | 9,074 | 10.00 | 15.00 | 18.00 | 0.4% | 9,037–9,125 |

### POST JSON + validation

| Framework | req/s (median) | p50 (ms) | p99 (ms) | p999 (ms) | CV | min–max req/s |
| --- | --- | --- | --- | --- | --- | --- |
| raw-http | 34,541 | 2.00 | 5.00 | 9.00 | 1.1% | 34,010–34,959 |
| fastify | 31,063 | 3.00 | 4.00 | 7.00 | 1.6% | 30,228–31,523 |
| green-tea | 26,455 | 3.00 | 6.00 | 7.00 | 1.0% | 26,082–26,840 |
| nestjs-fastify | 23,143 | 4.00 | 7.00 | 10.00 | 0.9% | 22,729–23,263 |
| express | 8,811 | 10.00 | 15.00 | 22.00 | 1.3% | 8,584–8,917 |
| nestjs-express | 7,997 | 12.00 | 19.00 | 27.00 | 2.1% | 7,628–8,110 |

## Step-scaling (green-tea)

| Path | Steps | req/s |
| --- | --- | --- |
| /steps/0 | 0 | 36,112 |
| /steps/3 | 3 | 34,017 |
| /steps/5 | 5 | 33,326 |

Each additional pipeline step costs roughly 557 req/s (-7.7% over 5 steps), on this box.

## green-tea across runtimes

| Scenario | node | deno | bun |
| --- | --- | --- | --- |
| JSON hello (overhead) | 35,068 | 57,229 | 59,341 |
| Route param | 33,337 | 56,589 | 56,874 |
| Pipeline (3 steps) | 33,881 | 58,736 | 56,259 |
| POST JSON + validation | 26,551 | 36,548 | 40,589 |

Same application, same built bundle, same box — only the runtime differs. Read across a row, never against the cross-framework tables above: those measure other frameworks on Node, and nobody ran fastify on Bun here. A runtime that is not installed is absent rather than zero.
## Cost of secure-by-default (green-tea)

| Label | req/s |
| --- | --- |
| security:false (parity) | 35,527 |
| security:true (default) | 33,994 |

The real cost of running secure-by-default (rather than the parity-mode `security:false` used above) is ~4.3% req/s on this box.

> Scope: this micro-bench currently measures the security-**headers** cost only (`security:false` vs
> `security:true` on `/hello`). The incremental cost of `@body` validation and CORS is not separately
> measured yet (deferred) — so this table is narrower than the design spec's 4-point plan.

## Methodology

- **Parity controls**: every framework is configured for the fairest possible comparison —
  security-header parity (matching header sets across frameworks, or green-tea running with
  `security:false` in the cross-framework tables), keep-alive parity, and Express's `etag` and
  `x-powered-by` disabled. The `/validate` scenario always sends a valid body so every framework
  takes its success path and performs equivalent validation work.
- **Pipeline approximation**: scenarios marked `(approximation)` (e.g. the multi-step pipeline route)
  do not have an exact one-to-one equivalent in every framework; the closest reasonable approximation
  is used for each framework and the result should be read as indicative, not as an exact apples-to-apples
  measurement.
- **Serialization parity**: all four frameworks serialize their JSON responses with plain
  `JSON.stringify` in these benchmarks. Fastify's `fast-json-stringify` response serializer is
  deliberately **not** engaged — only its input `schema.body` validation is used — so no framework
  gets a serialization fast path the others lack.
- **Content-type charset asymmetry (disclosed, not controlled)**: green-tea and raw-http send
  `Content-Type: application/json` while Express and Fastify send `application/json; charset=utf-8`.
  This is a minor header-byte asymmetry that is disclosed here rather than normalized away.
- **NestJS runs on an underlying adapter** (Express or Fastify): the `nestjs-express` / `nestjs-fastify`
  rows measure Nest's DI / decorator / routing overhead **on top of** that adapter, so compare each
  against its own base (`express` / `fastify`) rather than against the field. Nest's idiomatic
  `ValidationPipe` / class-validator is **not** used — `/validate` performs the same manual field check
  as every other server (parity). The same parity controls apply: `etag` and `x-powered-by` are disabled
  on the underlying Express instance, and `keepAliveTimeout` is 5000 on both adapters.

<!-- keep-below: hand-written, survives `npm run bench` -->

## What moved between releases

These figures were measured per function and never per version. Every change on the request path
was benchmarked as it landed — the numbers are still in the code, cited below — but no one ran this
file between `26.7` and `26.9`, so nothing added them up. That is the gap this section and
`npm run bench:compare` exist to close.

### The release gate: `26.11.0-rc.2` → rc.3 (`4e9a061`)

Nineteen cases on all three runtimes, run on 2026-12-20 and 2026-12-21. The setup matches the RC.1
gate below. Both trees ran in one sitting on one box, in a `node:22` container pinned to four
cores (`--cpuset-cpus 6,7,14,15`). They shared one `node_modules`, and each round alternated
which side went first. The figures are medians of four rounds. An A/A run on the same setup moved
within ±4.4%. A Δ marked † has overlapping ranges and says nothing:

| Scenario | Node | Deno | Bun |
| --- | --- | --- | --- |
| hello | −0.8% † | +0.6% † | −0.6% † |
| param | +0.5% † | +2.9% † | +0.6% † |
| pipeline (3 steps) | +0.4% † | −1.1% † | −2.5% † |
| steps5 | +0.0% † | +0.6% † | +0.5% † |
| validate (POST) | +0.2% † | +0.4% † | −1.4% † |
| hello + security | −1.0% † | +4.3% † | −0.1% † |
| hello + cors predicate | +0.2% † | −0.5% † | −0.3% † |
| preflight + cors predicate | −1.1% † | +3.0% † | +0.1% † |
| param, 50 routes | −0.3% † | +0.3% † | −0.7% † |
| param, 200 routes | +2.3% † | +2.5% † | −2.1% † |
| json 8KB uncompressed | +3.3% † | −0.4% † | −0.1% † |
| hello + compression | +0.6% † | −0.6% † | −0.1% † |
| json 8KB + compression, identity | −2.0% † | +2.7% † | +0.5% † |
| json 8KB + gzip | −0.1% † | −0.3% † | −1.1% † |
| json 8KB + br | −0.1% † | +0.5% † | −0.1% † |
| static 2KB file | +2.2% † | +0.4% † | +0.3% † |
| sse 100 events | +4.1% † | −0.0% † | +0.3% † |
| mesh rpc (1 remote step) | −2.1% † | −6.8% | +0.4% † |
| sse 100 events + gzip | +0.1% † | +0.5% † | −0.1% † |

This release moved nothing outside the noise, apart from one case. That case is mesh on Deno.

- **`mesh rpc` on Deno is −5.7%**, measured again over ten rounds. The four-round figure above
  was −6.8%. The regression came in with `51a21af` and measured −9% then. #140 brought it down to
  this figure, and this run confirms the fix has held. The rest of the drop is not yet attributed.
  Mesh is `@experimental`, so it does not block the release. Node and Bun are flat on the same
  case.
- **Boot** (`createApp()` to the first answered request, ten rounds) is flat. Every Δ overlaps;
  the largest is +4.9% on Deno's 30 providers × 0 ms, which is 0.7 ms.
- **Streaming** is flat. Events per second moved +1.3% on Node and +1.7% on Deno. Held memory moved
  +1.4% per idle connection on Deno, which is about 1 KB, and the ranges do not overlap, so it is
  recorded here. rc.2 on Bun never sends the head of an idle stream (#127), so Bun was measured
  head against head. That run gave the noise floor for the paused-client rows, which is wide.

#### Our harness misread Fastify, and the cross-framework tables were wrong until this run

The tables at the top of this file come from `npm run bench`. Until this run, it started every
Node server with `node --import tsx bench/servers/<name>.ts` and measured the frameworks one after
another. Each framework's whole result came from one boot. The rc.3 run then showed Fastify at
**106%** of raw `http`. In October it had shown 77% on the same box.

A Fastify upgrade did not cause it. Fastify `5.11.3` and `5.12.8`, run as plain JavaScript and
interleaved, measured within noise of each other, at 93–95% of raw `http`. The cause was `tsx`.
Under it, Fastify booted into one of two modes: about 34k req/s or about 44k req/s, with nothing
in between. On a given boot, every scenario landed in the same mode. Pinning the server and the
load generator to one CCX or to two different ones did not change this. `tsx` also cost raw
`http` about 10%. Bundled with esbuild and run on plain `node`, Fastify booted into the fast
mode 13 times out of 13. green-tea moved little in either setup, which is why the problem hid for
so long. Only the comparison was distorted.

`bench/run.ts` now bundles every Node server to JavaScript and runs it with plain `node`. Each
round boots every framework fresh and measures each scenario once, and the order alternates
between rounds. The table below gives each framework as a share of raw `http`. The first two
columns are the old harness and the last two are the new one:

| Scenario | green-tea, RC.1 (tsx) | fastify, RC.1 (tsx) | green-tea, now | fastify, now |
| --- | --- | --- | --- | --- |
| JSON hello | 79.2% | 77.4% | 76.4% | 93.0% |
| Route param | 73.4% | 75.8% | 71.8% | 92.7% |
| Pipeline (3 steps) | 72.0% | 76.2% | 68.9% | 93.2% |
| POST JSON + validation | 70.1% | 81.1% | 74.5% | 88.0% |

green-tea is at **74% to 85% of Fastify**, depending on the scenario. Two claims in the RC.1
section below were artefacts of the old harness, and are withdrawn: that green-tea was ahead of
Fastify on `hello`, and that Fastify got faster at validation. The release-gate tables in this
file are not affected. `bench/compare.ts` still runs under `tsx`, but it compares green-tea with
green-tea on the same harness, and the A/A runs bound its noise.

#### Two step costs, one of them the bench's own

Step routes stayed the furthest behind raw `http` after the harness fix. A CPU profile of `/steps/0`
against `/steps/5` put about 2.6 µs of extra work on each request. About 1.8 µs of that was in the
bench server's own steps. They were built by a factory that returned `{ [`s${n}`]: n }`, which
builds the key on every request and sends five shapes through one object-literal site. V8 handles
that megamorphically. An app writes its steps with literal keys, and the bench servers now do too.
`scale-green-tea.ts` keeps its factory, because it builds 100 steps to measure how the cost grows
with depth.

The other 0.8 µs belonged to green-tea. The step runner awaited every step's result, so even a
step that returned its object directly paid a microtask. It now awaits only a result that is
awaitable. Measured over the same A/B harness, with literal-key steps on both sides, four rounds,
and an A/A run on this setup that moves within ±4.4% (every Δ overlaps):

| Scenario | Node | Deno | Bun |
| --- | --- | --- | --- |
| hello | −1.7% † | −1.1% † | −0.4% † |
| param | −0.1% † | −3.3% † | −0.9% † |
| pipeline (3 steps) | +2.1% † | +2.1% † | +3.3% † |
| steps5 | +1.7% † | +5.5% † | +1.4% † |
| validate (POST) | +1.2% † | −0.6% † | −0.1% † |

No single row clears the noise. Together they show a pattern: the step routes rose on every
runtime, and the routes without steps did not move. Taken together, the two changes moved the
cross-framework run as follows. Each figure is a share of raw `http`, measured on the same box with
the fixed harness:

| Scenario | green-tea, `67d2d49` | green-tea, `f0ab908` | fastify, `f0ab908` |
| --- | --- | --- | --- |
| JSON hello | 76.4% | 76.7% | 95.1% |
| Route param | 71.8% | 71.3% | 92.9% |
| Pipeline (3 steps) | 68.9% | **76.2%** | 94.0% |
| POST JSON + validation | 74.5% | 76.6% | 89.9% |

Five steps now cost 7.7% of a request, down from 16.6%. A pipeline costs about what a plain route
does. green-tea is at **77% to 85% of Fastify** and 5% to 24% ahead of NestJS on Fastify.

### The release gate: `26.9.0-beta.2` → RC.1 (`4566f31`)

Fifteen cases on all three runtimes this time, because the previous gate measured Node alone and
Deno was the runtime that drifted. Both trees ran on one box in one sitting. Each round alternated
which side went first, and both sides shared one `node_modules`. The runs used a `node:22` container
pinned to four cores (`--cpuset-cpus 6,7,14,15`), so the absolute numbers are not comparable with
the gates below. Only the Δ carries over. Medians of four rounds; an A/A run on the same setup moves
within ±4%. A Δ marked † has overlapping ranges and says nothing:

| Scenario | Node | Deno | Bun |
| --- | --- | --- | --- |
| hello | +15.0% | −4.1% † | −0.6% † |
| param | +7.7% | −8.2% | −4.3% |
| pipeline (3 steps) | +14.2% | −3.4% † | −2.9% † |
| steps5 | +13.6% | −3.4% | −2.8% † |
| validate (POST) | −2.5% † | −6.1% | −2.3% |
| hello + security | +12.6% | −5.7% | −1.9% † |
| hello + cors predicate | +14.8% | −3.7% † | −2.5% † |
| preflight + cors predicate | −3.2% | −7.5% | −0.9% |
| param, 50 routes | +14.4% | −5.2% | +0.8% † |
| param, 200 routes | **+21.4%** | **+13.9%** | **+23.6%** |
| json 8KB uncompressed | +1.6% | −2.4% † | −0.9% † |

Node got faster almost everywhere. The Node path stopped doing per-request work it did not need,
and the radix router replaced a matcher that walked past every candidate. Bun is flat apart from
`param`. Deno lost 3% to 8% on the small cases. These figures are the remainder after the changes
below:

- **The router is about 5% of it, and it was accepted on purpose.** The radix index costs Deno
  roughly 5% on a parameterised route in a small table, and it is the reason every runtime gains
  14% to 24% at two hundred routes. The router's gate allowed up to +5% at ten routes, and this cost
  is within it.
- **Two added features cost Deno more than they had to, and both were fixed before this run.** The
  health probes made `app.fetch` await the boot on every request, which cost 6% on Deno. Cookie
  support had also added per-request work to the fetch adapter. Both fixes are in this tree.
- **`ctx.ip` resolution became lazy.** The first attempt at it used getters on an object literal.
  V8 and JavaScriptCore both treat that as a slow object, and it cost Node and Deno 15% to 24%. The
  getters moved onto a class prototype before the change merged, and the merged version measures
  flat.
- **What remains on Deno is not pinned to a single change.** It is the per-request work that came
  with this release's features, such as cookies, ETags and the reserved mesh route, spread thinly
  enough that no one removal recovers it.

#### Compression is new, so there is no `beta.2` number to compare it with

`26.9.0-beta.2` has no compression. On these rows the base side served the same 8 KB body
uncompressed, so the Δ is what turning compression on costs rather than a regression:

| Scenario | Node | Deno | Bun |
| --- | --- | --- | --- |
| hello + compression | +4.9% † | −2.2% † | −3.5% |
| json 8KB + compression, identity | −5.3% | −10.7% | −5.0% |
| json 8KB + gzip | −36.3% | −59.3% | −42.4% |
| json 8KB + br | −51.4% | −75.5% | −39.9% |

A body under the threshold costs nothing measurable, because no `Vary` is set on it any more.
Before that change, Deno lost 25% on `hello + compression`. An identity response above the
threshold still carries `Vary: Accept-Encoding`, as RFC 9110 requires. That header costs Deno about
10% of a small request and Bun about 3%. Encoding 8 KB on every request is the price of the smaller
response. These are loopback numbers, so the bandwidth the encoding saves does not appear in them.

#### Against the field

> **Withdrawn (2026-12-21).** The Fastify figures in this subsection were taken under `tsx`, which
> put Fastify in a slow mode on most boots. See the rc.3 gate above for the corrected comparison.

The cross-framework tables above were regenerated on the same box as September's, and that run was
unpinned like September's. This box measured faster across the board this time: `raw-http` rose 10%
to 16%. So the ratio to `raw-http` is the honest comparison, not the req/s:

| Scenario | green-tea, Sep | green-tea, now | fastify, Sep | fastify, now |
| --- | --- | --- | --- | --- |
| JSON hello | 71.5% | **79.2%** | 77.3% | 77.4% |
| Route param | 68.7% | **73.4%** | 75.9% | 75.8% |
| Pipeline (3 steps) | 67.3% | **72.0%** | 78.8% | 76.2% |
| POST JSON + validation | 69.2% | 70.1% | 64.3% | **81.1%** |

The previous gate described a shape: green-tea behind Fastify on `hello`, `param` and `pipeline`,
and ahead of it on `validate`. That shape has now flipped at both ends. On `hello`, green-tea is
ahead of Fastify on this box, by 2.3%. The gap on `param` and `pipeline` narrowed from 7-15% to
3-6%. On `validate`, green-tea's own ratio barely moved. Fastify's rose 17 points between `5.11.0`
and `5.12.7`, the version the lockfile now pins, and this file has not looked into which Fastify
change did it. green-tea did not get slower at validation; Fastify got faster.

### The release gate: `26.9.0-beta.1` → `26.9.0-beta.2`

Ten cases, both trees on one box in one sitting, alternating which side ran first each round, sharing
one `node_modules` — the two revisions differ by a version string and nothing else in `package.json`,
so the only thing that moved between the sides is green-tea. Medians of three rounds:

| Scenario | 26.9.0-beta.1 | 26.9.0-beta.2 | Δ | |
| --- | --- | --- | --- | --- |
| hello | 90,615 | 89,853 | −0.8% | overlaps |
| param | 86,956 | 87,572 | +0.7% | overlaps |
| pipeline (3 steps) | 80,061 | 81,504 | +1.8% | overlaps |
| steps5 | 75,436 | 75,238 | −0.3% | overlaps |
| validate (POST) | 70,240 | 73,568 | +4.7% | overlaps |
| hello + security | 83,738 | 84,890 | +1.4% | overlaps |
| hello + cors predicate | 82,237 | 82,528 | +0.4% | overlaps |
| preflight + cors predicate | 111,223 | 114,220 | +2.7% | overlaps |
| param, 50 routes | 83,505 | 87,078 | +4.3% | **flagged** |
| param, 200 routes | 73,289 | 73,335 | +0.1% | overlaps |

Nine rows overlap and therefore say nothing, which is the result this gate exists to produce. The
release is a breaking one — `Plugin` became `{ name, mount }`, `serveDeno()` and `serveBun()` became
async, `@Provider({ export: true })` stopped being a thing a teapot can do, and an `HttpError` is now
recognised by a brand rather than by `instanceof` — but all of that is boot-time or error-path work.
None of it sits on the per-request path these cases walk, and the table agrees.

The tenth row is why "flagged" is not a synonym for "found something". `param, 50 routes` came out
+4.3% with separated ranges, in green-tea's favour, and it did not survive being asked twice: re-run
alone at seven rounds it is **+0.5% and overlapping**, with both sides swinging between 80,794 and
88,259 req/s. The reason to doubt it before re-running was that it had no mechanism — the matcher
work that could produce it would have to show at 200 routes too, and that row had already said
+0.1%. Treat a flagged row as an instruction to measure again, whichever direction it points; a win
nobody can explain is a measurement problem more often than it is a win.

The cross-framework tables above moved to a quiet box for this release, which is why their absolute
numbers are roughly a third of the previous run's: an idle 2019 desktop Ryzen against a laptop M4
Max. Two attempts on that laptop were discarded first, and the reason is worth recording. Each
framework's delta against its own previous number tracked its position in the run order rather than
anything in its code — the one measured second lost 7%, the ones measured last gained — while a
browser and the window server held around 60% of the machine throughout. That run would have read
as green-tea overtaking Fastify, which is the most flattering available reading of a broken
measurement and exactly the kind this file exists to refuse. The gate table above survives the same
contention, because both sides pay it and the order alternates; an absolute cross-framework number
does not.

What survived the move is the shape, and that is the part worth trusting. On both machines green-tea
is behind Fastify on `hello`, `param` and `pipeline` and ahead of it on `validate`, and roughly
2.8× ahead of Express throughout. The *size* of the gap did not survive: against Fastify it is
2-8% on the M4 and 7-15% here. A percentage quoted without the hardware it was measured on is not a
fact about the framework.

### The release gate: `26.8.0-beta.1` → `26.9.0-beta.1`

Both trees measured on one box in one sitting, alternating which side ran first each round, sharing
one `node_modules` and one byte-identical server file. Medians of five rounds:

| Scenario | 26.8.0-beta.1 | 26.9.0-beta.1 | Δ |
| --- | --- | --- | --- |
| hello | 91,343 | 90,371 | −1.1% |
| param | 88,113 | 87,921 | −0.2% |
| pipeline (3 steps) | 80,934 | 80,893 | −0.1% |
| validate (POST) | 72,340 | 72,241 | −0.1% |
| hello + security | 85,967 | 86,426 | +0.5% |
| hello + cors predicate | 82,609 | 83,401 | +1.0% |
| preflight + cors predicate | 112,055 | 115,069 | **+2.7%** |

Every row but the last overlaps between the two sides and is noise. The preflight row does not: the
new tree wins all three rounds, which is where a `cors.origins` predicate stopped being evaluated
three times per request.

That change is a call count, not a rate, and the benchmark's predicate is a `Set` lookup — so the
saving is invisible in req/s here and would be two or three network round trips in the lookup the
option exists for:

| | per cross-origin GET | per preflight |
| --- | --- | --- |
| 26.8.0-beta.1 | 2 | 3 |
| 26.9.0-beta.1 | **1** | **1** |

### Against `26.7`, and why it is not a regression

The table this file carried until today was measured at `fe1831a`, before `26.8.0-beta.1`
shipped. Re-running
that tree today, under the same toolchain and dependencies, gives 94,403 req/s on `hello` and
93,361 on `param` against 89,527 and 85,839 for the current tree — roughly −5% and −8%. Against
`fastify` as a control, which moved +1.2% to +1.8% across the same scenarios, green-tea's ratio to
it fell 6.6% to 11.7%.

**That number is real and it is not a regression, because it is not the same program.** July matched
routes by splitting the path and comparing segments, returning on the first hit, in one flat file.
It had no route constraints, no specificity ranking, no per-request correlation, no lifecycle
stream, and one adapter. It was fast the way something is fast before it does anything.

What the interval bought, in the order it costs: a runtime-neutral request and response boundary,
which is what serves Deno, Bun and workerd from one core rather than one adapter; constraint and
specificity matching; a correlated event stream; and per-request identity.

The first of those is now measurable, because the runtimes table above did not exist either. The
same boundary that costs on Node is what puts the same application on Deno at 153,408 req/s and Bun
at 131,674 against Node's 90,976 — and above the 119,357 that Node's own `http` module manages with
no framework at all. Whether the trade is worth it is the reader's call. This file's job is to say
what it cost and what it bought.

### Figures recorded when each change landed

Measured at the time, in the code, against a microbenchmark rather than this harness:

| Where | Finding |
| --- | --- |
| `src/http/core.ts:63` | a per-request derivation that reached **45% of a whole request** before it was fixed |
| `src/http/core.ts:89` | six request-id generators compared; `crypto.randomUUID` at 76 ns was the fastest cross-runtime option, and the only alternatives that beat it are Node-only |
| `src/http/core.ts:229` | wrapping `dispatch` in a second async frame: 0.43 µs per request |
| `src/bus.ts:173` | spreading request identity into an event payload: ~197 ns on a two-step pipeline |
| `src/pipeline.ts:58` | one timestamp per step boundary instead of two: 25.2 ns against 45.3 ns per step |
| `src/http/headers.ts:30` | 146.4 ns against 55.9 ns for the same header answer |
| `src/http/body.ts:39` | 250 ns per request for a closure and the error context it captured |
| `src/http/router.ts:232` | per-segment decoding on a path nobody decodes: 95.8 ns for `/hello`, 342.7 ns for six segments |

**These do not add up to the release delta, and cannot.** They cite different baselines — 4.4 µs,
4.5 µs, 10.19 µs — because each was taken against whatever a request cost on the day. A dozen
findings in nanoseconds against inconsistent references is a discussion, not a total. A version-level
number measured against a fixed baseline is what was missing, not rigour.

### What is still unattributed

Three candidates for the `26.7` → `26.9` interval were measured and none of them account for it:

- **`crypto.randomUUID` per request** — removing it entirely lands within noise on every scenario,
  and one row moves the wrong way. At 76 ns against a ~11 µs request it is ~0.7%, below what a load
  test at this CV can resolve.
- **Specificity ranking in the matcher** — replacing it with July's first-match-wins is noise on all
  four rows at this route-table size.
- **The bundle versus the TypeScript source** — every row overlaps, so the form the table loads does
  not explain it either.

No single culprit was found. The remaining candidates are the neutral request and response objects
and the several small per-request allocations around them, which is a shape that resists a single
measurement.

## What this file does not measure

- **Route-table width was invisible until `26.9`.** Every matcher cost scales with how many
  candidates a request walks past, and the cross-framework tables use six routes — so any matcher
  change measures as noise there regardless of its size. `npm run bench:compare` carries 50- and
  200-route cases for this reason. Settling route ranking when the table is built rather than per
  request is worth nothing at six routes, +3.4% at fifty, and **+12% to +14.9% at two hundred**,
  across twelve rounds without a crossing sample.
- **Boot time is absent from these tables.** Independent providers began booting concurrently in
  `26.9`: three providers with no edges and 200 ms of work each went from 616 ms to 210 ms. No table
  here shows it; `npm run bench:boot` (base against head, like `bench:compare`) measures
  `createApp()` to the first answered request with 3, 10 and 30 independent providers of 50 ms,
  and 30 of 0 ms for the framework's own boot cost.
- **Streaming is absent from these tables.** Every scenario here is a buffered response.
  `bench:compare` has finite SSE cases as req/s; `npm run bench:stream` measures events/s down one
  connection, memory per held idle connection, and what a client that stops reading costs the server
  (events produced, RSS growth). Not covered by either: ndjson, gzip streams beyond req/s, WebSocket.
- **The cross-framework tables are Node-only**, and they load green-tea from `src/` through `tsx`
  while the other frameworks load their published JavaScript. Measured today, that difference is
  within noise — but it is a difference, and the runtimes table above avoids it by loading the built
  bundle on all three.
- **The runtimes table compares each runtime's HTTP server, not its JavaScript engine.** `Deno.serve`
  and `Bun.serve` are native stacks; Node's `http` is JavaScript. "green-tea on this runtime" is the
  claim, and it is the one an application actually experiences.
