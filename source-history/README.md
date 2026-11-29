# Lovelies source history

The application at the repository root includes the hosted Lovelies integration through `4b7379fb951294066c47d3a31834d2ff7584b3e4`. The November 1 work used a different database migration history. Its Android, iOS, admin, backend and deployment sources are available for comparison under [2026-11-01](./2026-11-01/).

That directory contains every file added or changed by the two November 1 commits, with its original path, contents and executable bit. Both commits build on `34b30678a64bf00933c8aeb979cccbcf622aa338`, which is part of the history of `main`. All other files come directly from that common commit.

| November 1 version | Files added or changed from the common commit | Complete Git tree |
| --- | ---: | --- |
| [Implementation from pull request #1](https://github.com/ikanisa/Lovelies/tree/385de8659b737cbb383f184ce014d7dc165a2a1c) | 531 | `8ab8f1299c22d92ce0abea21ffda37da61ca93a1` |
| [Implementation with the Drive export workflow](https://github.com/ikanisa/Lovelies/tree/f5363103083f060653e23099977cdc1953e5d829) | 532 | `934f5b308c6ba00958dfe4ec0306961304dd7a0e` |

From the root of a full clone of `main`, these commands reconstruct the complete export version in a new directory.

```sh
destination=$(mktemp -d)
git archive 34b30678a64bf00933c8aeb979cccbcf622aa338 | tar -xf - -C "$destination"
git archive HEAD:source-history/2026-11-01 | tar -xf - -C "$destination"
```

The export workflow is the only difference between the two versions. To reconstruct the pull request version, use this command for the second archive.

```sh
git archive HEAD:source-history/2026-11-01 -- . ':(exclude).github/workflows/drive-source-export.yml' | tar -xf - -C "$destination"
```
