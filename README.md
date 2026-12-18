# gerrithub-ci

A Cloudflare Worker that runs GitHub Actions for changes under review on [GerritHub](https://review.gerrithub.io), and votes `Verified` on them. GitHub holds no GerritHub credentials.

```text
GerritHub ── webhook ──▶ Worker ── repository_dispatch + ticket ──▶ GitHub Actions
    ▲                     ▲  │                                        │
    │                     │  └─ verifies the OIDC token and ticket ◀──┤ vote job: result + ticket,
    └──── Verified ±1 ────┘     (Worker's own Gerrit account)          │ signed in with GitHub OIDC
```

- **`POST /gerrit/<WEBHOOK_SECRET>`:** GerritHub's `webhooks` plugin posts its events here. The Worker decides which events should run CI. It sends `repository_dispatch` to the GitHub repository GerritHub mirrors, with a **ticket**: an HMAC-signed record of the project, change, patch set, revision and repository.
- **`POST /vote`:** the workflow's `vote` job posts its result and the ticket here, with a GitHub Actions OIDC token as its bearer token. The Worker votes only if three things check out:
  - The token is signed by GitHub and meant for this Worker: its issuer, audience and expiry are checked.
  - The token comes from the expected workflow file, on the expected branch, in the repository the ticket names, from a `repository_dispatch` run.
  - The ticket is one the Worker signed, less than 12 hours ago.

  It then votes with its own Gerrit account. A valid token can't vote on a change the Worker didn't send to CI. Only the trusted workflow on the default branch can vote at all.

## What runs

- **A new patch set** runs when its uploader is in `TRUSTED`.
- **Anyone else's patch set** runs when a trusted reviewer comments `recheck` on it. Untrusted code never reaches CI unless a maintainer asks for it.
- **Other events, and projects missing from `PROJECTS`,** are acknowledged and ignored with a 200, so Gerrit doesn't retry them.
- **Events it will act on** are answered 202 at once; confirming and dispatching happen afterwards, in the background. The webhooks plugin retries any delivery slower than its socket timeout, and every retry would dispatch another run, so the Worker never makes it wait.
- **Repeat deliveries are dropped.** GerritHub runs several Gerrit nodes and each node's webhooks plugin posts every event, so one event arrives about five times within a few seconds. Before confirming with Gerrit, the Worker claims the event in a Durable Object named after it (event type, project, change, patch set and revision, plus for a comment the author, the text and Gerrit's `eventCreatedOn` timestamp, so a second `recheck` later still runs). The first delivery proceeds and the rest are logged as duplicates and ignored. An object keeps its claim for 10 minutes, then deletes all its storage; set `DEDUPE_WINDOW_SECONDS` to change that. If the claim can't be made, the Worker dispatches anyway, since a duplicate run is better than none.
- **If Gerrit or GitHub fails,** the Worker retries twice itself, after 1 and 4 seconds, then gives up. A GitHub client error other than 429 isn't retried. The outcome of each event is in the Worker's logs (`npx wrangler tail`, or the dashboard under Workers → gerrithub-ci → Logs), and a maintainer can comment `recheck` to try again.

**Events are confirmed with Gerrit.** The webhooks plugin can't sign its requests, so an event is only a hint. Before dispatching, the Worker fetches the change from Gerrit's REST API as the bot account, and checks the event against it:
- **The patch set:** the revision, patch set number, ref and project must all match the event.
- **For a new patch set:** Gerrit's record of the uploader must be trusted.
- **For a recheck:** Gerrit must show a trusted reviewer's `recheck` on that patch set.

Someone who learned the webhook URL could only make the Worker re-check real events; they couldn't get CI to run untrusted code, or the bot to vote on it. Events Gerrit doesn't confirm are dropped, and the Worker logs why.

In the workflow, the job that runs the change's code gets no secrets and can't request an OIDC token. Only the `vote` job has `id-token: write`.

## Muse review (optional)

A review job can ask an LLM to review the patch set without ever holding the LLM key. The Worker mints a short-lived token for the run, proxies the LLM calls, and posts the review to Gerrit:

```text
review job ── OIDC + ticket ──▶ POST /muse-token ── ephemeral token (30 min, this ticket only)
review job ── ephemeral token ─▶ /v1/* and /muse-code/* ──▶ LLM API (Worker swaps in LLM_API_KEY, streams SSE back)
review job ── OIDC + ticket ──▶ POST /review {review, codeReview} ──▶ Gerrit setReview
GitHub ── workflow_job events ─▶ POST /github-webhook ── tracked forward-only
GitHub ── workflow_run completed ─▶ POST /github-webhook ── run's tokens revoked, state deleted
```

- **`POST /muse-token`:** like `/vote`, it checks the OIDC token (issuer, audience, expiry) and that the token's workflow and repository match the ticket. It answers `{token, expires_in, expires_at}`. The token is bound to the repo, ticket, change, patch set and run, and dies with its own expiry whatever else happens. For a `TRIVIAL_REBASE` or `NO_CHANGE` ticket there is identical code to review, so it answers `409` instead and the review job exits before any LLM call; verify CI still runs and votes as usual.
- **`/v1/*`:** forwards any method, path and query to `LLM_BASE_URL` (default `https://api.meta.ai/v1`), replacing the caller's bearer token with `LLM_API_KEY`. Request and response bodies stream through untouched, so SSE works. It accepts only ephemeral tokens; a GitHub OIDC token is rejected. Without `LLM_API_KEY` it answers 501.
- **`/muse-code/*`:** the same proxy under the same rules, for Muse Code's model catalog (`GET /muse-code/models`, which Muse requests at the host's root before any model call). It forwards to the origin of `LLM_BASE_URL` plus the path, so `/muse-code/models?x=1` goes to `https://api.meta.ai/muse-code/models?x=1`. Paths that could climb out of `/muse-code/` (dot segments, encoded slashes) are refused with 400.
- **`POST /github-webhook`:** GitHub `workflow_job` and `workflow_run` events, checked against `GITHUB_WEBHOOK_SECRET` (`X-Hub-Signature-256`). Each run's jobs are tracked forward-only (`queued` → `in_progress` → `completed`) in a Durable Object named after the run, so every isolate sees the same state. When the run completes, its tokens are revoked and its job markers deleted — revocation waits for the run, not a job, because the review job runs after the verify job and revoking early would lock it out of the proxy. Retried or out-of-order deliveries change nothing. Every entry expires with the token lifetime anyway, so a missed completion can't linger.
- **`POST /review`:** like `/vote`, it checks the OIDC token and ticket, then posts `review` markdown to the ticket's revision with `setReview`. The body takes a `codeReview` vote (`1` for looks-good, `-1` for needs-work, `0` or absent for no vote) and an optional `comments` array of `{path, line?, range?, message}` inline notes, grouped by path for Gerrit. A comment with no position lands as a file-level note; a range without a line ends where the range ends. A comment can also reply to an earlier thread: `in_reply_to` (a Gerrit comment id, `xxxxxxxx_xxxxxxxx`), `unresolved` (boolean, `false` resolves the thread) and `patch_set` (a positive integer up to the ticket's patch set, default the ticket's) are passed through to Gerrit. Gerrit only takes a reply on its parent's patch set, so a comment with an earlier `patch_set` must have `in_reply_to`; new comments go on the ticket's patch set. The review itself (message, vote, the current patch set's comments) is posted first; the replies for each earlier patch set then go in one comments-only `setReview` to `/revisions/{patch_set}/review`, with no label or message. If one of those fails, nothing is undone and the answer is `502` naming the patch sets that failed. An empty `comments` array means no comments. At most 100 comments of 8 KiB each, across all patch sets.

The Worker never logs keys, tokens, prompts, reviews or diffs — the proxy never reads a body, and the webhook log names only the run and job.

To use it, set `LLM_API_KEY` (and `GITHUB_WEBHOOK_SECRET`, plus a webhook on the mirror repository pointing at `/github-webhook`, subscribed to `Workflow jobs` and `Workflow runs`), and give the review job `id-token: write`. It mints its token like the `vote` job does, then calls the LLM through `$WORKER/v1/...` and posts the result:

```yaml
  review:
    needs: verify
    if: always() && github.event.client_payload.change_kind != 'TRIVIAL_REBASE' && github.event.client_payload.change_kind != 'NO_CHANGE'
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    steps:
      - name: Review the patch set
        env:
          TICKET: ${{ github.event.client_payload.ticket }}
          WORKER: ${{ vars.GERRITHUB_CI_URL }}
        run: |
          token=$(curl -fsS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
            "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=gerrithub-ci" | jq -r .value)
          code=$(curl -s -o token.json -w '%{http_code}' -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
            --data "$(jq -n --arg ticket "$TICKET" '{ticket: $ticket}')" "$WORKER/muse-token")
          if [ "$code" = 409 ]; then echo "nothing new to review"; exit 0; fi
          test "$code" = 200
          ephemeral=$(jq -r .token token.json)
          # ... call "$WORKER/v1/..." with "Authorization: Bearer $ephemeral",
          # keep the review, then post it:
          jq -n --arg ticket "$TICKET" --arg review "$REVIEW" '{ticket: $ticket, review: $review}' |
          curl -fsS -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
            --data @- "$WORKER/review"
```

## Claude Code review (optional)

The Worker can start a [Claude Code routine](https://code.claude.com/docs/en/routines) for each new patch set, to review it and post the review to Gerrit. A routine is a saved Claude Code session on claude.ai (a prompt, a repository and an environment) that [can be started over HTTP](https://platform.claude.com/docs/en/api/claude-code/routines-fire) with a token that can start that routine and do nothing else.

- **What fires it:** a new patch set from a trusted uploader, once Gerrit has confirmed it, unless Gerrit calls it `TRIVIAL_REBASE` or `NO_CHANGE`. A `recheck` never fires it: the routine's session can post to Gerrit as the bot account, so a stranger's code doesn't get one just because a maintainer asked for CI.
- **What it sends:** only what Gerrit confirmed, one value per line after a sentence naming the change: `CHANGE`, `PATCHSET`, `REVISION`, `PROJECT`, `KIND` and `URL`, the patch set's page. Never the commit message or anything else the uploader wrote.
- **Retries:** the endpoint has no idempotency key, so the Worker retries only a `429` or `503`, which made no session. Any other failure is logged and dropped; CI is dispatched either way.
- **The token** goes only to `https://api.anthropic.com/v1/claude_code/routines/<id>/fire`; a `ROUTINE_FIRE_URL` anywhere else is refused, and logged.

The review itself, and how it is posted, is the routine's business: the Worker only starts it. To set it up, create the routine at [claude.ai/code/routines](https://claude.ai/code/routines), add an **API** trigger to it and generate its token, then:

```sh
npx wrangler secret put ROUTINE_FIRE_URL     # the URL the API trigger shows
npx wrangler secret put ROUTINE_FIRE_TOKEN   # its token, shown once
```

## Set up

1. **Create a GitHub App** to send the dispatches, under Settings → Developer settings → GitHub Apps.
   - **Permissions:** Repository → Contents: **Read and write**, which `repository_dispatch` needs. Metadata: read is added automatically. Nothing else.
   - **Webhook:** turn it off.
   - **Installation:** only on the mirror repository.
   - **Settings to copy:** note the App ID for `GITHUB_APP_ID`, and generate a private key. GitHub's `.pem` (PKCS#1) works as-is.

   For each dispatch, the Worker signs an app JWT and exchanges it for an installation token limited to that one repository and Contents: write. It caches the token until shortly before it expires. No personal token is involved.

2. **Deploy the Worker.** Every setting is a Worker secret, so this repository holds nothing about your deployment and anyone can deploy it as it is. `wrangler.toml` lists them all, with the optional ones and their defaults.

   ```sh
   mise install          # Node, from mise.toml
   npm ci
   npx wrangler deploy   # the first deploy creates the Worker; it ignores every event until configured
   npx wrangler secret put GITHUB_APP_ID         # the App ID from step 1
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY < app.pem   # the key from step 1
   npx wrangler secret put PROJECTS              # e.g. {"go-valkyrie/vali-scheme": "go-valkyrie/vali-scheme"}
   npx wrangler secret put TRUSTED               # e.g. ["your-gerrit-username"]; prefer usernames, as Gerrit may hide emails
   npx wrangler secret put WEBHOOK_SECRET        # a long random string
   npx wrangler secret put TICKET_SECRET         # another long random string
   npx wrangler secret put GERRIT_USER           # the GerritHub bot account
   npx wrangler secret put GERRIT_HTTP_PASSWORD  # its HTTP password
   ```

   Secrets take effect without redeploying, and later deploys keep them.

3. **Point GerritHub at it.** As project owner, add `webhooks.config` to the project's `refs/meta/config`:

   ```ini
   [remote "gerrithub-ci"]
     url = https://gerrithub-ci.<account>.workers.dev/gerrit/<WEBHOOK_SECRET>
     event = patchset-created
     event = comment-added
     sslVerify = true
   ```

   ```sh
   git fetch origin refs/meta/config:meta-config && git checkout meta-config
   # add webhooks.config, commit
   git push origin HEAD:refs/meta/config
   ```

   The plugin can't send an auth header, so the secret is part of the URL.
   - **Keep it private:** by default only project owners and Gerrit administrators can read `refs/meta/config`. Check that the project's Access page grants no **Read** on `refs/meta/config` to Registered or Anonymous Users.
   - **`sslVerify = true` matters:** GerritHub's default is false, so without it the URL could be sent to an impostor.
   - **If it leaks:** change `WEBHOOK_SECRET` and the `url` together. Since events are confirmed with Gerrit, a leaked URL can't run untrusted code in the meantime.

4. **Add a `Verified` label** to the project's `project.config` on `refs/meta/config`, if it doesn't have one. Grant the bot account permission to vote it.

5. **Add the workflow.** Copy `templates/gerrit-verify.yml` to `.github/workflows/` on the mirror's default branch, and replace its `Check` step with the repository's checks. Set the repository variable `GERRITHUB_CI_URL` to the Worker's URL. It's a variable, not a secret.

   The Worker accepts votes only from that workflow file on that branch. To change either, set the `WORKFLOW` or `BRANCH` secret.

## Develop

```sh
mise run check   # type-check and test
mise run dev     # wrangler dev; put secrets in .dev.vars
```

## Licence

MIT
