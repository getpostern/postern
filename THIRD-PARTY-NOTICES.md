# Third-party notices

Postern itself is licensed under the **Apache License, Version 2.0** — the full
text is in [`LICENSE`](LICENSE). This file covers everything Postern *redistributes* that somebody
else wrote: the vendored font binaries, and the npm packages that ride along in the published Docker
image, in the npm package and in the built Console bundle.

It also records the database programs that the npm package brings in as dependencies, with what they bundle and their licences. Postern does not redistribute those; [Database programs](#database-programs--the-npm-install-only) says why.

Nothing here overrides or is overridden by `LICENSE`. Each component below stays under its own terms.

## What is actually redistributed

Four artefacts leave this repository, and they carry different third-party payloads:

| artefact | third-party content |
|---|---|
| the git repository | the six `.woff2` font binaries (committed); no vendored npm code — only `package-lock.json` references |
| the Docker image | the fonts, the **53**-package production npm tree (with seven packages compiled into one of them, see below), the built Console bundle, and this file |
| the npm package | the fonts, the **54**-package production npm tree bundled in its own `node_modules` (the image's 53, and `pg-cloudflare`), the built Console bundle, and this file. Its `dist/` is Postern's own code. It holds none of the database programs: npm fetches the one for the machine (below) |
| `apps/web/dist` (the Console bundle) | the fonts, plus **6** MIT packages compiled into the JS |

Build-time tooling (TypeScript, Vite, ESLint, Vitest and their trees) is **not** redistributed: the runner stage installs with `npm ci --omit=dev --omit=optional`, so none of it exists in the image, and neither do the database programs of the npm install. It is surveyed below anyway, because it is resolved from the lockfile a reader of this repository will install.

## Fonts (vendored binaries)

Six `.woff2` cuts of three families live in `apps/web/public/fonts/` and are served from Postern's
own origin — the Console makes zero third-party requests. All three families are under the
**SIL Open Font License, Version 1.1**, and the verbatim upstream licence text for each ships beside
the binaries:

| family | version | licence text | copyright |
|---|---|---|---|
| Cormorant Garamond | 4.001 | [`apps/web/public/fonts/OFL-Cormorant-Garamond.txt`](apps/web/public/fonts/OFL-Cormorant-Garamond.txt) | Copyright 2015 the Cormorant Project Authors (github.com/CatharsisFonts/Cormorant) |
| EB Garamond | 1.003 | [`apps/web/public/fonts/OFL-EB-Garamond.txt`](apps/web/public/fonts/OFL-EB-Garamond.txt) | Copyright 2017 The EB Garamond Project Authors (github.com/octaviopardo/EBGaramond12) |
| Courier Prime | 3.018 | [`apps/web/public/fonts/OFL-Courier-Prime.txt`](apps/web/public/fonts/OFL-Courier-Prime.txt) | Copyright 2015 The Courier Prime Project Authors (github.com/quoteunquoteapps/CourierPrime) |

Each licence file was fetched verbatim on 2026-07-28 from that family's directory in the upstream
Google Fonts repository (`https://raw.githubusercontent.com/google/fonts/main/ofl/<family>/OFL.txt`)
and committed unmodified — not transcribed, not summarised. Versions are the `name` table version
string read out of the vendored binaries themselves, so they describe *these* files rather than
whatever is upstream today. `apps/web/public/fonts/README.md` carries the per-file breakdown and the
sha256 of each binary.

**OFL obligations, and how they are met.** The licence permits redistribution — bundled with software
and sold — provided the fonts are not sold on their own, the copyright and licence notices travel
with them (the three files above), and no Reserved Font Name is used on a modified version. Postern
redistributes the cuts unmodified under their original names and sells no font, so the only live
obligation is the notice, which is satisfied by shipping the texts alongside the binaries and linking
them here. Note the binaries are subset/converted builds whose `name` table carries no embedded
licence field — which is precisely why the standalone texts are required.

## npm packages

Every dependency was surveyed on 2026-12-26, from the installed tree and from the packed npm package. Reproduce with:

```
npm ls --omit=dev --omit=optional --all --parseable      # 54 paths: the packages bundled in the npm package
```

then read the `license` field of each resolved `package.json`.

### Production tree — bundled in the npm package (54 packages), and in the Docker image (53)

The npm package bundles all 54 in its own `node_modules`. The image installs with `--omit=optional`, which leaves out `pg-cloudflare` (MIT), an optional package that Node never loads: so the image holds 53, and 43 of them are MIT. The table counts the 54.

| licence | count |
|---|---|
| MIT | 44 |
| Apache-2.0 | 4 (`@modelcontextprotocol/server`, `@modelcontextprotocol/core`, `@modelcontextprotocol/node`, `@opentelemetry/api`) |
| ISC | 3 |
| MPL-2.0 | 1 (`ical.js`) |
| BlueOak-1.0.0 | 1 (`sax`) |
| MIT OR EUPL-1.1+ | 1 (`@zone-eu/mailsplit`, taken under MIT) |

The tree was 134 packages until the MCP adapter moved from `@modelcontextprotocol/sdk` 1.x to `@modelcontextprotocol/server` 2.x and `@modelcontextprotocol/node` 2.x (2026-12-20). The 1.x package and its own tree (85 packages, among them `express`, `cors`, `jose` and `ajv`) are now development dependencies only: the 1.x client is kept to prove that clients of older protocol revisions still work.

The tree grew by one on 2026-12-26: `pg-copy-streams` 7.0.0 (MIT, no dependencies of its own), through which Postern's backup reads and writes the database.

Every one of the 54 carries its licence text in its own folder, except three that ship none: `pg-copy-streams`, `pg-types` and `pgpass`. Their texts are [below](#three-bundled-packages-that-ship-no-licence-file).

### Code compiled into `@modelcontextprotocol/server` — ships in the image, inside that package's files

The MCP server package (2.6.0) compiles seven other packages into its own `dist` files instead of depending on them. They are not entries in the tree above, their licence files are not in the image's `node_modules`, and the server package's own `LICENSE` does not carry their notices. So their notices are here, verbatim from each package's published tarball, and the `Dockerfile` copies this file into the image beside that code. The list was read from the `//#region` source paths in the package's `dist/*.mjs` files; read it again whenever the server package's version changes.

| package | version | licence | copyright, as its licence file states it |
|---|---|---|---|
| `ajv` | 8.18.0 | MIT | Copyright (c) 2015-2021 Evgeny Poberezkin |
| `ajv-formats` | 3.0.1 | MIT | Copyright (c) 2020 Evgeny Poberezkin |
| `fast-deep-equal` | 3.1.3 | MIT | Copyright (c) 2017 Evgeny Poberezkin |
| `json-schema-traverse` | 1.0.0 | MIT | Copyright (c) 2017 Evgeny Poberezkin |
| `content-type` | 1.0.5 | MIT | Copyright (c) 2015 Douglas Christopher Wilson |
| `fast-uri` | 3.1.9 | BSD-3-Clause | Copyright (c) 2011-2021, Gary Court; Copyright (c) 2021-present The Fastify team |
| `@cfworker/json-schema` | 4.1.1 | MIT | The published package ships no licence file. Its `package.json` declares MIT and names Jeremy Danyow as the author; the project is https://github.com/cfworker/cfworker. The MIT terms are the ones in the texts below. |

The licence texts follow, each exactly as its package publishes it.

#### `ajv` 8.18.0

```text
The MIT License (MIT)

Copyright (c) 2015-2021 Evgeny Poberezkin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

#### `ajv-formats` 3.0.1

```text
MIT License

Copyright (c) 2020 Evgeny Poberezkin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

#### `fast-deep-equal` 3.1.3

```text
MIT License

Copyright (c) 2017 Evgeny Poberezkin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

#### `json-schema-traverse` 1.0.0

```text
MIT License

Copyright (c) 2017 Evgeny Poberezkin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

#### `content-type` 1.0.5

```text
(The MIT License)

Copyright (c) 2015 Douglas Christopher Wilson

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

#### `fast-uri` 3.1.9

```text
Copyright (c) 2011-2021, Gary Court until https://github.com/garycourt/uri-js/commit/a1acf730b4bba3f1097c9f52e7d9d3aba8cdcaae
Copyright (c) 2021-present The Fastify team <https://github.com/fastify/fastify#team>
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:
    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright
      notice, this list of conditions and the following disclaimer in the
      documentation and/or other materials provided with the distribution.
    * The names of any contributors may not be used to endorse or promote
      products derived from this software without specific prior written
      permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDERS AND CONTRIBUTORS BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

                                  *   *   *

The complete list of contributors can be found at:
- https://github.com/garycourt/uri-js/graphs/contributors
```

### Three bundled packages that ship no licence file

`pg-copy-streams` 7.0.0, `pg-types` 2.2.0 and `pgpass` 1.0.5 are MIT, and all three ship in the image and in the npm package. None of them has a licence file: each one's licence text is in its `README.md`, which ships beside its code. `pg-copy-streams` also carries a modified copy of the package `obuf` as its file `obuf.js`, as its `README.md` says, with no notice of its own. So the four notices are here, verbatim: the first three from the `README.md` in each published tarball, the fourth from the `LICENSE` file of `obuf`'s own published tarball (1.1.2, the version that `pg-copy-streams` 6 depended on).

#### `pg-copy-streams` 7.0.0, from its `README.md`

```text
The MIT License (MIT)

Copyright (c) 2013 Brian M. Carlson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

#### `obuf` 1.1.2, inside `pg-copy-streams` as `obuf.js`

```text
Copyright Fedor Indutny, 2015.

Permission is hereby granted, free of charge, to any person obtaining a
copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the
following conditions:

The above copyright notice and this permission notice shall be included
in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
USE OR OTHER DEALINGS IN THE SOFTWARE.
```

#### `pg-types` 2.2.0, from its `README.md`

```text
The MIT License (MIT)

Copyright (c) 2014 Brian M. Carlson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

#### `pgpass` 1.0.5, from its `README.md`

```text
Copyright (c) 2013-2016 Hannes Hörl

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

### Console bundle — compiled into `apps/web/dist` (6 packages, all MIT)

`react`, `react-dom`, `scheduler`, `react-router`, `@tanstack/react-query`, `@tanstack/query-core`.

Read from the source maps of a production build (`npx vite build --sourcemap`). The other packages the
Console installs leave no code in the bundle: `react-router-dom` only re-exports `react-router`.

### Development tree — resolved from the lockfile, not redistributed

The two lockfiles hold 502 distinct packages, counted as name and version, including the builds of the
tooling for other operating systems and the four database packages below. Besides MIT and ISC, the licences seen are Apache-2.0 (24),
MPL-2.0 (13), BSD-2-Clause (9), BSD-3-Clause (5), BlueOak-1.0.0 (4), MIT-0 (2), Python-2.0 (1,
`argparse`), CC0-1.0 (1, `mdn-data`), CC-BY-4.0 (1, `caniuse-lite`) and MIT OR EUPL-1.1+ (1). None is
copyleft over Postern's own source. Twelve of the MPL-2.0 entries are `lightningcss` and its builds,
which the test runner brings in. They never ship. The thirteenth is `ical.js`, described next.

### The two with obligations worth naming

**`ical.js` — MPL-2.0 (production dependency; ships in the image).** The Mozilla Public License is
*file-level* copyleft, not project-level: it attaches to the MPL-covered files themselves, and
combining them with differently-licensed code in a "Larger Work" is explicitly permitted (MPL-2.0
§3.3). Postern uses `ical.js` as an unmodified npm dependency and never vendors or edits its sources,
so the obligation is the one MPL §3.2 sets out — anyone receiving the image is entitled to the source
of *those files*, which is published at https://github.com/kewisch/ical.js under the same licence.
If a future change ever modifies `ical.js` sources in-tree, those modified files must be published
under MPL-2.0; that is the line to watch, and today nothing crosses it.

**`caniuse-lite` — CC-BY-4.0 (development dependency; does NOT ship in the image).** The browser
support database behind `browserslist`, used by Vite while building the Console. CC-BY requires
attribution wherever the *data* is redistributed. Postern redistributes the build's output, not the
database, and the runner image never installs it — but it is named here because it is the one entry
in the tree whose licence is a content licence rather than a software licence, and a reader auditing
the lockfile should find it accounted for rather than have to work out whether it was missed.

## Database programs — the npm install only

The npm package lists four platform packages as optional dependencies, each pinned to exactly `16.16.0-beta.19`: `@embedded-postgres/darwin-arm64`, `@embedded-postgres/darwin-x64`, `@embedded-postgres/linux-x64` and `@embedded-postgres/linux-arm64`. npm installs only the one for the machine. Each holds the PostgreSQL 16.16 server (`postgres`) and the two programs that create and control it (`initdb` and `pg_ctl`), with the libraries that they load. None holds `pg_dump`, `pg_restore`, `pg_upgrade` or `psql`.

**Postern does not redistribute them.** It names them as dependencies, and npm fetches them from the registry. Postern copies none of their files into its own package or into the image, and does not link them: they run as separate programs. The duty to pass on their licence texts, and to offer source where a licence asks for it, falls on whoever distributes those binaries, which is their publisher on the npm registry. The image has none of them: it installs with `--omit=optional` and uses its own Postgres image.

Each package holds one licence file, `LICENSE.md`: MIT, "Copyright (c) 2022 Lei Nelissen", for the packaging. The programs and libraries inside are under the licences of their upstream projects, as the tables below give them. None of them is under the GPL alone, the AGPL or the SSPL. The one library under the LGPL, and the one that offers the GPL as a choice, are named in the tables.

| component | licence |
|---|---|
| PostgreSQL 16.16: `postgres`, `initdb`, `pg_ctl`, its modules, and its own libraries (`libpq` on both systems; also `libecpg`, `libecpg_compat` and `libpgtypes` on Linux) | PostgreSQL Licence |

Both systems' packages also hold the procedural-language modules for Perl and Python. Postgres loads them only after a `CREATE EXTENSION`, which Postern never runs, and they need a Perl or a Python that the package does not hold.

### macOS: `darwin-arm64` and `darwin-x64`

A repackaged vendor build of PostgreSQL: universal binaries (x86_64 and arm64), signed, with the hardened runtime. The two packages hold a byte-identical `native/` tree. They need macOS 12 or later. The libraries in it, read from the installed `darwin-arm64` package:

| library | licence |
|---|---|
| ICU 68 (`libicudata`, `libicui18n`, `libicuuc`) | Unicode licence (ICU) |
| OpenSSL 3 (`libssl`, `libcrypto`) | Apache-2.0 |
| MIT Kerberos (`libkrb5`, `libkrb5support`, `libk5crypto`, `libgssapi_krb5`, `libcom_err`) | MIT-style (the Kerberos notice) |
| `libedit` | BSD-3-Clause |
| `libxml2` | MIT |
| `libiconv` | LGPL-2.1-or-later |
| `liblz4` | BSD-2-Clause |
| `libzstd` | BSD-3-Clause, or GPL-2.0, at the recipient's choice |
| `libz` (zlib) | Zlib |
| `libuuid` | BSD-3-Clause |

`libiconv` is the one library under the LGPL. `libxml2` links it dynamically, inside the `postgres` program. This build has no `libintl`.

Two extras ship as modules that Postgres loads only after a `CREATE EXTENSION`, which Postern never runs:

- `system_stats`: the package has no licence text for it. Its upstream source is under the PostgreSQL Licence.
- `plugin_debugger` (with its SQL extension `pldbgapi`): "Licensed under the Artistic License v2.0", as its own SQL files and its upstream project say. Artistic-2.0 is not copyleft in the GPL sense.

### Linux: `linux-x64` and `linux-arm64`

Built from the PostgreSQL source by the project `zonkyio/embedded-postgres-binaries` (Apache-2.0), in an old Ubuntu image. They need glibc, not musl. The two packages bundle the same fourteen libraries, read from their published tarballs:

| library | licence |
|---|---|
| ICU 60 (`libicudata`, `libicui18n`, `libicuuc`) | Unicode licence (ICU) |
| OpenSSL 1.1.1 (`libssl`, `libcrypto`) | the OpenSSL and SSLeay licences (BSD-style) |
| `libxml2` | MIT |
| `libxslt` | MIT |
| `libz` (zlib) | Zlib |
| `liblzma` (XZ Utils) | public domain |
| `libossp-uuid` (OSSP uuid) | MIT-style (the OSSP notice) |
| `libpq`, `libecpg`, `libecpg_compat`, `libpgtypes` | PostgreSQL Licence (in the table above) |

## Corrections

Found something misattributed, or a package whose licence changed under a version bump? Open an issue
at https://github.com/getpostern/postern/issues — an attribution error is a bug like any other.
