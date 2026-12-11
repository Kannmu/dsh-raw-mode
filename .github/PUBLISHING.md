# Publishing `dsh-raw-mode` to npm

## One-time setup

In the npm package settings, add a Trusted Publisher with these values (case-sensitive):

| Field | Value |
| --- | --- |
| Publisher | GitHub Actions |
| Label (optional) | `Kannmu/dsh-raw-mode` |
| Organization or user | `Kannmu` |
| Repository | `dsh-raw-mode` |
| Workflow filename | `publish.yml` |
| Environment name | `npm-publish` |
| Allow `npm publish` | Checked |
| Allow `npm dist-tag` | Unchecked |

Select **Set up connection**. The GitHub environment allows deployments only from `main`. No npm token or GitHub Actions secret is needed.

## Verify or publish

In GitHub **Actions → Publish to npm → Run workflow**, select `main`. Leave the version blank to run the Windows tests and produce the `npm-package` artifact without publishing. To publish, commit the intended new stable version in both `package.json` and `package-lock.json` to `main`, then enter that exact version. The version must be newer than npm's `latest` and not already published. The publish job uses OIDC and publishes the tarball from the successful test and pack job of the same run.

Equivalent commands using GitHub CLI:

```powershell
gh workflow run publish.yml --repo Kannmu/dsh-raw-mode --ref main -f version=
# Only when ready to publish a new version (replace 0.1.8 as needed):
gh workflow run publish.yml --repo Kannmu/dsh-raw-mode --ref main -f version=0.1.8
```

A run with no version does not exercise npm authorization. After the first successful OIDC release, consider requiring two-factor authentication and disallowing traditional token publishing in npm's package settings.
