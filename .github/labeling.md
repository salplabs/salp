# Automatic labels

`.github/workflows/labels.yml` adds labels to issues and pull requests. The rules are in `.github/scripts/github-labels.mjs`.

It only runs by hand while the repository is private. Add the `issues` and `pull_request_target` triggers to turn it on again.

- Issue forms set the type. Their Area field becomes an `area:` label.
- For pull requests, the type comes from the title (`fix`, `feat`, `docs` and so on), then from the box in the template. Changed files decide the area.
- It only adds labels that exist, and never removes any. Remove outdated ones by hand.
- It never checks out or runs code of the pull request. Keep it that way, because it can write to the repository.

```sh
pnpm exec vp test --root .github/scripts github-labels
```
