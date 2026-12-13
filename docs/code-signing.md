# Signing the installer

KoZo's installer isn't signed, so Windows SmartScreen shows "Windows protected your PC" and the
publisher reads Unknown. Checked in December 2026.

## What signing does and doesn't do

- A signature names the publisher, and Windows can tell the file wasn't changed.
- The SmartScreen warning **doesn't go away at once**. Microsoft says a newly signed app keeps
  showing it until enough people have installed it, usually some weeks. Only an app from the
  Microsoft Store never shows it.

## The ways

| Way | Cost | Publisher shown | Catch |
|---|---|---|---|
| SignPath Foundation | none | SignPath Foundation | They choose projects and want a verifiable reputation (KoZo is new: 1 star in December 2026). Open source only, with no commercial dual license |
| Certum Open Source, in the cloud | about 49 EUR | Muhannad Al-Sraheen | ID check and an online payment. Taken back if KoZo is sold commercially |
| Microsoft Store (MSIX) | none | from the Store | No warning at all. A project of its own: the data folder, starting with Windows and updates work differently in a Store app |
| Microsoft Artifact Signing | $9.99 a month | own name | Individuals in the US and Canada only |

SignPath and Certum Open Source both end if KoZo becomes a paid product.

**Plan:** apply to SignPath, since asking costs nothing, and look at a Store version separately.

## Applying to SignPath

Only Muhannad can do these:

1. GitHub > Settings > Password and authentication: turn on two-factor authentication. SignPath
   requires it for everyone who can change the code.
2. Open https://signpath.org/apply and fill in the form. The answers:
   - Project: KoZo. Repository: https://github.com/MuhannadAl-Srahen/KoZo
   - Website: https://kozoapp.cloud
   - License: MIT (the LICENSE file)
   - What it is: a local-first game tracker for Windows. It records playtime, sessions and
     achievements, and keeps everything on the player's own PC.
   - Download page: https://github.com/MuhannadAl-Srahen/KoZo/releases
   - Build: GitHub Actions (`.github/workflows/release.yml`) on a Windows runner, from the
     public repository, with the installer published to GitHub releases.
   - Maintainer, reviewer and approver: Muhannad Al-Sraheen
   - Reputation: give the real numbers on that day (stars, downloads). Don't round them up.
   - The form's Download URL is optional and wants a page that already says the project uses
     SignPath: leave it empty until they accept.
   - Category, name, email, how you found them, the agreement and the robot check are his to fill.
3. Wait for their answer. They may say no, and KoZo can ask again when more people use it.

## If they accept

1. Put this on the site's home page and in the README (their rules ask for it):

   > **Code signing policy.** Free code signing provided by [SignPath.io](https://about.signpath.io),
   > certificate by [SignPath Foundation](https://signpath.org).
   > Committer, reviewer and approver: Muhannad Al-Sraheen. Privacy: [privacy page](https://kozoapp.cloud/privacy.html).

   This is their required wording, and the one place the site uses that word. Until they accept,
   none of it goes public: it would claim a signature KoZo doesn't have.
2. Add their signing step to `release.yml` between building the installer and publishing it. The
   signed file has a different hash, so `latest.yml` and the blockmap must be made from the signed
   installer, or updates fail their check.
3. Try it on a test tag first and install over an older version, to see the update still works.
   Each release then waits for a manual approval at SignPath.

Until then `release.yml` stays as it is.

## Sources

- https://signpath.org/terms
- https://learn.microsoft.com/windows/apps/package-and-deploy/code-signing-options
- https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation
- https://shop.certum.eu
