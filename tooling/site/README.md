# northtalk.org

The language's public site ([#1659](https://github.com/odogono/odgn-talk/issues/1659), [ADR 0140](../../docs/adr/0140-northtalk-org-is-one-cloudflare-worker-deployed-from-ci.md)). It is an [Astro](https://astro.build/) + [Starlight](https://starlight.astro.build/) build served by one Cloudflare Worker. Like the rest of `tooling/`, none of it is normative.

## Running it

From the repository root, after `bun install`:

```sh
bun run --cwd tooling/site dev     # sync the published files and serve with live reload
bun run --cwd tooling/site build   # write dist/, then fail on any broken site link or anchor
bun run --cwd tooling/site preview # serve dist/ through the Worker with wrangler dev
bun run --cwd tooling/site test    # site and Workshop tests
bun run --cwd tooling/site test:beacon # after build, exercise the map controls in Playwright Chromium
bun run --cwd tooling/site test:folio # after build, open lesson 8 in the built Folio and play it
bun run --cwd tooling/site test:offline # after build, reopen the Workshop offline and upgrade it
bun run --cwd tooling/site test:workshop # after build, walk every lesson: keyboard, phone width, themes, challenges, Pause, recovery
```

The [beacon](tests/beacon.browser.ts), [Folio handoff](tests/folio.browser.ts) and [Workshop](tests/workshop.browser.ts) browser tests serve the built files inside Playwright through [serve-dist.ts](tests/serve-dist.ts). The [offline test](tests/offline.browser.ts) serves them from localhost so the service worker registers, and stops the server to go offline. If Chromium is missing, run `bunx playwright install chromium` from `tooling/site`.

## Published files

The site's prose is the repo's own Markdown. [`src/sources.ts`](src/sources.ts) lists every published file and its site path. `bun run --cwd tooling/site sync` (part of `dev` and `build`) copies each listed file into `src/content/docs/generated/`, which is git-ignored. It turns the first `#` heading into the page title, points links between listed files at their site pages, and points links to any other repo path at GitHub. Files that aren't listed are not published.

**A listed file is read in two places.** If you edit the tour, the spec, the Glossary or a Host guide, it must still read well on GitHub and on northtalk.org. Write relative links to repo files as usual; the sync rewrites them. To publish another file, add it to `src/sources.ts` and the sidebar in [`astro.config.mjs`](astro.config.mjs).

The sync also picks the benchmark run that [`/benchmarks/`](src/pages/benchmarks.astro) shows, the latest complete CI run in `bench/results/` ([ADR 0173](../../docs/adr/0173-northtalk-org-shows-the-latest-ci-benchmark-run-as-advisory.md)), and writes it to the git-ignored `src/generated/benchmarks.json`. Before any run qualifies, the page says so.

Site-only pages, such as the home page and the Examples page that links each Example Project in Folio, live in `src/content/docs/` itself. `talk` code blocks are highlighted with the [VS Code extension's grammar](../vscode/syntaxes/northtalk.tmLanguage.json).

## The Worker

[`wrangler.jsonc`](wrangler.jsonc) binds the Worker to `northtalk.org` and serves `dist/` as static assets. [`src/worker.ts`](src/worker.ts) handles the paths listed under `assets.run_worker_first`. Those are the Go module paths, which [`src/go-import.ts`](src/go-import.ts) serves ([#1512](https://github.com/odogono/odgn-talk/issues/1512)). `go get` reads a `go-import` tag naming the repo and the module's directory, and browsers are redirected to pkg.go.dev. Other paths, such as `/gopher`, never reach the Worker. The build also builds [Folio](../creative/) and copies it to `dist/folio/`, so the site serves it at `/folio/`. Folio's URLs are all relative, so its service worker is scoped to `/folio/` and leaves the docs alone. The Workshop's service worker is scoped to `/learn/`. It answers only the Workshop page and the files that page loads, so the tour and other pages under `/learn/` still come from the network.

## Deploying

The [northtalk.org workflow](../../.github/workflows/site.yml) builds and deploys the Worker on each push to `main` that changes the site, Folio or a published file ([#1663](https://github.com/odogono/odgn-talk/issues/1663)). It can also be run by hand from the Actions tab. To deploy from a checkout instead, run `bun run build && bunx wrangler deploy` here after `bunx wrangler login`.

**Analytics:** pages built with `CF_WEB_ANALYTICS_TOKEN` set include the Cloudflare Web Analytics beacon, which is cookieless. CI sets it from the repo variable of the same name. Local builds and Folio leave it out.

## NorthTalk Workshop

Run `bun run --cwd tooling/site dev` and visit `/learn/`. The [design brief](../../docs/design/northtalk-workshop.md) describes the longer course. The Lighthouse chapter asks whether seeing a click arrive, editing its Handler and watching two Runs overlap makes the execution model easier to learn. It stays in this site until another Host needs its parts ([ADR 0204](../../docs/adr/0204-the-workshop-stays-in-the-site-until-another-host-needs-its-parts.md)).

- Start at the lighthouse or open Lessons. The station introduces a future topic and the harbour points to the boat lesson. The map beacon and lesson scene each run a Folio Play Session in a worker.
- Try the eight lessons. In Send a signal (`/learn/#signal`), change `repeat 2 times` to `repeat 3 times` and check the signal.
- In Keep count (`/learn/#count`), click the tower twice to see `signals` reach 4. Run starts fresh and clicks once, giving 2. Reset restores the starter at 0. Change `add 2` to `add 1` and check the count. The check uses its own scene and leaves the visible count alone.
- In Two clicks, one light (`/learn/#two-clicks`), enter a prediction in seconds or leave it blank. Try two clicks starts a fresh scene with your draft. At 1 s both Runs are waiting. At 2 s Run 1 hides the beam while Run 2 waits. At 3 s Run 2 finishes with the beam still dark. Try a longer wait or step through the experiment. Reset restores the two-second wait.
- In A ship approaches (`/learn/#ship`), press Ask for a signal. The boat sends `signal` and the lighthouse replies with `received` after one second. Select either object in the scene or editor to see its Script and state. Change the lighthouse wait to two seconds and check the exchange. Try sending `lost` from the boat, press Run, then restore `signal` and Run again. Reset restores both Scripts.
- In Your lighthouse (`/learn/#yours`), choose a colour and press Preview on map. Cancel returns to the draft. Apply to map saves a separate copy of the Script locally. Reload, try a second colour and apply again to see Restore previous. Restore original brings back the gold double flash. Reset in the lesson leaves the map alone.
- Try a syntax error or a wait longer than 30 seconds. The preview explains the problem and disables Apply. The saved signal stays intact. The map reports light and colour in text, offers Pause and starts paused for reduced motion.
- Inspect opens the beam state, active Runs, countdowns and event log. Step through begins a click at the first executable line. Step advances to another source line or a wait deadline. The half-speed control slows the virtual clock. The inspector follows source lines, so several instructions on one line can share a stop.
- Open in Folio transfers the objects and their Scripts as an editable Project in a new tab. The illustration stays in the Workshop. Start Play in Folio and click the boat in lesson 7 or the lighthouse in the other lessons. The map’s automatic click and replay stay in the Workshop. Your lighthouse lists what travels in Take it to Folio. Each opening adds a Folio Project and leaves the Workshop draft and other Folio Projects alone.
- The Workshop saves the last lesson, theme and separate drafts in local browser storage when available. Reset restores the current starter. Lessons offers Download drafts, which saves every draft as one text file. If storage is blocked or full, drafts last until the page closes. Lessons and the editor then say so. Full town customisation, other buildings, the Scratchpad, portable town backups and replay are outside this walkthrough.
- After one online visit to `/learn/`, the built site reopens the Workshop offline, with its lessons, runtime, editor and artwork. The tour, reference docs and Folio need their own online visit, and Open in Folio works offline only once Folio has been opened online. A new deploy installs in the background. The Workshop then offers Reload, which keeps saved drafts. Development servers skip the service worker.
- The guide sits beside the stage and editor on a wide screen and above them on a narrow one. The page follows the system colour scheme until the theme button chooses one.

[The route](src/pages/learn.astro) loads the [Workshop client](src/workshop/workshop.ts). The [lesson loader](src/workshop/lessons.ts) validates [authored lessons](lessons/README.md) during the Astro build. [Scene tests](tests/workshop.test.ts) run the examples and challenges with a controlled clock. After a build, `bun run --cwd tooling/site test:workshop` opens every lesson by its link in a browser and checks Tab order, narrow screens, themes, reduced motion, each challenge's check, Pause and Resume, and recovery from a syntax error, a runaway loop and a broken or silent worker. `test:beacon`, `test:folio` and `test:offline` cover the map, the Folio handoff and offline use. CI runs the scene tests and the build, not these browser tests. The site sync bundles the [worker](src/workshop/runtime.worker.ts) with Bun into `/learn/`, under a content-hashed name the page records, so a page only starts the worker it was built with. After the Astro build, [workshop-offline.ts](tools/workshop-offline.ts) lists the page and every file it loads, then writes the [service worker](src/workshop/sw.ts) to `/learn/sw.js` with a version hashed from their contents. Each build is one cache, and a page from another build is refused. [Saved state](src/workshop/storage.ts) is versioned. Loading moves the prototype's `workshop-prototype:` entries under `workshop:`. An entry that cannot move keeps working in place, and the next load tries again. A page older than the saved state reads it but does not save. Restart dev after editing worker dependencies or Folio. The dev command builds Folio into the ignored public/folio directory for local handoff. See the [artwork prompts](src/workshop/artwork.md) for both scenes.
