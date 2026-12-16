---
'@evolving-edge/ee-cdn-cli': minor
---

GitHub Action: pull-request previews. Set `preview: auto` and each `pull_request` run deploys the pull request to its own preview address, which follows every later push, and leaves the domain untouched. The address is in the new `preview-url` output and in one comment on the pull request per site, updated on each push (`comment: false` turns it off; needs `pull-requests: write`). Previews are off by default, so existing workflows are unchanged. `domain` is no longer required for a preview. Pull requests without a deploy token, such as those from forks or Dependabot, skip with a notice. Level 2 sites can't be previewed yet.

`ee-deploy --quiet` now keeps stdout to the address alone when it detects the output folder itself.
