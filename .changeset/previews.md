---
'@evolving-edge/ee-cdn-cli': minor
---

Deploy a preview of a site without changing what its domain serves.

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
