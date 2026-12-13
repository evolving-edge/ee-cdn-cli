---
'@evolving-edge/ee-cdn-cli': minor
---

Roll back to an earlier deploy, or promote one, without rebuilding.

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
