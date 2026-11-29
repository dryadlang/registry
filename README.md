# Dryad package registry

The public list of Dryad packages. [Oak](https://github.com/dryadlang/oak) uses
it to turn a package name into a repository:

```sh
oak add @acme/math
```

The registry stores only the name and the repository. The version, description
and licence of a package are read from the `oak.toml` in its own repository, so
nothing here goes stale. A package is installed from its repository; this
registry is only consulted by `oak add`, and a package that is removed from it
does not break projects that already use it.

## Listing a package

Open a pull request that adds **one file**:

| Package name | File |
|--------------|------|
| `geom` | `packages/g/geom.toml` |
| `@acme/math` | `packages/a/@acme/math.toml` |

The directory is the first letter of the scope, or of the name when there is no
scope. The file contains one field:

```toml
repository = "https://github.com/acme/math"
```

The repository must be an `https://`, `ssh://` or `user@host:path` git URL, have
an `oak.toml` whose `[package] name` is exactly the name you list, and have at
least one release tag (`v1.0.0`). Checks run on the pull request and say what is
wrong. The first request accepted for a name owns it; to move a package to a new
repository, open a pull request that changes its file.

## Format

The format is specified in the Oak repository:
[`docs/spec/registry.md`](https://github.com/dryadlang/oak/blob/main/docs/spec/registry.md).
`registry.toml` at the root names the format version (`version = 1`).

## Checks

```sh
pnpm install
pnpm validate            # layout and every entry, offline
pnpm test                # the checks' own tests
node scripts/validate.mjs --remote packages/g/geom.toml   # also check on the network
```

## Using another registry

Nothing in Oak is tied to this repository. Point Oak anywhere with
`--registry URL`, the `OAK_REGISTRY` environment variable or `config.toml`.
Anyone can host a registry with this layout.
