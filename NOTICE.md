# Third-party notices

The Smart Context sources are licensed under MIT. The bundled context inspector,
dashboard, configuration form, worker, icon and locale files are from
[dsh-context](https://github.com/bowenliang123/dsh-context), version 0.87.1,
commit fa98a621e7aa, by bowenliang123 (Apache-2.0).

The original files under vendor/dsh-context came from the installed distribution.
Smart Context 0.4 modifies only the Worker constructor in lib/index.js.
It launches vendor/fold-worker.js to inherit the DSH runtime's dependency
resolution in an isolated thread. The original inspector client file is unchanged.
Run node scripts/check-inspector.mjs to reverse the substitution in memory
and verify every upstream digest. See vendor/dsh-context/LICENSE for license terms and
vendor/dsh-context.sha256.json for individual file checksums. The parent host
runs both components in one Cordis row under the original inspector config ID.
The generated web.js combines the upstream client and Smart Context's client
by adapting the two registration envelopes at build time. The original source,
Apache-2.0 license and hashes remain under vendor. DSH provides the runtime
peers. No scripts from the embedded package are required.

DSH's native compaction implementation remains in the application. No code
from billion-context or standalone dsh-wire-telemetry is distributed here.
