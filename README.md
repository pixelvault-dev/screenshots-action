# PixelVault — Upload Screenshots (GitHub Action)

Host CI screenshots (visual-regression diffs, Playwright/Cypress failures, etc.) and test
recordings on [PixelVault](https://pixelvault.dev) and drop them straight into the pull
request — no more digging through zip artifacts.

It uploads matching images into a single **collection** (one CI run) via
`POST /v1/images/batch`, optionally adds recordings to the same collection via
`POST /v1/videos`, then posts or updates a **sticky PR comment** with the results.

## Usage

```yaml
# .github/workflows/e2e.yml
jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write        # needed for the sticky PR comment
    steps:
      - uses: actions/checkout@v4
      # ... run your visual-regression tests ...

      - name: Host failure screenshots
        if: failure()             # upload only when tests fail
        uses: pixelvault-dev/screenshots-action@v1
        with:
          api-key: ${{ secrets.PIXELVAULT_API_KEY }}
          path: test-results
          pattern: "*-diff.png"
          visibility: private
          sign-expires-in: 2592000   # 30 days, the maximum
```

### Recordings (Playwright videos)

GitHub won't play a video hosted elsewhere, so each recording appears in the comment as
its poster image linked to a player, plus a direct MP4 link. Record failures with
`use: { video: "retain-on-failure" }` in `playwright.config.ts`, then add `video-pattern`:

```yaml
      - name: Host failure screenshots and recordings
        if: failure()
        uses: pixelvault-dev/screenshots-action@v1
        with:
          api-key: ${{ secrets.PIXELVAULT_API_KEY }}
          path: test-results
          pattern: "*.png"
          video-pattern: "*.webm"     # Cypress: "*.mp4"
          visibility: private
```

Playwright records WebM, so the action converts each recording to an H.264 MP4 with
ffmpeg. GitHub-hosted Ubuntu runners don't ship ffmpeg; the action installs it with `apt`
(about 20–40 s, only when a non-MP4 recording matched). On other runners, install ffmpeg
before this step. MP4 recordings upload as they are.

Set `PIXELVAULT_API_KEY` (a `pv_live_...` key) as a repository secret.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `api-key` | — (required) | PixelVault API key. Store as a secret. |
| `path` | `test-results` | Root directory searched recursively. |
| `pattern` | `*.png` | Filename glob (`*`, `?`) matched under `path`. |
| `video-pattern` | — (off) | Comma-separated globs for recordings, e.g. `*.webm`. Non-MP4 files are converted with ffmpeg. |
| `collection-type` | `ci_build` | Collection discriminator. |
| `collection-name` | CI run id | Idempotency key — re-running the job reuses the collection. |
| `visibility` | `private` | `private` (signed URLs) or `public`. |
| `expires-in` | — | Deletion TTL for screenshots and recordings, seconds. Blank = permanent. |
| `sign-expires-in` | 7 days | Signature lifetime for private screenshot and recording URLs, seconds (60–2592000). |
| `pr-comment` | `true` | Post/update a sticky PR comment. |
| `comment-key` | — (one per PR) | Keeps a separate sticky comment per key, e.g. `${{ github.run_id }}` for one comment per run. |
| `api-url` | `https://api.pixelvault.dev` | API base URL. |
| `github-token` | `${{ github.token }}` | Token for the PR comment (`pull-requests: write`). |

## Outputs

| Output | Description |
| --- | --- |
| `collection-id` | The PixelVault collection the screenshots were uploaded to. |
| `count` | Number of screenshots successfully uploaded. |
| `video-count` | Number of recordings successfully uploaded. |

## Notes

- **Upload on failure only.** Baselines live in your repo; hosting every green run's
  screenshots wastes storage and quota. Gate the step with `if: failure()`.
- **Private is a paid feature on PixelVault, with a free-plan taste** (up to 100 private
  images at once). Over the cap, private uploads are rejected — use `visibility: public`
  or upgrade. Public hosting is unlimited on free.
- **Private previews in the PR** render via GitHub's image proxy fetching the signed URL;
  use a longer `sign-expires-in` (and the action re-signs on each run) for long reviews.
- **Custom domains.** When the project has a ready custom domain, PR previews use the API-provided `branded_url`; canonical URLs remain the fallback.
- **Share page links.** Each screenshot preview embeds the image itself; a recording shows
  its poster. Clicking a public `img.pixelvault.dev` preview opens its share page
  (`pixelvault.dev/i/...`, a player for recordings); private (signed) and custom-domain
  previews link to the file itself.
- **Recording size.** Each recording goes up in one request, so it must be under 100 MB
  after conversion and within your plan's video limit (25 MB on free). Failure videos are
  usually far smaller.
- **Batching.** More than 50 files are split into multiple requests into the same
  collection automatically. Partial failures are reported in the comment, not fatal.
- **Idempotent.** Re-running a job upserts the same collection (`collection-name`), so the
  sticky comment updates in place instead of stacking. A retried upload of the same
  recording in the same run attempt returns the first upload instead of duplicating it.
- **One comment per PR, or per run.** By default every run on a pull request rewrites the
  same comment, so it shows the latest run only; earlier runs stay in their own
  collections. To keep each run's results visible (a failing run next to its fix), set
  `comment-key: ${{ github.run_id }}`; a re-run of the same run still updates its comment.
  The comment's footer names the collection, so you can tell runs apart.
- **Link lifetime.** Private screenshots and recordings are signed for 7 days unless you
  set `sign-expires-in` (up to 30 days). A re-run signs fresh links.

## Development

Zero runtime dependencies — `upload.mjs` uses only the runner's Node built-ins (`fetch`,
`Buffer`, `fs`). No build step, nothing to bundle. Test locally by setting the `INPUT_*`
and `GITHUB_*` environment variables and running `node upload.mjs`.

## License

[MIT](./LICENSE) · by PixelVault
