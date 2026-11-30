# Week-1 mesh regression: `46e0bc9` → `20f5094` (#95–#98), and the #97 fix

Regression A/B for the "Mesh: resilience" week (#112–#115) before the board marks it done.

## Method

- **Host and container:** jarvis, `docker run --rm --cpuset-cpus 6,7,14,15 --user 1000:1000 node:22`
  (`sha256:7c400d78…`), Deno 2.9.8 and Bun 1.4.4 binaries mounted into the same image.
- **Trees:** `git archive` of each revision, sharing one `npm ci`. `package.json` is identical across them.
- **Harness:** `bench/compare.ts` with the `mesh rpc (1 remote step)` case added in this branch (a teapot
  in the server process exports one step; `/mesh` on the teacup needs it), overlaid on every tree.
- Node 3 × 10 s, Deno and Bun 3 × 5 s, 100 connections. Mesh-only reruns 5 rounds.

## Full suite, base `46e0bc9` vs `develop` `20f5094`

Every request-path case is within noise on all three runtimes (Node −2.1% … +1.5%; Deno −3.2% … +5.7%;
Bun −3.4% … +8.3%, all overlapping except Bun steps5 −2.6% and br −1.6%, the second-measured-side bias
seen before on jarvis; the week did not touch the request path). The mesh case did not hold:

| Runtime | mesh rpc | |
|---|---|---|
| Node | 17,298 → 16,546 (−4.3%) | separated; A/A −1.2% |
| Deno | 24,789 → 23,221 (−6.3%) | separated |
| Bun | 31,605 → 30,757 (−2.7%) | separated |

## Bisect (Node, 5 × 10 s, mesh only)

| Step | Δ |
|---|---|
| base → #95 | −0.7% overlaps |
| #95 → #96 | +0.2% overlaps |
| **#96 → #97** | **−4.2% separated** |
| #97 → #98 | +0.6% overlaps |

Locally, #97 with `src/mesh/link.ts` swapped back to #96 measured −0.5%; with `teapot.ts` or
`bus.ts` swapped back, still −2.8% / −2.4%. The cost was a closure and a `performance.now()` per call in
`sendRpc` to build an event payload. Hoisting the observer object and guarding only the emit did not
help (develop vs that first attempt: +0.2%).

## After the fix (base `46e0bc9` vs this branch, mesh only)

| Runtime | Rounds | mesh rpc |
|---|---|---|
| Node | 5 × 10 s | 16,985 → 17,082 (+0.6%) overlaps |
| Deno | 5 × 5 s | 24,520 → 24,181 (−1.4%) overlaps |
| Bun | 5 × 5 s | 31,138 → 30,955 (−0.6%) overlaps |

**Not measured:** mesh RPC with a `mesh:rpc` listener attached (the metrics-plugin case: it pays one
`performance.now()` pair and one payload per call by design); route proxying over the mesh; WebSocket.
