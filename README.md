# MINTED render worker

Makes each slab token's media: a 1500 px JPG still of the slab's front (the token's `image`) and an 8 second,
1080 px, 24 fps MP4 of the slab holding on its front and making one eased turn, looping seamlessly (its
`animation_url`). A cancelled card gets one plain NO CARD still and no video.

For a card the still goes public first: as soon as it is rendered (about 2 minutes on a GitHub runner) the worker
uploads it and reports `still-done`, and the token shows the slab's own front; the video follows (about 19 minutes
more on a runner, measured on mainnet slab 1) and `done` adds it. Until the still exists the token has no image at
all (owner decision, 7 Dec 2026: no generic placeholder stills). If the early still fails (for example the server
does not have `still-done` yet), the worker logs it and goes on: the still is then uploaded with the video, as
before.

It draws nothing itself. It opens the site's own render page (`https://mnted.xyz/render/spin.html`, which uses the
same `slab.js` and `slab3d.js` as the cert page) in headless Chrome, captures every frame and encodes with ffmpeg.
So a render always matches what the site shows, and a site deploy that changes the slab's look changes the
renderer version (a hash of the page and its scripts), which the owner can re-render for when they choose.

This folder is meant to be pushed, as it is, to its own **public** GitHub repository. It holds two files that
matter: `slab-worker.mjs` and `.github/workflows/render.yml`. No secrets, no database key, no site code.

## How it fits

```
create-order / sync (orders server)          render-jobs (orders server)              this repository
  card stored or changed  ──trigger──▶  slab_renders queue
  renders queued, nobody working ── repository_dispatch "render" ──────────────────▶  workflow starts
                                       claim ◀──────────────────────────────────────  slab-worker.mjs
                                       upload-urls (signed, one per file) ◀─────────  renders the still, uploads it
                                       still-done ──▶ OpenSea refresh (mainnet) ◀────  reports the still
                                                                                      renders the video, uploads it
                                       done ──▶ OpenSea refresh (mainnet) ◀──────────  reports
token metadata (metadata function) serves the newest finished render of the card as it is now, else the newest
published still of it (no video yet), else no image at all
```

The worker holds only `RENDER_WORKER_SECRET`. With it, it can claim a job (public fields: collection, token id,
ink, cert, run and number, the art's public URL), get signed upload URLs for one content name per claim, publish
the still early, and mark the job done or failed under that claim. It cannot read orders, wallets, emails or addresses.

**If the worker secret leaks** (it is in this repository's Actions secrets and on the Mac), whoever holds it can
claim queued jobs, which delays them (three tries each), and for a job it holds, upload one JPG and one MP4 that
become that slab's token media. The bucket takes image and MP4 types only, 30 MB a file at most, and nothing
stored can be overwritten; `still-done` and `done` check the files are stored with the right type first. It cannot touch a slab
that has no queued job. What to do: make a new secret, set it in both places (step 3 and step 5 below), then
requeue what was rendered while it was out (`select render_requeue('{"all":true}')` in the SQL editor).

**What the dispatch token can do.** `GITHUB_DISPATCH_TOKEN` (step 5) has Contents read and write on this repository
only. Anyone holding it could change `slab-worker.mjs`, which the workflow runs with the worker secret, so treat it
like the worker secret. It is kept with the server's other secrets on Supabase, next to the service role key, which
is the more powerful key there anyway.

## Set it up (the owner, once)

Do this **after** the server side is live, or the test run in step 6 fails: the site serves
`render/spin.html`, migrations 0006 and 0014 are applied, the `slab-media` bucket exists,
and the `render-jobs` function is deployed with `RENDER_WORKER_SECRET` set (server/README.md, "Rolling out 0006").

1. **Create the repository.** On GitHub: New repository, name `minted-render` (any name works), **Public**,
   no README, no .gitignore, no licence. Then put three files in it, keeping their folders:
   `slab-worker.mjs`, `README.md` and `.github/workflows/render.yml`.
   - **With GitHub Desktop** (no command line): File, Add local repository, choose
     this `render-worker` folder, say yes to "create a repository here", commit, then Publish
     repository and **untick "Keep this code private"**.
   - **With the terminal** (HTTPS, no SSH key needed; GitHub asks you to sign in in the browser, or use
     `gh auth login` first):
     ```sh
     cd render-worker   # inside the minted repository
     git init -b main
     git add slab-worker.mjs README.md .github/workflows/render.yml
     git commit -m "MINTED render worker"
     git remote add origin https://github.com/<your-github-name>/minted-render.git
     git push -u origin main
     ```
   - **Not with drag and drop in the browser:** Finder hides the `.github` folder, so the workflow is easily left
     out. If you do use the web uploader, check afterwards that the repository shows `.github/workflows/render.yml`.
2. **Make the worker secret** (32 or more random characters) on your own machine, for example
   `openssl rand -hex 32`, and keep it in your password manager. Do not paste it anywhere else.
3. **Add the repository secrets.** In the repository: Settings, Secrets and variables, Actions, New repository
   secret:
   | name | value |
   | --- | --- |
   | `RENDER_API_URL` | `https://<project-ref>.supabase.co/functions/v1/render-jobs` |
   | `RENDER_WORKER_SECRET` | the secret from step 2 |

   Repository **variables** (same page, Variables tab): `SITE_URL`, **required**: the site whose render page is
   filmed, `https://mnted.xyz` for mainnet or the test site's URL for Sepolia. The workflow stops at its first step
   if it is unset or `<SITE_URL>/render/spin.html` does not load. `CHROME_NO_SANDBOX` (optional) only as described
   under "If Chrome will not start". One repository serves one server (it has one `RENDER_API_URL`): the mainnet
   server gets its own repository, set up by `ops/launch/render-setup-mainnet.sh` in the main MINTED repository (ops/launch/4-render.md).
4. **Turn Actions on.** Actions tab: if GitHub asks, "I understand my workflows, go ahead and enable them". Under
   Settings, Actions, General: "Allow all actions" or at least GitHub-authored actions (it uses
   `actions/checkout` and `actions/setup-node`, pinned to exact commits), and leave "Fork pull request workflows"
   off (the workflow has no pull request trigger anyway).
5. **Let the server wake it.** Create a fine-grained personal access token (GitHub, Settings, Developer settings,
   Fine-grained tokens): repository access "Only select repositories" with `minted-render` only, permission
   **Contents: Read and write** (that is what `repository_dispatch` needs), and an expiry. **Put the expiry date in
   your calendar**: when the token expires the server's wake-ups fail quietly (sync logs
   `render: dispatch answered 401`) and renders wait until you run the workflow by hand or renew the token.
   Then on the Supabase project (Edge Functions, Secrets) set:
   | name | value |
   | --- | --- |
   | `RENDER_WORKER_SECRET` | the same secret as in step 3 |
   | `GITHUB_DISPATCH_TOKEN` | the fine-grained token |
   | `RENDER_REPO` | `<your-github-name>/minted-render` |

   Without `GITHUB_DISPATCH_TOKEN` and `RENDER_REPO` nothing is woken; renders then wait until you run the
   workflow by hand or run the worker on the Mac.
6. **Try it.** Actions, render, Run workflow (optionally with one cert). The log shows each job; the result is
   at `https://<project-ref>.supabase.co/storage/v1/object/public/slab-media/<chain>/<contract>/<slab>/<hash>.jpg`
   and in the token's metadata. The first run also tells you how long a slab takes on a runner (the log line
   `video: 192 frames ... ms/frame`); please note it, the estimate below is not yet measured.

### If Chrome will not start

The workflow keeps Chrome's sandbox on (the render page loads NFT art from other hosts) and turns off the Ubuntu
setting that blocks it. If a run still fails with "Chrome did not start", add the repository variable
`CHROME_NO_SANDBOX` = `1` and run it again. That works, but Chrome then has no sandbox around third-party art.

## Run it on the Mac (fallback and backfill)

Needs Node 22+, Google Chrome and ffmpeg (`brew install ffmpeg`). On a Mac it uses the GPU (Metal): a whole slab
takes about 55 to 60 seconds (measured on an M3 Pro) instead of the 10 to 25 minutes a GitHub runner's CPU
renderer is expected to need.

```sh
export RENDER_API_URL=https://<project-ref>.supabase.co/functions/v1/render-jobs
export RENDER_WORKER_SECRET=...            # from your password manager
node slab-worker.mjs                       # the whole queue
node slab-worker.mjs --once                # one job
node slab-worker.mjs --card 00120007       # that cert's queued job only
```

Render one slab to a folder without any server (for checking the look):

```sh
cat > job.json <<'JSON'
{ "kind": "card", "collection_key": "bayc", "collection": "Bored Ape Yacht Club", "token_id": "8",
  "art": "https://mnted.xyz/assets/bayc-8.png", "ink": "light", "cert": "00030007", "run": 3, "number": 7 }
JSON
node slab-worker.mjs --local --payload job.json --out ./out          # out/still.jpg and out/loop.mp4
node slab-worker.mjs --local --payload job.json --out ./out --site http://localhost:4176   # against a local site
```

`{"kind":"nocard","label":"NO CARD"}` (with or without a collection and token) makes a NO CARD still. The three
generic stills on the site (`render/no-card-yet.jpg`, `render/card-ordered.jpg`, `render/no-card.jpg`) were made
this way with the labels `NO CARD YET`, `CARD ORDERED` and `NO CARD`. Token metadata no longer uses them (since
7 Dec 2026 a slab with no render of its own has no image); they stay on the site only because metadata a
marketplace cached before then may still point at them.

Options: `--site <url>`, `--gl swiftshader|gpu` (default: gpu on macOS, swiftshader elsewhere), `--keep` (keep
the frames), `--work <dir>`, `--budget <minutes>` (queue mode; default 150: it starts no job it does not expect to
finish inside that), and in local mode `--only still|video` and `--frames <n>` for a short test loop.

## What it makes

| file | what |
| --- | --- |
| `<hash12>.jpg` | 1500 x 1500, straight on, the slab 88% of the height, on #0A0A0B with the site's soft glow. Drawn at 3000 px and downscaled (lanczos). About 80 to 150 KB. |
| `<hash12>.mp4` | 1080 x 1080, H.264 High, yuv420p, CRF 20, faststart, no audio, 24 fps, 192 frames (8 s): 2.5 s on the front, then one eased 360 degree turn. Frame 0 is the still, framed the same (so a marketplace swapping image for video shows no jump), and the last frame runs into the first. The turn's perspective grows the slab to about 96% of the height. Drawn at 2160 px and downscaled. About 0.9 to 1.2 MB. |

`hash12` is the first 12 hex characters of the sha256 of everything drawn (art snapshot hash, ink, cert, run,
number, label, renderer version, generation), so a URL never changes content and a re-render always gets a new
URL. Files are uploaded once and never overwritten.

## Limits and notes

- A GitHub-hosted runner has no GPU, so Chrome draws with SwiftShader on the CPU. Measured on an M3 Pro with
  SwiftShader: about 1.9 s a frame at 2160 px. A runner is slower; expect 10 to 25 minutes a slab (the 60 frames
  of the front hold are drawn once and copied). Not yet measured on a real runner. A public repository's
  minutes are free.
- The workflow has a 180 minute limit and the worker a 150 minute budget: it starts a job only if the slowest job
  so far (30 minutes before the first) still fits. Whatever is left waits for the next wake-up (the server wakes
  it again once nobody has claimed a job for 15 minutes).
- A job that dies mid-render is handed out again after 30 minutes (with a new claim token, so the dead worker can
  no longer finish or fail it), three tries in all, then marked failed (`render_stats` in SQL lists failures;
  `render_requeue` queues a card again). The server also wakes the worker for such a job. A retry renders the same
  content name, so a still (or video) an earlier try stored is not uploaded again: `upload-urls` marks it
  `stored: true`, and an upload refused as a duplicate (409, or 400 "Duplicate") counts as stored. A still the
  earlier try published stays on the token meanwhile.
- A slab that takes a runner more than 30 minutes would be handed out again while still rendering, if a second
  worker (the Mac) runs at the same time; only one of the two results is kept. Measure on the first run.
- Fonts: the card's type comes from the site (its own font files and Google Fonts), fetched by the page.
- A token with no art and black ink is drawn on a light panel (the site draws a dark one, on which black type
  cannot be read); a name too long for the card's name tab is left off the tab, which then shows the number only.
- Seen from behind during the turn, the label shows through the clear case mirrored, as on the site.
- Animated art (some XCOPY pieces) is drawn from its first frame, as the site does.
