# Warden force-audit drift backport

Status: active local backport for the exact `@ontrails/warden` `0.2.4` pin.

Dispatch Next carries the Warden drift fix from [`outfitter-dev/trails` PR #1070](https://github.com/outfitter-dev/trails/pull/1070), head commit `e0f11aad0f9f2f08c24b60966d3d7f9d6c02e40c`. The upstream change verifies the full committed artifact hash first, then removes force-audit metadata only for the live contract comparison. A forced compile can therefore retain its audit history without making an otherwise unchanged contract stale. Genuine contract drift remains stale, and artifact corruption remains blocked.

The patch was prepared and committed with Bun's package patch workflow:

```sh
bun patch @ontrails/warden@0.2.4
# Apply the upstream packages/warden/src/drift.ts change in node_modules.
bun patch --commit node_modules/@ontrails/warden
```

The resulting patch is registered under `patchedDependencies`; the package version remains exactly `0.2.4`. Consumer regression coverage lives in `__tests__/warden-force-audit.test.ts` and exercises only public Warden and Topography APIs against temporary root locks. The test copies the real generated force history from Dispatch Next's installed-root `trails.lock`, while the fixture contract and writes remain isolated from that generated artifact.

Remove the patch only after a published Warden release containing PR #1070 is available, Dispatch Next pins that release with the Trails package family in lockstep, and the same consumer regression test passes against the unpatched install. Publication alone is not sufficient qualification.
