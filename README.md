# @evolving-edge/ee-cdn-cli

Publish a static site to the [Evolving Edge](https://www.evolvingedge.ai) CDN.

Your build is packaged into a single content-addressed `.ee` workload and sent
to the control plane. Edge nodes resolve your domain to that content hash and
serve it, sourcing bytes from peer nodes in-region before falling back to
origin.

Three ways in: a CLI for any generator, a GitHub Action that wraps it, and an Astro integration.

## CLI

Works with anything that emits a directory — Hugo, Eleventy, Jekyll, Zola,
Publii, hand-written HTML.

```bash
npx @evolving-edge/ee-cdn-cli ./public --domain blog.example.com --project proj_abc
```

```
ee-deploy [directory] --domain <host> [options]
ee-deploy [directory] --preview | --branch <name> | --pr <number> [options]

  --preview                Deploy without changing any domain; print the preview address.
  --branch <name>          A preview at the branch's own address. Implies --preview.
  --pr <number>            A preview at the pull request's own address. Implies --preview.
  --project <id>           Project ID. Required if your token is project-scoped.
  --level <0|1|2>          Encryption level. Default 0.
  --key <key>              Level 1: the key from the content's first deploy.
  --trailing-slash         Redirect /about to /about/.
  --clean-urls             Serve /about from about.html.
  --images <webp|avif|off> Convert JPEG and PNG images while packaging.
  --image-host <host>      Another host the site is served from (repeatable).
  --image-report <path>    Write the conversion report as JSON.
  --image-max-width <px>   Scale images wider than <px> down to that width.
  --builder-version <v>    Pin ee-builder instead of using "latest".
  --dry-run                Package but do not upload.
  --help                   Everything else.
```

**The directory is optional.** Without it, `ee-deploy` finds the build output from the project itself (`package.json` dependencies or the generator's config file): Astro, Next.js static export, Nuxt, SvelteKit, Docusaurus, VitePress, Gatsby, Hexo, Eleventy, Hugo, Jekyll, MkDocs, mdBook, Sphinx, Zola and Vite. It prints what it chose (`Deploying ./dist (detected: Astro)`), and it never guesses: with no match, two matches, or no `index.html` in the folder, it stops and asks for the directory.

**Routing flags.** Most generators link to `/about` while writing `about/index.html`; `--trailing-slash` makes the edge redirect `/about` to `/about/`. Generators that write `about.html` instead (Quartz, Observable Framework, vite-ssg, VitePress with `cleanUrls`) want `--clean-urls`. Each flag writes its line into the output's `_redirects` (creating the file if needed), so the setting travels with the bundle. A site whose own `_redirects` already sets the pragma keeps its value, `off` included.

**Image conversion.** `--images webp` (or `avif`) has ee-builder convert the site's JPEG and PNG images while packaging and rewrite every page, stylesheet, feed, `_redirects` and `_headers` reference to the new names; an image it cannot rewrite every reference to stays as it is, with the reason in the report. Lossy formats store a re-encoded copy of each photo (PNGs are lossless by default). `--domain` always counts as the site's own host, so absolute URLs on it are rewritten; add any other host the site is served from with `--image-host`, once per host. ee-builder prints a readable report on stderr, and `--image-report` also writes the whole report as JSON. `--images off` overrides an `"images"` setting in the site's `ee.jsonc`, which otherwise applies on its own. Image options need an ee-builder with the `-images` flag (`ee-builder -h` lists it); the CLI checks before packaging and stops with a message if the builder is older. It checks too when no option is given but the site's `ee.jsonc` turns conversion on (`"images"` set to `webp`, `avif` or an object), since an older builder would ignore that setting and package the images unconverted. To deploy with such a builder without converting, set `"images": "off"` in `ee.jsonc` (or remove it) and pass no image option, since `--images off` is itself a flag an older builder lacks. The ee-builder published on 2026-10-23 (`c64bedcb850a`) and later have image conversion; with an older one, build ee-builder from source and pass it with `--builder`. See [docs/image-conversion.md](https://github.com/evolving-edge/ee-cdn/blob/main/docs/image-conversion.md) in ee-cdn for what converts, what is left alone and why.

**Resizing images.** `--image-max-width 2560` has ee-builder scale every JPEG and PNG wider than 2,560 pixels down to 2,560 wide while packaging, keeping the aspect ratio, before any conversion. **It changes the image files that are deployed**: each keeps its name and format but is re-encoded smaller (JPEG at quality 85, PNG losslessly). Your build output and repository are never written to. Nothing is enlarged, a result that isn't smaller is discarded, and images it can't handle safely (animated PNGs, CMYK, colour profiles other than sRGB) are left as they are; GIF and SVG are never touched. It is off unless given. With `--images`, the resized files are what gets converted. The log lists each resized image with its size before and after. Pages are not changed, so a `srcset` width (`photo.jpg 4000w`) or an `og:image:width` still states the original width; pick a limit at or above the widest one your generator writes. It needs an ee-builder with the `-image-max-width` flag, which came after image conversion; the CLI checks before packaging. It doesn't lift the package size limit on its own: a site's many smaller images still count.

**Redeploys and rollbacks.** Before uploading, the CLI asks the control plane whether the content is already stored. When it is, at the same level, for your project, nothing is uploaded: the stored copy is deployed to the domain as it is ("Already stored at Level N: nothing uploaded"). That is what makes a redeploy of unchanged content, or a rollback to an earlier build, work at Levels 1 and 2, whose packages differ on every build. Content stored at another level is refused ("already stored at Level N"), and Level 2 content is deployed this way only while the control plane holds its secret. A Level 1 site needs the key from its first deploy, the value after `#key=` in its links, because that key is what visitors already have: pass it with `--key` (or `EE_CDN_LEVEL1_KEY`). Without it, or with a key that doesn't open the stored content, the deploy stops and says so; it never hands out a new key for content stored under another one.

**Pin ee-builder in CI.** By default the CLI downloads the latest `ee-builder` and records its checksum in `.ee-builder-lock.json`. With "latest" plus a committed lockfile, every new builder release fails the deploy with a checksum mismatch, by design. Pin a version instead (`--builder-version` or `EE_BUILDER_VERSION`, using the label from the "Upload ee-builder to CDN" run summary), and commit the lockfile.

The deploy token comes from the portal (Workload → Deploy Tokens) and is read
from `EE_CDN_TOKEN`; `EE_CDN_PROJECT_ID` and `EE_CDN_BUILD_ID` supply defaults
for `--project` and `--build`.

**Publii**: set deployment to *Manual*, which writes the site to a folder, then
point `ee-deploy` at that folder.

## Moving from Netlify

`ee-migrate` reads your site's `netlify.toml` and writes the `_redirects` and `_headers` files Evolving Edge reads, and a GitHub Actions workflow that builds and deploys the site:

```bash
npx --package=@evolving-edge/ee-cdn-cli ee-migrate ./my-site
```

```
ee-migrate [folder] [options]

  [folder]               The folder holding netlify.toml. Default: the current folder.
  --strict               Exit 1 if any setting was dropped.
  --report <path>        Where to write the JSON report.
  --redirects <path>     The existing _redirects to add the rules to, when there is more than one.
  --headers <path>       The existing _headers to add the rules to, when there is more than one.
  --no-workflow          Don't write the deploy workflow.
  --workflow <path>      Where to write the deploy workflow instead.
  --domain <domain>      Write this domain into the workflow instead of reading EE_CDN_DOMAIN.
  --project <id>         Write this project ID into the workflow instead of reading EE_CDN_PROJECT_ID.
  --secret <NAME>        Read this build variable from a repository secret. Repeatable.
  --plain <NAME>         Write this build variable's value into the workflow. Repeatable.
  --builder-version <v>  Pin ee-builder instead of using "latest".
  --help                 Everything else.
```

It prints what was carried over, each setting it dropped with its line in `netlify.toml` and the reason, and what is left for you to do, such as variables set in Netlify's dashboard. The same report is written as JSON to `ee-migrate-report.json` beside `netlify.toml`, or to a temporary file named in the summary when that would put it inside the deploy folder.

**Where the files go.** A site that already has a `_redirects` or `_headers` file keeps its own rules, and the translated ones are added after them, in a block marked `ee-migrate`, since Netlify reads `_redirects` before `netlify.toml`. Running `ee-migrate` again replaces that block. With no existing file, the files go into the deploy folder (`publish`) when there is no build command, and beside `netlify.toml` otherwise; then move them into the folder your generator copies into its output (`static/` for Hugo, `public/` for Astro and Vite).

**The deploy workflow.** The build settings (`command`, `base`, `publish` and `environment`, with `[context.production]`'s values used over `[build]`'s) become `.github/workflows/ee-deploy.yml` at the root of the git repository holding the folder. It builds the site the way Netlify did for production deploys and deploys it with [`evolving-edge/deploy-action`](https://github.com/evolving-edge/deploy-action) on every push to the default branch.

- **Where it builds:** as on Netlify, `base` is relative to the repository root; with no `base`, the build runs in the folder holding `netlify.toml`.
- **Toolchains:** Node, at the version the site names, and Hugo are set up. Any other tool (make, Python, Ruby and others) is named in the summary and marked in the workflow for you to add.
- **Domain, project and token:** read from the repository variables `EE_CDN_DOMAIN` and `EE_CDN_PROJECT_ID` (or the values `--domain` and `--project` give) and the secret `EE_CDN_TOKEN`. The summary prints the `gh` commands that create them.
- **Build variables:** one whose name holds `TOKEN`, `KEY`, `SECRET`, `PASSWORD` or `AUTH`, or whose value looks like a credential, is read from a repository secret of the same name, given only to the install and build steps, and the summary says to rotate it, since it's committed in `netlify.toml`. `--secret` and `--plain` override that for one variable. Values are never printed or put in the report; names are, since the workflow holds them anyway.
- **An existing file:** a workflow ee-migrate wrote for the same `netlify.toml` is replaced on the next run, as long as nobody has edited it since. If `ee-deploy.yml` is there and ee-migrate didn't write it, wrote it for another site in the repository, or it has been edited, nothing at all is written; name another file with `--workflow` (and copy your edits across), or skip the workflow with `--no-workflow`.

With `--no-workflow`, the build settings are reported as handled elsewhere, and the environment by count only, with no names.

**What is written deploys.** Every rule is checked with the same validator a deploy uses. A rule that wouldn't deploy (a proxy to another site, a rewrite to a Netlify Function, a status other than 200, 301, 302 or 404) stays in the file as a comment, with the reason, and is listed as dropped.

**Exit status.** 0 whenever the files and the report were written, even with settings dropped. `--strict` exits 1 when any setting was dropped; with `--no-workflow`, build settings (`command`, `base`, `environment`) don't count, nor does `[dev]`, since they don't change how the deployed site behaves. 1 also means nothing was written: there was no `netlify.toml`, it doesn't parse, or a workflow file ee-migrate didn't write is in the way.

`ee-migrate` runs ee-builder, downloaded and checked as `ee-deploy` does (see [ee-builder integrity](#ee-builder-integrity)). It needs an ee-builder published on 2026-11-10 or later. An older one than the deploy workflow writes none, and says so; the workflow options need one that has it.

## GitHub Action

For CI that has no Node of its own (Hugo, Zola, Jekyll, Pelican, mdBook, Sphinx, MkDocs, Quarto and others usually build on Go, Ruby, Python or Rust images), use the GitHub Action, [`evolving-edge/deploy-action`](https://github.com/evolving-edge/deploy-action), listed on GitHub Marketplace as [Deploy to Evolving Edge CDN](https://github.com/marketplace/actions/deploy-to-evolving-edge-cdn). It runs `ee-deploy` from a pinned version of this package and brings its own Node, so the workflow needs no `actions/setup-node` step and no `npm install`:

```yaml
- uses: actions/checkout@v5
- uses: peaceiris/actions-hugo@v3
  with:
    hugo-version: 'latest'
- run: hugo --minify
- uses: evolving-edge/deploy-action@v1.0.3
  with:
    directory: public
    domain: blog.example.com
    project: proj_abc
    token: ${{ secrets.EE_CDN_TOKEN }}
    builder-version: 'X.Y.Z'
```

This step receives your deploy token and uploads to your domain, and the packaging tool it downloads runs with that token too. To control when either changes, pin both:

- **`builder-version`:** the packaging tool's version. Without it, each run downloads the latest release.
- **The Action,** by one of:
  - **a commit SHA** (`@<sha> # v1.0.2`), the only reference that can't change;
  - **an exact tag** such as `@v1.0.2`, which names one release, but a tag can be moved;
  - **`@v1`**, which picks up every 1.x release automatically, including the version of this package each release runs, without review.

  Never use `@main`.

Each release's [notes](https://github.com/evolving-edge/deploy-action/releases) name the CLI version it runs.

This repository's own `action.yml` stays, so workflows that use `evolving-edge/ee-cdn-cli@v0.4.0` as the Action keep working. The inputs are the same: to move, change the `uses:` line.

Every input is described in the Action's [README](https://github.com/evolving-edge/deploy-action#inputs); they match the CLI's flags. The ones that differ from the CLI:

- **`working-directory`**: where the project is, when it isn't at the root of the repository. Output-folder detection and relative paths start there.
- **`dry-run: true`**: packages the site without uploading it, and needs no token. Use it to test a workflow before giving it a deploy token.
- **`image-hosts`**: the CLI's repeatable `--image-host`, as one input separated by spaces, commas or new lines.
- **`image-max-width`**: the CLI's `--image-max-width`. It changes the image files that are deployed (see "Resizing images"); leave it empty to change nothing.
- **`level`**: 0 or 2. Level 1 is refused, because its key is made for each build and must reach only the browser; a CI run has no safe place to give it to you.
- **`url`** (output): `https://<domain>`, once the upload is accepted. Empty on a dry run and on a preview.

### Pull-request previews

Previews need an Action release newer than v1.0.3, and are off unless you set `preview: auto`. Run the same workflow on pull requests with that input, and each pull request is deployed as a preview (see "Previews" below) instead of to the domain:

```yaml
on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read
  pull-requests: write   # for the preview comment

# One run per pull request at a time, so two quick pushes can't race.
concurrency:
  group: ee-deploy-${{ github.event.pull_request.number || github.ref }}

# in the deploy step:
    with:
      preview: auto
```

- **On `pull_request`**, the action deploys with `--pr <number>`. The domain is left untouched; if `domain` is set, it is used only to package the site as it will be published. Every other event, such as a push to `main`, deploys to the domain as before. That includes `pull_request_target`, which checks out the base branch: don't use it for previews, since building a fork's head there would run its code with your deploy token.
- **`preview-url`** (output): the pull request's address. It stays the same and follows every later push.
- **One comment** on the pull request carries the address. Later pushes update that comment instead of adding another. It needs `pull-requests: write`; without it the deploy still succeeds, with a warning. Set `comment: false` to skip it.
- **The step fails** if the control plane makes no address for the pull request, which happens when the token isn't the project's own deploy token or `project` is missing. A link that wouldn't follow later pushes is never posted.
- **A pull request with no deploy token** gets no preview, and the step skips with a notice. That is the case for pull requests from forks, which GitHub gives no secrets, and for Dependabot's, which get only Dependabot secrets.
- **Level 2 sites** can't be previewed yet, and the step fails on a pull request. Skip the step there with `if: github.event_name != 'pull_request'`.
- **Without `preview: auto`** (the default is `false`), every event deploys to the domain, pull requests included, as in earlier releases.

**Node.** If the runner's Node is 22.12 or later, the action uses it and changes nothing. Otherwise it installs Node 22.12 with `actions/setup-node`, and that Node stays first on `PATH` for the rest of the job. If a later step needs a different Node, set it up after this action.

The action packages and uploads only. It runs no other build tool: build the site, including any CSS step such as Tailwind, in the steps before it.

## Astro

```bash
npm install -D @evolving-edge/ee-cdn-cli
```

```js
// astro.config.mjs
import { defineConfig } from 'astro/config';
import eeCdn from '@evolving-edge/ee-cdn-cli/astro';

export default defineConfig({
  site: 'https://blog.example.com',
  trailingSlash: 'always',        // required — see below
  build: { format: 'directory' }, // required — see below
  integrations: [
    eeCdn({
      deploy: { domain: 'blog.example.com', projectId: 'proj_…' },
    }),
  ],
});
```

Set `EE_CDN_TOKEN` to a deploy token from the portal (Workload → Deploy
Tokens). Nothing else is required — the `ee-builder` binary is downloaded and
cached automatically.

## Put it last in `integrations`

Astro runs `astro:build:done` hooks in integration order, and this one packages
the whole of `dist/`. Any integration that *writes* to `dist/` in its own
`astro:build:done` — `@astrojs/sitemap` is the common one — must run first, or
its output is not in the workload you publish.

This fails silently: `dist/` on disk looks correct afterwards, because the
sitemap is written a moment later. The only visible symptom is that the
deployed site is missing files. To check, compare the hash the integration logs
against an independent one:

```bash
ee-builder -src dist -out /tmp/check.ee | grep 'Content hash'    # must equal the logged "Content hash"
```

## Two required Astro settings

`trailingSlash: 'always'` and `build: { format: 'directory' }` are not
stylistic preferences.

Edge nodes resolve request paths **literally**: `index.html` is appended only
when the path already ends in `/`, and there is no `.html` extension fallback.
So `build.format: 'file'` emits `page.html` while linking to `/page`, and
**every page on the site 404s**.

A request for `/page` without the slash 404s too, unless you opt in to the
trailing-slash redirect: add the line `# ee:trailing-slash on` to
`public/_redirects`, and the edge answers `/page` with a 301 to `/page/`. That
rescues links from elsewhere; `trailingSlash: 'always'` keeps your own links
from taking the extra hop. Redirects work on Level 0 sites only.

The integration throws on `format: 'file'` at config time rather than letting
you find out in production, and warns on `trailingSlash: 'never'`.

## Options

| Option | Type | Default | Notes |
|---|---|---|---|
| `deploy` | object | — | Omit to build and validate without publishing. |
| `deploy.domain` | string | — | Hostname edge nodes serve this site on. |
| `deploy.level` | `0 \| 1 \| 2` | `0` | `0` = compressed only. Use `0` for public sites. |
| `deploy.projectId` | string | — | Required if your deploy token is project-scoped. |
| `deploy.buildId` | string | — | Applies the Build Config's server-side defaults. |
| `deploy.trailingSlash` | boolean | `true` | Writes `# ee:trailing-slash on` into `dist/_redirects`, so a bare `/about` redirects to `/about/` instead of 404ing. Set `false` to leave `_redirects` alone. |
| `deploy.images` | `'webp' \| 'avif' \| 'off'` | — | Convert the site's JPEG and PNG images while packaging; see "Image conversion". Unset, `ee.jsonc` decides. |
| `deploy.imageHosts` | string[] | `[]` | Other hosts the site is served from; `deploy.domain` always counts. |
| `deploy.imageReport` | string | — | Write the conversion report as JSON here, relative to the project root. |
| `deploy.imageMaxWidth` | number | — | Scale JPEG and PNG images wider than this down to it before packaging; see "Resizing images". Changes the deployed image files. |
| `controlPlane` | string | `https://cp.3dge.app` | |
| `token` | string | `$EE_CDN_TOKEN` | |
| `builderPath` | string | — | Use a local `ee-builder` instead of downloading. |
| `builderVersion` | string | `latest` | Pin a published ee-builder version; see "Pin ee-builder in CI". |
| `builderChecksum` | string | — | Pin the binary's sha256. |
| `workloads` | array | `[]` | Encrypted sub-bundles. Not needed for a normal site. |
| `workloads[].embedKey` | boolean | `false` | Level 1 only. Bake the key into the built page instead of delivering it out of band. See below. |
| `sdkUrl` | string \| false | `${cdnUrl}/ee.js` | Injected only when `data-ee` elements exist. |
| `upload` | boolean | `true` | |
| `dryRun` | boolean | `false` | Build and hash, stop before uploading. |
| `copyTo` | string | — | Also copy `dist` here. Overwrites in place. |

## Encrypted workloads

For content that should not be served in the clear, build it as a separate
workload and reference it from HTML:

```js
eeCdn({
  workloads: [{ name: 'secure', src: 'secure-content', level: 1 }],
  deploy: { domain: 'app.example.com' },
})
```

```html
<img data-ee="/images/photo1.svg" data-ee-workload="secure" />
```

At build time each `data-ee` element has its workload name rewritten to a
content hash, and the browser SDK is injected into `<body>`. Keys are stable
across deploys as long as the source bytes do not change — that is what
`.ee-cache.json` is for; commit it.

A Level 0 site has no `data-ee` elements, so no script is injected and no
JavaScript ships. That is deliberate.

### Level 1 key delivery

A Level 1 key decrypts client-side and belongs to whoever holds the page — it
is never registered with the control plane, so nothing there can revoke or
audit access to it the way Level 2's short-lived tokens do. Because of that,
the build does **not** write the key into the HTML it produces by default:
every edge node and every cache in front of your site would then be serving
the key in the clear to anyone who requests the page, which defeats the point
of keeping it out of server hands in the first place.

Instead, the build logs each Level 1 workload's key once (`.ee-cache.json`
also keeps a copy locally, keyed by workload) and expects you to deliver it out
of band — typically as a URL fragment, which a conforming browser never sends
to any server:

```html
<script src="https://cdn.3dge.app/ee.js" data-workload="<hash>"></script>
```

```
https://app.example.com/gated-page#key=<the-logged-key>
```

Whoever hands out that link — an email, a purchase confirmation, your own
authenticated redirect — is what gates access; the CDN and edge nodes never
see the key. This is the same shape the portal uses for Level 1 (#208).

If you'd rather have a link that works without a fragment and accept that the
key then reaches every edge node and cache in the clear, set
`workloads[].embedKey: true` on that workload and `data-ee-key` is written into
the page as before.

The `#key=` fragment carries one workload's key at a time. If a single page
references more than one distinct Level 1 workload, only the one matching
fragment resolves automatically — give the others `embedKey: true`, or deliver
each key through your own script before the SDK's auto-init runs.

## ee-builder integrity

The first download's digest is recorded in `.ee-builder-lock.json` and every later download must match it. **Commit that lockfile** so CI verifies the same binary you built against. Pass `builderChecksum` to pin a digest explicitly instead. A pin always wins.

The control plane also publishes a `.sha256` beside each ee-builder binary. A fresh download must match it. For `latest`, which moves, it is fetched on every run: a cached copy that no longer matches is stale and is downloaded again, unless the lockfile pins it, in which case the pinned copy is kept and a warning names the newer release and the lockfile entry to delete to move to it. Without the network, or for a release published before the `.sha256` existed, the cache and the lockfile decide as before. The cache is shared by every project on the machine, so each binary is also kept under its digest: one project moving to a newer `latest` never removes the binary another project's lockfile pins.

Published targets are `linux/amd64`, `linux/arm64`, `darwin/arm64`,
`darwin/amd64` and `windows/amd64`. On anything else, build from source and
pass `builderPath`.

## Custom domains

`ee-domain` claims a hostname for a project and prints the two DNS records to add at your DNS provider. With `--wait`, it checks until the claim is active and the certificate is issued:

```sh
ee-domain claim blog.example.com --project proj_abc --wait
ee-domain status blog.example.com
ee-domain verify blog.example.com   # check the TXT record now
```

It reads `EE_CDN_TOKEN` and `EE_CDN_PROJECT_ID` like `ee-deploy`. Use a project-scoped deploy token, which manages its own project's domains, or an admin token. Global deploy tokens are refused.

## After a deploy

Propagation takes up to about 90 seconds: the control-plane alias cache is 60s,
the edge domain cache 30s, and the node heartbeat 30s.

Each deploy prints its ID (`dep_…`). Deploys are content-addressed and
immutable, so going back to one is a pointer move, not a rebuild.

## Previews

```sh
ee-deploy ./public --preview --project proj_abc               # this deploy only
ee-deploy ./public --pr 42 --project proj_abc                 # pull request 42's address
ee-deploy ./public --branch feature/new-nav --project proj_abc
```

A preview deploy is uploaded and recorded like any other deploy, but it changes no domain, so the live site is untouched. It prints a private address on the preview domain, such as `https://<label>.trueedge.dev/`, that only members of the project can open, after signing in to the portal.

- `--preview` gives the deploy its own address.
- `--branch` and `--pr` also give the branch or pull request one address that stays the same. Each new deploy for it moves that address to the new deploy, so a link shared in a review keeps working after every push.
- A preview can't take `--domain`: branch and pull-request addresses never point at production. For the same reason a preview doesn't send its build ID (`--build` or `EE_CDN_BUILD_ID`), since the control plane would bind that build's domain; it says so when it drops one.
- To publish what a preview shows, deploy the same build again with `--domain`. Unchanged content isn't uploaded again. A preview's deploy can't be promoted or rolled back to, because it has no domain or deployment target.

With `--quiet`, a preview prints only its address: with `--branch` or `--pr`, the branch's or pull request's; with `--preview`, the deploy's own. If the control plane doesn't return that address, it prints nothing and exits 1, after the deploy is stored. That happens when previews are off, and for `--branch` and `--pr` when the deploy token isn't the project's own. Without `--quiet` the same case is a warning.

With `--images`, pass the production host as `--site-domain <host>`, so the preview is packaged exactly as a deploy to that domain would be: ee-builder converts absolute URLs on the site's own host. It is used only for packaging, never bound.

Every deploy, preview or not, prints its own preview address when the control plane has previews on.

In GitHub Actions, each deploy also records its commit and branch from what Actions sets. On a pull request, that is the head commit, not GitHub's merge commit.

## Rolling back

```sh
ee-deploy history --domain blog.example.com   # * marks the deploy the domain serves
ee-deploy rollback dep_2x7k…                    # serve an earlier deploy again
ee-deploy promote  dep_9q4m…                    # serve a deploy on its target's domain (--build)
```

Nothing is built or uploaded. Gateways can serve the previous deploy for up to
30 seconds afterwards. Each rollback and promote shows in the history as a
deploy of its own. They read `EE_CDN_TOKEN` and `EE_CDN_PROJECT_ID` like a
deploy, and need the same `workload:write` role.

Level 1: moving the domain to other content breaks links shared with the key
(`#key=…`) of what it served, and visitors need the key of the deploy moved to.
`rollback` and `promote` say so and ask first; with no terminal to ask on (CI)
they stop unless you pass `--yes`.

A directory named `history`, `rollback` or `promote` is deployed as
`./history`.

## Known CDN limitations

These are properties of the CDN, not of this package:

- **Default cache headers.** HTML revalidates on every request
  (`max-age=0, must-revalidate`, with an ETag), files under `_astro/` (and a
  few other known build folders) are cached for a year as immutable, and
  everything else for an hour with `stale-while-revalidate`. Level 1 and 2
  sites are served `no-cache`. On Level 0 a `_headers` file can set your own
  `Cache-Control`, for example a year for your generator's hashed-asset
  folder; see [Response headers](https://docs.evolvingedge.ai/headers/) for
  per-generator rules.
- **One site-wide 404.** A miss serves your root `404.html` with a 404 status,
  or the platform's own 404 page if you have none. There are no per-directory
  404 pages.
- **The trailing-slash redirect is opt-in.** `/page` 404s where `/page/`
  works, unless `_redirects` contains `# ee:trailing-slash on`.
- **Clean URLs are opt-in.** A generator that writes `page.html` but links to
  `/page` (Quartz, Observable Framework, vite-ssg, VitePress with
  `cleanUrls`, and others) needs `# ee:clean-urls on` in `_redirects`, which
  serves `/page` from `page.html` without a redirect. Astro doesn't need it:
  it writes `page/index.html`.
- **Redirects are Level 0 only.** A Netlify-format `_redirects` file
  supports 301, 302, 200 (rewrite) and 404 rules. A Netlify-format `_headers`
  file sets response
  headers on Level 0 and Level 2 sites, not Level 1.
- **One package is at most 1 GiB.** The packaged site (the `.ee` file) may be up to the control plane's package limit, 1 GiB by default. The CLI, the Astro integration and the GitHub Action ask the control plane for its limit (`GET /api/limits`) and stop before uploading anything over it; against a control plane that doesn't answer, they assume 1 GiB and the control plane refuses anything larger itself. A redeploy of content the control plane already holds sends nothing, so the limit applies to new content only.
- **Static only.** No SSR, no adapters.
- **A custom domain needs a claim.** Its certificate is issued once the
  claim's DNS records are verified; see [Custom domains](#custom-domains).

## Releasing

Releases are cut with [Changesets](https://github.com/changesets/changesets). The version number is reviewed as a diff before it exists, rather than typed into `package.json` by whoever remembered.

**In a PR that changes behaviour**, add a changeset:

```bash
npm run changeset
```

It asks whether the change is major, minor or patch and for a sentence describing it. Write that sentence for somebody installing the package, not for somebody reading the diff — it becomes the changelog entry. Docs-only or CI-only PRs do not need one.

**Merging that PR** opens (or updates) a *Release: version packages* PR, which applies every pending changeset: bumps `package.json` and writes `CHANGELOG.md`.

**Merging the version PR is the release.** CI sees a version the registry does not have and ships it.

### Publishing, and why a green run may not mean shipped

Publishing uses npm trusted publishing (OIDC) — there is no `NPM_TOKEN` anywhere.

What the final step does depends on one setting on npmjs.com. **Allowed actions** on a trusted publisher default to staging only; direct `npm publish` is a separate, unticked box. So:

- **If `npm publish` is ticked**, the version goes straight to the registry and the release is complete when CI is green.
- **If it is not**, CI stages the version instead. It is uploaded but **not installable** until a maintainer approves it with 2FA:

  ```bash
  npm stage list @evolving-edge/ee-cdn-cli
  npm stage approve <stage-id>
  ```

  or at npmjs.com → Staged Packages.

The workflow tries to publish and falls back to staging only on a 403 that names the action, so ticking the box is the only thing needed to go fully automatic — no code change. The run summary always says which of the two happened.

Staging is npm's default for a reason: it puts a person between a compromised workflow and the registry. Ticking the box trades that for not having to approve each release.

## License

MIT
