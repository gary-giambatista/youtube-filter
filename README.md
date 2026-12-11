## Purpose

1. Remove Negative content from a user's YouTube homepage recommendations.

## Stages

1. MVP

- Hide negative content
- Hide Shorts
- Free
- No Profiles

2. Stage 1

- Hide negative content
- Hide Shorts
- Free
- No Profiles

* Premium Feature: custom filters
* Access key for premium
* Hide shorts + negative + custom filters on search page results

## Local revival build

Use Node.js 24. Run `npm ci`, `npm run typecheck`, and `npm test`. The tests exercise the production, mock, and pilot builds against YouTube DOM fixtures and exercise the Jev benchmark through a simulated HTTP response.

To try the mock extension, run `npm run build:mock`, then load `dist-mock/` as an unpacked extension in a Chrome test profile. Refresh any open YouTube tabs. The mock uses a short keyword list to exercise filtering. Try home and watch-page navigation, scrolling, and both popup switches.

`npm run build` produces the regular-user build in `dist/`. It filters Shorts locally and displays that negative video filtering is currently unavailable. The package has no API host permission and omits the developer scoring tools. It reads the v0.2 Shorts preference and preserves saved negativity settings when users toggle Shorts. Automatic negativity filtering remains in development.

The popup follows Chrome’s light or dark color preference. The whole **Hide Shorts** row activates the switch, and pressing Space toggles it when it has keyboard focus. The pilot shows **Negativity filtering** first, with its status for the current tab. After you enable it, the disclosure stays under **Title sharing**. **Filter settings**, **Pilot access**, and **Developer tools** open on demand.

To smoke-test this build, load `dist/` in a Chrome test profile and refresh a YouTube Home or watch tab that has a Shorts shelf. Turn **Hide Shorts** off and on and confirm the shelf updates immediately. Reopen the popup to verify it remembers the setting. Run the hosted pilot separately when testing scores.

Run `npm run build:release:review` to preview the negativity release controls in `dist-release-review/`. This unpacked test build has automatic filtering and Hide Shorts. Its only scoring destination is a loopback fixture at `http://127.0.0.1:8787/v1/public-score`. The test suite supplies synthetic scores for the release scorer and verifies the release popup without a pilot token or provider account. Use the hosted pilot to test the earlier two-score flow with live Jev.

For local release review, run `npm run package:extension -- --version 0.3.1` with the `zip` command available. It builds the regular-user extension in a temporary directory and writes `output/youfilter-0.3.1.zip`. The version applies to the archive, and the command preserves any existing ZIP with that version. Extract the ZIP and load the folder containing `manifest.json` for the same smoke test. Before submitting an update, verify that the archive's version is higher than the version on the Chrome Web Store dashboard. [Chrome Web Store packaging guide](https://developer.chrome.com/docs/webstore/prepare)

### Prepare the token-free negativity release

`npm run worker:smoke:public` dry-builds the public Worker profile and verifies token-free scoring, the pause switch, and the shared daily cap in the local Cloudflare runtime with synthetic responses. The `public` profile serves `https://youfilter-scoring-public.youfilter.workers.dev/v1/public-score` and defaults to paused. It allows 512 title evaluations per UTC day and uses separate limiter and budget bindings from the private pilot.

To package negativity filtering, run `npm run package:extension -- --version <next-version> --public-scoring-origin <https-origin>`. Pass the verified HTTPS origin of the public Worker, without a path. The packager includes automatic opt-in and Hide Shorts, grants access to that single scoring host, and excludes the pilot token and Developer tools. The extension posts to `/v1/public-score` after tab opt-in. The packaging test installs the exact ZIP in the fixture harness with a synthetic HTTPS host.

The public build uses the Watch-focused rubric that passed the independent Normal holdout. The Worker returns one match score per title under the `negativity-normal-watch-v1` rubric. The private pilot returns its original negativity and ordinary-context scores. Test the final Chrome ZIP with the production Worker before submission. Verify that the live Worker returns `503 scoring_paused` with `Retry-After: 60` after restoring the paused profile from a test window. [Base release checklist](project-plan.html#base-release-checklist) · [Scoring cost forecast](release-costs.html)

The friends-and-family beta uses the same token-free release ZIP on the existing Private Store listing. Cloudflare serves the versioned privacy policy even while scoring is paused. [Private beta checklist](project-plan.html#private-beta) · [Privacy policy for version 0.3.4](https://youfilter-scoring-public.youfilter.workers.dev/privacy-policy/negativity-0.3.4.html)

The [revival plan](project-plan.html) tracks the remaining work. The [architecture](architecture.html) describes the builds, the scoring flow, and where data is stored.

To run the live Jev benchmark, set `TYPESAFE_API_KEY` in your local environment or the git-ignored `.env.local` file and run `npm run eval:jev -- calibration 0.8`. The command sends only the synthetic calibration titles to TypeSafe and reports accuracy, incomplete answers, latency, rate-limit responses, and token usage by batch size. Review the labels and choose the threshold on calibration results before running `npm run eval:jev -- holdout <threshold>`. Reported IDs correspond to the one-based lines in `eval/titles.tsv`.

For a public-title dataset, pass its TSV path as a third argument. Each row is the split (`calibration` or `holdout`), label (`flag` or `keep`), and title. Pass `negativity-v2` to test a narrower rubric or `negativity-choice-v1` to test categories of title framing. The default benchmark uses the original rubric for comparison. Reports include overall accuracy, the share of flags that matched the labels (precision), and the share of flagged labels that the model caught (recall).

## Local scoring Worker

`npm run worker:build` runs Wrangler's dry build and writes the bundle to `output/worker/`. `npm run worker:smoke` starts a disposable local Workers runtime, uses the key in `.env.local` to score one synthetic batch, and shuts it down.

The Worker accepts `POST /v1/score` with a JSON `items` array of up to 16 `{ id, title }` entries. Set `YOUFILTER_PILOT_TOKEN` as a separate server secret and send it using `Authorization: Bearer <token>`. `TYPESAFE_API_KEY` is the Worker's credential for Jev. The response includes two scores per ID or an `unavailable` status. This route is for observing scores while videos stay visible.

## Local Chrome scoring pilot

1. Add `YOUFILTER_PILOT_TOKEN` to the ignored `.env.local` alongside `TYPESAFE_API_KEY`. Generate a separate value with `openssl rand -hex 32`.
2. Run `npm run worker:dev` to serve the local Worker at `127.0.0.1:8787`.
3. Run `npm run build:pilot`. In a Chrome test profile, load `dist-pilot/` as an unpacked extension and refresh a YouTube home or watch tab.
4. Open the popup, enter the token under **Pilot access**, then open **Developer tools → Score recommendations**. The popup displays both scores and keeps videos visible while scoring. The Shorts setting works independently.

Manual scoring starts with visible recommendations, then fills the batch from nearby cards below the viewport and other loaded cards. Scoring sends at most 16 deduplicated titles with temporary request IDs to the Worker and TypeSafe. Chrome reuses complete score pairs for up to 24 hours, including after a browser restart. The cache keeps up to 2,048 score pairs indexed by title fingerprints and scoped to the Worker endpoint, pilot token, model, and rubric. Only uncached titles go to the Worker. The popup shows the cached count, and missing scores can be requested again on the next click. The pilot token has to be entered again after the Chrome extension session ends. Scores from incognito tabs use a separate session cache.

Scoring also records a session-only fingerprint for every title whose score is shown, including a score served from the cache, to protect blind review.

Use **Simulate negative results** on a populated YouTube page to test the preview with synthetic scores attached to the current batch. The first card qualifies at every strength, the second at Normal and Strong, and the third at Strong. This works without a pilot token and keeps the simulated values out of scoring metrics, the cache, and Blind review records.

After scoring, use **Match strength preview** to compare Weak (95% negativity), Normal (89%), and Strong (86%). A title must meet the selected negativity cutoff and have ordinary context below 60%. Choose **Blur** or **Hide completely** under **Flagged cards**, then apply the preview once. Strength, blur or hide, and hover changes then update the current page immediately, including after reopening the popup. Blurred cards have a **Show this video** button. When cards are hidden, use **Show** next to the hidden count at the bottom of the page to restore them. Revealed videos stay visible as you adjust settings on that page. **Clear page preview** restores any remaining affected cards and stops applying changes until you start a new preview. Navigation or refresh resets the preview and reveals. Changing settings uses the same scores and makes zero extra requests.

For blurred cards, choose **Blur** or **Show normally** under **Hover previews on blurred cards**. The pilot remembers your choice and updates any active blur preview on the page. Blur is the default. It covers the flagged thumbnail area even if YouTube renders the hover player outside the card.

### Test automatic negativity filtering

In a pilot build, open a YouTube Home or watch page. In the **Negativity filtering** panel, read the disclosure and enter the token under **Pilot access** if needed. Select **Allow title sharing and enable** to start scoring cards in or just below the viewport as the page loads, when you scroll, or when you resize the window. The pilot scores one batch at a time with up to four batches of 16 titles per page, and it waits through the Worker's cooldown before retrying. It waits while the tab is hidden and checks visible recommendations when you return. Cards with unavailable scores stay visible.

If Home shows no recommendations, open a watch page in the same tab. The pilot starts when recommendations are available and uses the tab’s existing consent.

Open **Developer tools → This page** to see how many regular video cards are loaded, how many are blurred or hidden, and how many titles have received automatic scores on the current page. The counts refresh while Developer tools is open, including when you reopen the popup after scrolling. **Automatic batches used** shows progress toward the four-batch page limit. Reading the counts makes no scoring requests.

Open **Filter settings** to select Weak, Normal, or Strong under **Match strength**. Choose **Blur** or **Hide completely** under **Flagged cards**. For blurred cards, choose **Blur** or **Show normally** for hover previews. The defaults are Normal strength and blur for cards and previews. The pilot saves these choices on the device and reapplies existing scores locally when they change. Revealed cards stay visible for the page. Each tab still needs its own opt-in.

Use **Show this video** to reveal a blurred card. Use **Show** next to the hidden count to restore hidden cards. **Disable in this tab** clears automatic filtering and stops queued batches from sharing titles. Requests already sent may finish, and the extension can reuse their cached scores if you re-enable filtering. The page's four-batch limit survives toggling the pilot off and on. The opt-in ends when the tab closes or the extension session ends.

On a watch page, changing the playback timestamp or known share parameters preserves revealed cards and the remaining scoring allowance. Moving to a different video or playlist starts a new page allowance and skips any batch still waiting to send from the previous page.

Use a separate tab with automatic filtering off when collecting fresh blind labels. Titles scored by the automatic pilot are excluded from Blind review exports. The pilot tracks its automatic batches and manual scoring clicks separately in **Scoring metrics**.

An all-cache request uses the existing scores locally. When the Worker rejects a token, the extension clears the affected cache and ignores earlier responses that arrive afterward for the same credential. Cache hits use the original score time for the 24-hour expiry.

When TypeSafe rate-limits scoring or reports overload, the pilot honors the Worker's `Retry-After` and shows how long to wait. The Worker supplies a three-second pause when TypeSafe omits a usable delay. The pause survives reopening the popup and restarting the extension worker. Cached scores remain available during the pause, and the next scoring click after it expires can request the missing scores.

An automatic attempt preserves its page batch slot when an existing cooldown holds the request locally and there are no cached scores to apply. The pilot resumes automatic scoring after the wait.

When the hosted allowance runs out, the popup identifies the daily limit and shows the reset time in your local time zone. The notice also appears when automatic scoring hits the limit.

If an automatic batch fails or the Worker returns no scores for the uncached titles it received, the pilot pauses and the popup shows the reason. Update the token if needed, then choose **Retry automatic scoring** to try the visible unscored titles again. Cards with cached or newly completed scores stay filtered, and retries count against the page's four-batch limit. A Worker cooldown still controls when automatic scoring can resume.

Open **Scoring metrics** in the pilot popup to compare titles checked, cache hits, titles sent, and Worker requests attempted. The totals also show unavailable scores, cooldowns, request failures, and average browser-to-Worker request time. Jev input tokens are totaled only for responses that include usage. The panel shows how many requests reported it. Metrics are session totals stored on this device and contain counts and durations. They reset when Chrome restarts or the extension reloads.

After scoring, choose **Download metrics JSON** to save a snapshot before restarting Chrome. The file includes the local or hosted pilot mode, model, rubric, maximum batch size, and session totals. The download contains no video titles, URLs, scores, or credentials and makes no API requests. Simulations add nothing to the report.

### Label a holdout sample

Open **Developer tools → Blind review** in the popup, then select **Collect titles for review**. Use **Keep** or **Flag** based on the title and leave uncertain rows unlabeled. Scroll or switch YouTube pages to capture more titles. Capture and labeling stay local and work without a pilot token or Worker. Labels last for the Chrome extension session, so download them before restarting Chrome or reloading the extension.

Select **Download holdout JSON** to save the labeled dataset. Titles with scores already shown in that session are excluded. A usable quality sample needs both Keep and Flag labels. To benchmark the context rubric with the development cutoff of `0.89`, run:

```sh
npm run eval:jev -- holdout 0.89 /path/to/youfilter-holdout.json negativity-context-v1
```

The benchmark sends the exported titles to TypeSafe when you run it. Keep the export local unless you choose to share the titles it contains.

### Check the batch quality gates

Use `eval:holdout` with one or more review exports. `--prepare` reports Keep and Flag counts, matching duplicate labels, disagreements, and the planned API call count locally. Matching labels count as one example. Disputed titles are listed with source item positions and left out of the benchmark.

```sh
npm run --silent eval:holdout -- --prepare ./first-review.json ./second-review.json
mkdir -p output
npm run --silent eval:holdout -- ./first-review.json ./second-review.json > output/pilot-holdout-report.json
```

For a fresh holdout, add `--exclude <file>` for each earlier tuning corpus. The command accepts benchmark TSVs and Blind review JSON exports as references. It checks titles with case and whitespace normalized and lists the excluded review rows. The overlap check covers the files you supply. Use the same exclusions for preparation and scoring so the API receives the same sample that you checked locally.

```sh
npm run --silent eval:holdout -- --prepare --exclude eval/titles.tsv --exclude ./previous-sample.tsv ./fresh-review.json
```

The live command uses the pinned context rubric and compares single-title calls with two shuffled passes at 16 titles per request. The top-level result evaluates Normal with negativity at least `0.89` and context below `0.60`. The `strengthComparisons` field evaluates Weak and Strong with the same API answers. The report shows each pass's precision, false-positive rate, recall, answer completeness, and benchmark case references. Both Normal passes must meet the existing quality gates for the top-level `passed` to be true. Exit status `2` means the report was written and the Normal gate failed. A release decision still needs fresh labels and review of the disagreements.

Use `--rubric negativity-context-v2` to evaluate the candidate that focuses on the headline's main hook. The command defaults to `negativity-context-v1`, which is also the pilot's current rubric. Once a sample informs a rubric change, use it for development comparisons and save a separate sample for validation.

Use `--rubric negativity-context-v3` to test revised context wording for ordinary content, light teasing, and tentative reactions. It keeps the original negativity question and the same preset cutoffs so the benchmark isolates the context wording change.

Use `--rubric negativity-choice-v2` to test one choice question per title. The negativity score is the sum of the probabilities for direct personal attack and asserted alarm. The same three strength cutoffs apply to that score. The report omits the separate context cutoff for this rubric. This option applies to the benchmark.

Use `--single-question-candidate` to compare a shorter Normal rubric with the existing single-title baseline. The candidate asks one question per title and uses a cutoff of `0.86`. The baseline keeps its two questions and Normal cutoffs. Add `--prepare --packet <review.html>` for an offline audit before scoring a new review. [Development results](project-plan.html#december-9-normal-development)

Use `--normal-topics-candidate` to evaluate the expanded Normal rubric. It asks about harmful framing and a distressing main subject in the same request. A score of `0.83` or higher on either question qualifies when both answers arrive. The existing single-title scorer stays the benchmark reference. Use fresh labels with the expanded Normal guidance before considering release. [Expanded Normal results](project-plan.html#normal-topics-development)

Use `--normal-candidate normal-watch` to compare the Watch-focused Normal rubric against the same single-title reference. It keeps the framing question and uses three choices for the subject, covering distressing content, educational context, and ordinary or unclear titles. The experimental cutoff is `0.83`. Use the same flag with `--prepare --packet <review.html>` to audit a fresh packet. [Watch results](project-plan.html#normal-watch-development)

Use `--confirm-borderline` to test a second Jev pass on titles Normal would flag and Weak would keep. These titles have a negativity score of at least 89% and below 95%, with ordinary context below 60%. The second pass requires a confirmation score of at least 90%. It keeps the title visible if the confirmation is missing or falls below that threshold. Read `borderlineConfirmation` for how many titles were checked, the extra requests, and the revised quality result. The top-level result and exit status still describe the original comparison. With `--prepare`, `maximumConfirmationRequests` is an upper bound on extra calls. This experiment runs through the benchmark.

Use `--review-borderline-context` to test the same candidates for a clear reason to keep them visible. It withdraws a flag when the context score is at least 70% or the answer is missing. The cutoff came from development replay and stayed fixed for the 68-title test in the [project plan](project-plan.html). The report stores the revised results, case scores, and added requests under `borderlineContextReview`. With `--prepare`, see `maximumContextReviewRequests` for the extra-call upper bound.

Use `--review-all-flags` to recheck every title that Normal flags, including titles that also qualify at Weak. The revised question looks for a specific reason to keep each title visible. At a keep score of 70% or above, the title stays visible. Missing answers also leave the title visible and fail the completeness check. `allFlagContextReview` reports the revised results and request count. Use this option for benchmarking. The [development replay](project-plan.html#all-flag-review) used the recorded first-pass flags and checked both batch orders.

Use `--review-context-conflicts` to add a direct-attack check for titles that scored at least 95% for negativity and at least 60% for ordinary context. A direct-attack score of at least 90% flags the title. The separate 70% keep check still applies to the original Normal flags. A missing answer from either review leaves the title visible and fails the completeness check. Use `--prepare` to see the maximum extra calls across both batch orders. The live report preserves the original comparison at the top level and gives the combined decision, scores, and request counts under `contextConflictReview`. With this option, exit status `2` means the combined decision failed the gate. [Development results](project-plan.html#context-conflict-review)

Use `--review-bundled` to test the same checks in follow-up batches of up to 16 candidates. Each candidate gets the keep or direct-attack question plus two questions about teasing and alarm. A generic-tease score of at least 90% or a rhetorical-alarm score of at least 65% keeps the title visible. A missing answer also keeps it visible and fails the completeness check. With `--prepare`, `maximumBundledReviewRequests` gives the extra-call upper bound across both orders. The live report puts the scores, request counts, and gate results under `bundledReview`. Exit status `2` means this candidate failed the gate. [Development results](project-plan.html#bundled-review)

Use `--review-compact` to evaluate the lower-token candidate with pooled follow-ups. It shortens the first-pass context and follow-up wording and asks only the direct-attack question for titles with conflicting scores. The single-title baseline and decision cutoffs are the same as in `--review-bundled`. The report gives the candidate under `bundledReview`, with `totalInputTokens` for both passes when TypeSafe reports usage for every request. [Development costs and results](project-plan.html#compact-review)

Compare `usagePerThousandTitles` for the single-title baseline, initial batch, and batch with follow-ups. It counts requests and input tokens per 1,000 uncached titles using the same sample size for all three. The token rate is `null` if any request in that run lacks reported usage.

Use `--review-feed-batches` in place of `--review-compact` to follow up within each original batch. Add `--pool-adjacent` to benchmark pooling candidates across two consecutive initial batches. All follow-up requests still have at most 16 titles. The report shows the grouping and follow-up batch sizes. For release validation, use the grouping planned for the live scorer. [Request and quality comparison](project-plan.html#feed-batch-review)

Use `--compare-review-groupings` to compare all three options on the same single-title baseline and the same two initial batch runs. The report gives the actual API calls and input tokens for the full comparison and lists which groupings passed both orders under `groupingComparison`. Exit status `2` means every grouping failed at least one order. Use the intended live grouping's own result for the release decision.

### Prepare a fresh blind review

Save candidates in a UTF-8 text file with one video title per line. Pass every dataset used to tune the filter so the packet can exclude previous titles before review.

```sh
mkdir -p output
npm run --silent eval:review-packet -- --fresh ./candidate-titles.txt --exclude eval/titles.tsv --exclude ./prior-labels.json > output/fresh-review.html
```

The page deduplicates titles and presents them in mixed order. Use the Normal guidance on the page. A plainly worded title can qualify when its main subject is distressing, such as a deadly event or a major financial crash. Open the packet locally, choose **Keep**, **Flag**, or **Skip**, and download `youfilter-holdout.json` whenever you want to pause. Reopen the same packet and choose **Load saved labels** to continue. The import runs offline and checks the file against the packet before applying any labels. **Go to first unlabeled title** brings you back to the remaining work.

Audit the packet before review, then verify its exported labels and request plan. Use the same exclusions you passed when you built the packet.

```sh
npm run --silent eval:holdout -- --prepare --review-compact --packet output/fresh-review.html --exclude eval/titles.tsv --exclude ./prior-labels.json
npm run --silent eval:holdout -- --prepare --review-compact --packet output/fresh-review.html --exclude eval/titles.tsv --exclude ./prior-labels.json ./youfilter-holdout.json
```

The audit records a fingerprint of the packet's title list and shows eligible titles still awaiting labels. It also shows the model, batch orders, cutoffs, and an upper bound on API requests if the full eligible packet is labeled. With an export, it plans requests using the agreed Keep and Flag labels. Live scoring uses the packet's title wording and stops if an export contains a title outside the packet. Once the preflight is ready, repeat the second command without `--prepare` to score the labels. Substitute `--compare-review-groupings` for `--review-compact` in either command to plan or run the shared comparison.

### Get a second blind opinion

Generate a standalone review page from one or more reports for the same sample. Supply the same label exports and exclusions used for the reports.

```sh
mkdir -p output
npm run --silent eval:review-packet -- --report ./normal-report.json --report ./choice-report.json ./labels.json > output/second-review.html
```

The page mixes up to 16 cases where a Normal run disagreed with the original label and up to four agreement controls per label. The reviewer sees titles in mixed order, with no prior labels, predictions, or case groupings. Open the HTML file locally, choose **Keep**, **Flag**, or **Skip**, and download the labels before closing the page. It works offline and requires neither the extension nor a scoring account.

Compare the new labels with a single original export. Pass the HTML packet to scope the comparison to the titles the reviewer received.

```sh
npm run --silent eval:compare-reviews -- --packet output/second-review.html ./labels.json ./youfilter-second-review.json
```

The comparison runs locally. It reports agreement among titles both reviewers labeled, which labels changed, and how many assigned titles are still unlabeled. It also counts labels outside the assignment. With no overlapping labels, the agreement rate is unavailable. Use this to review labels on development examples. Reserve different titles for a release holdout.

## Hosted scoring pilot on Cloudflare Workers

The current private pilot scores at `https://youfilter-scoring-pilot.youfilter.workers.dev/v1/score`. The deployed smoke test verified token rejection and scored four synthetic IDs with live Jev. An isolated Chrome profile scored all three titles in a watch-page fixture through the deployed Worker and collected 16 titles locally from a public YouTube watch page through Blind review. Use the `YOUFILTER_PILOT_TOKEN` value in the ignored `.env.pilot.local` file when loading the hosted build in a Chrome test profile.

1. Run `npx wrangler login` and `npx wrangler whoami` in this repository. Select the account with the intended `workers.dev` subdomain.
2. Create the ignored `.env.pilot.local` file with just two values, `TYPESAFE_API_KEY` and a separate `YOUFILTER_PILOT_TOKEN`. Generate the hosted token with `openssl rand -hex 32`. Wrangler uploads both as Worker secrets. Enter only the pilot token in the Chrome popup. [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
3. Run `npm run worker:build:hosted` to verify the deployment config, then run `npm run worker:deploy:hosted`. Use the HTTPS origin printed by Wrangler in the commands below. [Cloudflare workers.dev routing](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)
4. Run the hosted smoke test and build the extension.

   ```sh
   export YOUFILTER_PILOT_ORIGIN="https://youfilter-scoring-pilot.youfilter.workers.dev"
   npm run worker:smoke:hosted
   npm run build:pilot:hosted
   ```

5. Load `dist-pilot-hosted/` in a Chrome test profile, refresh a YouTube Home or watch tab, and enter the hosted token under **Pilot access**. The manifest grants HTTPS access only to the configured host. Open **Developer tools** to check the hostname and verify that **Score recommendations** returns scores. [Chrome extension host permissions](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)

The Worker requires the pilot token and checks the rate limit before sending eligible batches to Jev. The initial threshold is 12 batches per minute in each Cloudflare location. Cloudflare's counters are approximate and each location has its own limit. The deployment profile leaves preview URLs disabled. [Cloudflare rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)

On December 3, 2026, the pause switch and redirect guard went live on the private pilot. Cloudflare confirmed the new version serves all pilot traffic with scoring enabled. The new version rejected an invalid token and returned both scores for all four synthetic IDs. Its settings disable invocation logs and traces and keep Worker error and custom logging available. The November 30 deployment is the rollback reference for this update. [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) · [Cloudflare script settings](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/settings/methods/get/)

### Pause or recover hosted scoring

1. To check the pause locally, run `npm run worker:smoke -- --expect-paused`. It exercises authentication and the 60-second `Retry-After` response without a TypeSafe key.
2. To pause the hosted pilot, set `env.pilot.vars.PILOT_SCORING_PAUSED` to `"1"` in `worker/wrangler.jsonc`. Run `npm run worker:build:hosted`, then `npx wrangler deploy --config worker/wrangler.jsonc --env pilot` to keep the stored secrets. Verify with `npm run worker:smoke:hosted -- --expect-paused` using the hosted origin above. The Worker stops new Jev calls while the extension can still show cached scores. [Cloudflare environment variables](https://developers.cloudflare.com/workers/configuration/environment-variables/)
3. To resume, set the variable to `"0"`, redeploy with the same command, and run `npm run worker:smoke:hosted`. An open extension session can retain its retry timer for up to a minute after the last pause response.
4. If a code change fails, select a known-good Worker version under **Deployments** in Cloudflare. Check its pause setting before rolling back. If credentials have rotated since that version, redeploy the known-good code with the current secrets. [Cloudflare Worker rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

To take the pilot URL offline, disable its `workers.dev` route and keep `workers_dev` disabled in Wrangler for deployments while the route is offline. Rotate the pilot token by updating the dedicated secrets file and redeploying. [Manage workers.dev access](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)

### Hosted pilot scoring allowance

The hosted Worker sets `PILOT_DAILY_TITLE_LIMIT` to 512 title evaluations per UTC day, shared across Cloudflare locations. A single SQLite-backed Durable Object stores the UTC day and count. Each authorized batch reserves capacity for its deduplicated titles before a Jev attempt. Failed attempts still use their reservations, and a batch that needs more capacity than remains gets HTTP `429` with a retry time at midnight UTC. Browser cache hits use no allowance. Direct benchmark calls to Jev use the TypeSafe account separately. [Cloudflare rate limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) · [Durable Object storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)

Overlapping pilot batches with the same token wait for active scoring before reading the browser cache. The later batch sends only titles that still need scores. A batch with no shared titles can proceed immediately. The background checks automatic scoring consent again before sending a queued batch, and the metrics distinguish titles sent to the Worker from cache hits.

On December 4, 2026, Cloudflare created the counter and moved all private pilot traffic to version `18111cd5-45ce-4be8-919a-da38ab3d6b33`. The live smoke test rejected an invalid token and returned both Jev scores for all four synthetic IDs. Cloudflare confirmed the 512-title limit is configured and invocation logs and traces are disabled. Exhaustion and restart behavior were verified in the local Worker runtime.

Run `npm run worker:smoke:budget` to dry-build the hosted profile and repeat the budget check on a local Cloudflare runtime with temporary SQLite storage and a stub Jev endpoint. Its 16-title test allowance covers concurrent reservations, duplicate titles, accounting for a failed Jev call, pausing, and persistence across a runtime restart. It also checks the hosted profile's logging, trace, and preview settings. The smoke test uses fixture credentials and makes zero live Jev calls.

Use `npm run worker:build:hosted` to verify the configuration before deploying. Choose a rollback version that includes `PilotTitleBudget`. To recover code from a version that predates the counter, keep the class export and binding in the recovery deploy so the namespace and counter survive. [Durable Object class exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/) · [Cloudflare Worker rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

## Data handling for release review

The [Chrome Web Store review notes](project-plan.html#store-review) contain the draft listing, reviewer steps, and permission descriptions for the local release. The [privacy policy draft](privacy-policy.html) covers the Shorts-only package.

**Regular-user build (`dist/`).** YouFilter examines YouTube's Home and watch recommendations in the browser to identify Shorts. Chrome stores the filter preferences on the device. The extension sends no recommendation data to YouFilter, Cloudflare, or TypeSafe in this build. Google requires disclosure of local data handling as well as network transfers. [Chrome Web Store user data guidance](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)

**Private scoring pilot.** When a tester clicks **Score recommendations** or enables automatic filtering in a tab, the extension sends up to 16 uncached title strings and temporary batch IDs per request to the scoring Worker. Automatic filtering scores up to four batches of recommendations near the viewport per Home or watch page in that tab. The pilot token authenticates each request. The Worker sends the deduplicated titles, temporary IDs, and scoring instructions to TypeSafe's Jev endpoint using the Worker's TypeSafe credential. The scoring payload has no separate fields for YouTube URLs, video IDs, cookies, or account details. The Worker builds its own request headers and rejects upstream redirects. The Worker code has no persistent title store and does not emit application logs with titles. Cloudflare can process connection metadata. The active pilot has invocation logs and traces disabled. [Cloudflare Workers request handling](https://developers.cloudflare.com/workers/runtime-apis/request/#redirect-handling) · [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)

**Local scoring storage.** Chrome local extension storage holds up to 2,048 title fingerprints with numeric scores and expiry times. A score stops being available 24 hours after it was saved. Expired entries are discarded on the next cache write. Incognito scores use a separate in-memory session cache. The pilot token, metrics, and Blind review titles and labels use Chrome session storage. Preview state is held in the tab and ends when the page refreshes or navigates. A downloaded Blind review file contains titles and labels and stays wherever the tester saves it. A downloaded metrics file contains aggregate counts and timings. [Chrome storage](https://developer.chrome.com/docs/extensions/reference/api/storage#storage_areas)

**Provider retention.** Gary confirmed on December 8, 2026 that TypeSafe enabled Zero Data Retention (ZDR) for the project’s account. TypeSafe documents that ZDR deletes request content after returning the response and describes separate service telemetry such as usage metrics. Use a scoring key from the organization with ZDR enabled for the production Worker. [TypeSafe data handling](https://help.typesafe.ai/articles/5974925716) · [TypeSafe activation instructions](https://help.typesafe.ai/articles/9520184411)

For a Chrome Web Store update, use the shipped build's behavior in the privacy policy and dashboard. Before enabling automatic scoring, describe the purpose and recipients in the listing and show the disclosure and affirmative opt-in in the extension before sending titles. These notes describe the revival builds. Existing v0.2 clients target the original backend. [Chrome Web Store disclosure guidance](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq) · [Chrome Web Store Limited Use policy](https://developer.chrome.com/docs/webstore/program-policies/limited-use)
