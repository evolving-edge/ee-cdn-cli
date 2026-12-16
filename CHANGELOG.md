# @evolving-edge/ee-cdn-cli

Versions from 0.3.0 onward are written by [Changesets](https://github.com/changesets/changesets) from the changeset each pull request carries. The two entries below predate that and were reconstructed from the commit history, so they are less detailed than later ones will be.

## 0.10.0

### Minor Changes

- dcee4a6: GitHub Action: pull-request previews. Set `preview: auto` and each `pull_request` run deploys the pull request to its own preview address, which follows every later push, and leaves the domain untouched. The address is in the new `preview-url` output and in one comment on the pull request per site, updated on each push (`comment: false` turns it off; needs `pull-requests: write`). Previews are off by default, so existing workflows are unchanged. `domain` is no longer required for a preview. Pull requests without a deploy token, such as those from forks or Dependabot, skip with a notice. Level 2 sites can't be previewed yet.
  
  `ee-deploy --quiet` now keeps stdout to the address alone when it detects the output folder itself.

## 0.9.0

### Minor Changes

- a866cb7: Deploy a preview of a site without changing what its domain serves.
  
  ```sh
  ee-deploy ./dist --preview            # a private address for this deploy only
  ee-deploy ./dist --pr 42              # an address for pull request 42 that follows its later pushes
  ee-deploy ./dist --branch feature-x   # the same, for a branch
  ```
  
  - **The live site is untouched.** A preview binds no domain and sends no build ID. To publish what you previewed, deploy with `--domain`. A preview can't be promoted or rolled back to.
  - **Addresses are on trueedge.dev** and open with the project's access level. `--branch` and `--pr` addresses need the project's own deploy token (`EE_CDN_TOKEN`) and `EE_CDN_PROJECT_ID`.
  - **`--quiet` prints the address.** With `--branch` or `--pr` it prints that address, or prints nothing and exits 1 if the control plane made none, so CI never posts a link that won't follow later pushes. Without `--quiet`, the CLI warns instead.
  - **`--site-domain`** packages a preview's images for the domain the site will be published on.
  - **In GitHub Actions**, a pull request's preview records the pull request's head commit and branch.

## 0.8.0

### Minor Changes

- e4a24e8: Roll back to an earlier deploy, or promote one, without rebuilding.
  
  ```sh
  ee-deploy history --domain blog.example.com   # * marks the deploy the domain serves
  ee-deploy rollback dep_2x7k…                    # serve an earlier deploy again
  ee-deploy promote  dep_9q4m…                    # serve a deploy on its target's domain
  ```
  
  - **Nothing is built or uploaded.** The domain is pointed at content that is already stored. Gateways can serve the previous deploy for up to 30 seconds afterwards.
  - **Every deploy prints its ID** (`dep_…`), with the command that serves it again later.
  - **Same token as a deploy.** These commands read `EE_CDN_TOKEN` and `EE_CDN_PROJECT_ID`, and need the `workload:write` role.
  - **Level 1 sites:** moving the domain to other content breaks links shared with the key (`#key=…`). `rollback` and `promote` say so and ask first. With no terminal to ask on (CI), they stop unless you pass `--yes`.
  - **Deploy details:** a deploy now tells the control plane the CLI version, the operating system, whether it runs in CI, and which site generator built the site (read from the site's `<meta name="generator">` or the project's files). It sends no file contents and no other environment.
  - A directory named `history`, `rollback` or `promote` is deployed as `./history` (and so on).

## 0.7.0

### Minor Changes

- 3978cc2: A redeploy now uploads only what changed.
  
  When you deploy a Level 0 site to a domain that already serves a package, `ee-deploy` and the Astro integration ask the control plane which parts of the new package it already holds, and send only the rest. A site with large files that mostly stay the same, such as a photo blog, now uploads about as much as you changed.
  
  - **Nothing to set up.** It happens by itself when it can.
  - **It can only fall back.** If the control plane has nothing to reuse, or anything goes wrong, the whole package is uploaded as before.
  - **Level 1 and Level 2 sites** upload whole packages, as before: each build is encrypted with a new key, so nothing matches the previous one.
  - **The first deploy after this release** uploads the whole package once, because the package layout changed.

## 0.6.0

### Minor Changes

- 419fb73: `ee-migrate` now also writes a GitHub Actions workflow that builds and deploys the site on every push.
  
  From `netlify.toml`'s build settings it writes `.github/workflows/ee-deploy.yml` at the root of the git repository. The workflow builds the site the way Netlify did for production deploys and deploys it with `evolving-edge/deploy-action`.
  
  - **Toolchains:** Node, at the version the site names, and Hugo are set up. Any other tool the build uses is named in the summary and marked in the workflow for you to add.
  - **Domain, project and token:** read from the repository variables `EE_CDN_DOMAIN` and `EE_CDN_PROJECT_ID` and the secret `EE_CDN_TOKEN`. The summary prints the `gh` commands that create them.
  - **Build variables:** a variable that looks like a credential is read from a repository secret, given only to the install and build steps. The summary says to rotate it, since it's committed in `netlify.toml`. Values are never printed.
  - **Your file is safe:** a workflow ee-migrate didn't write, wrote for another site, or that you've edited since is never replaced. The run stops before writing anything.
  
  New options:
  
  - `--no-workflow`: don't write the workflow.
  - `--workflow <path>`: write it somewhere else.
  - `--domain` and `--project`: write these values into the workflow instead of reading repository variables.
  - `--secret <NAME>` and `--plain <NAME>`: decide how one build variable is handled. Both are repeatable.
  
  The workflow needs an ee-builder with the deploy workflow. With an older one, `ee-migrate` says no workflow is written and does the rest as before.

## 0.5.1

### Patch Changes

- 677f3a4: New `ee-migrate` command: move a site's Netlify settings to Evolving Edge.
  
  `ee-migrate [folder]` reads the folder's `netlify.toml` and writes the `_redirects` and `_headers` files Evolving Edge reads. It prints what was carried over, each setting it dropped with its line and the reason, and what is left for you to do, and writes the same report as JSON. A site that already has `_redirects` or `_headers` keeps its own rules; the translated ones are added after them, and running it again replaces what it added. Every rule is checked with the same validator a deploy uses, so what is written deploys.
  
  - Exits 0 whenever the files and the report were written, even with settings dropped. `--strict` exits 1 when any setting was dropped; build settings and `[dev]` don't count.
  - Runs ee-builder, downloaded and checked as `ee-deploy` does, without your deploy token. It needs the ee-builder published on 2026-11-10 or later; with an older one it stops and says how to get a newer one, without changing your `.ee-builder-lock.json`.
  
  Run it with `npx --package=@evolving-edge/ee-cdn-cli ee-migrate ./my-site`. See "Moving from Netlify" in the README.

## 0.5.0

### Minor Changes

- dd25f7a: Sites up to 1 GiB, and redeploys that don't upload again.
  
  - **1 GiB limit:** the CLI now reads the package limit from the control plane (`/api/limits`) instead of assuming 100 MiB, and still stops before uploading a package that is over it. With a control plane that predates the endpoint it assumes 1 GiB. Uploads stream the package from disk instead of reading it into memory.
  - **Redeploys and rollbacks without an upload:** when the content is already stored at the same level for your project, `ee-deploy` deploys what is stored instead of uploading it again. That fixes redeploying or rolling back a Level 1 or Level 2 site, which used to fail with `409`. At Level 1 it needs the key that opens what is stored: `--key` or `EE_CDN_LEVEL1_KEY` for `ee-deploy`, and the Astro integration's key cache, which now saves a build's key before uploading so a lost response loses no key. A control plane that predates the change gets the upload as before.
  - **ee-builder:** packaging writes to disk as it builds, so memory no longer grows with the site (about 0.75 GB for a 1 GiB site). That comes with the ee-builder published 2026-11-03; a cached `latest` is replaced automatically.

## 0.4.1

### Patch Changes

- 7f08ceb: ee-builder no longer receives your deploy token.
  
  The CLI downloads ee-builder at run time and used to start it with its whole environment, `EE_CDN_TOKEN` included, though ee-builder never needs it: the CLI does the upload. ee-builder now starts with only what it needs to run (`PATH`, `HOME`, temp, locale and the Windows system variables), so a deploy token or other credential in your environment or CI is no longer passed to it.
  
  This protects against accidental exposure, such as a builder that logs its environment. To control exactly which ee-builder runs in CI, pin it with `--builder-version` (`builder-version` in the GitHub Action) and commit `.ee-builder-lock.json`.
  
  No incident of this has occurred. This is a proactive security fix.

## 0.4.0

### Minor Changes

- 605f7f3: New image options, and a GitHub Action.
  
  - **Image conversion:** `--images webp|avif` converts a site's JPEG and PNG images while packaging and rewrites every reference to them. `--image-host` names other hosts the site is served from, and `--image-report` writes the conversion report as JSON. `--images off` overrides `ee.jsonc`. In the Astro integration: `deploy.images`, `deploy.imageHosts` and `deploy.imageReport`.
  - **Scaling down wide images:** `--image-max-width <px>` scales JPEG and PNG images wider than `<px>` down to that width before packaging, keeping their names and formats. This changes the deployed image files, never your build output. In the Astro integration: `deploy.imageMaxWidth`.
  - **GitHub Action:** this repository is now a GitHub Action (`uses: evolving-edge/ee-cdn-cli@v0.4.0`) that runs `ee-deploy` with its own Node, for sites built with Hugo, Jekyll, Zola and other tools that don't use Node. Its inputs match the CLI's options, including `images`, `image-hosts`, `image-report` and `image-max-width`. It deploys Level 0 and Level 2 sites; Level 1 is refused.
  - **ee-builder checks:** before using an image option, the CLI checks that the ee-builder it runs has the flag, and stops with a message saying what to do if it doesn't. A cached `latest` ee-builder is compared with the checksum published beside it and replaced when a newer one is out. A version pinned in your lockfile is kept.
  
  Image options need a recent ee-builder: conversion is in builds published since 2026-10-23, and `--image-max-width` in builds published since 2026-10-24.

## 0.3.1

### Patch Changes

- 4a752f4: The ee-domain command no longer says custom domains are admin-only.

## 0.3.0

### Minor Changes

- 3d7dc0f: Add the `ee-domain` command, output-folder detection and new routing flags.
  
  - **`ee-domain`:** claim a custom domain for a project, check its status and verify it from the command line. Run it with `npx -p @evolving-edge/ee-cdn-cli ee-domain …`, or by name once the package is installed.
  - **Output-folder detection:** `ee-deploy` finds the build folder of common static site generators when you don't name one.
  - **`--trailing-slash` and `--clean-urls`:** turn on the trailing-slash redirect, or serve `/page` from `page.html`, without editing `_redirects`.
  - **`--builder-version`:** pin the `ee-builder` version a deploy uses.
  - **Windows and Intel Macs** are supported.
  - **Symlinks** inside the site folder are followed. A link that points outside it stops the deploy.
  - **`.git`, `.hg`, `.svn`, `.DS_Store` and `Thumbs.db`** no longer count towards a site's content hash.
  - **`npx @evolving-edge/ee-cdn-cli …`** still runs `ee-deploy`, now that the package has two commands.

## 0.2.0

### Minor Changes

- Level 1 keys are no longer embedded in built HTML by default. A Level 1 key in the page body defeats the point of Level 1 — the key is supposed to travel in the URL fragment, which browsers never send to a server — so anything that archived or proxied the HTML captured the key with it. ([#5](https://github.com/evolving-edge/ee-cdn-cli/pull/5))

## 0.1.0

### Minor Changes

- First published release.
- Level 2 workloads genuinely use Level 2: the workload secret reaches the control plane as a header rather than in the query string, and a Level 2 key never reaches the built HTML. ([#1](https://github.com/evolving-edge/ee-cdn-cli/pull/1))
- Renamed from `cdn-cli` to `@evolving-edge/ee-cdn-cli`. ([#2](https://github.com/evolving-edge/ee-cdn-cli/pull/2))
