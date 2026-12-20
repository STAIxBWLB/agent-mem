#!/usr/bin/env bash
set -euo pipefail

target="${1:?expected release target}"
destination="${2:?expected output directory}"
case "$(uname -s):$(uname -m):$target" in
  Darwin:arm64:aarch64-apple-darwin|Linux:x86_64:x86_64-unknown-linux-gnu) ;;
  *) echo "The runner OS and architecture do not match $target." >&2; exit 1 ;;
esac

version="$(bun -e 'console.log((await Bun.file("package.json").json()).version)')"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.+-]+)?$ ]]
if [[ -n "${GITHUB_REF_NAME:-}" && "${GITHUB_REF_TYPE:-}" == tag && "$GITHUB_REF_NAME" != "v$version" ]]; then
  echo "The release tag and package version differ." >&2
  exit 1
fi

mkdir -p "$destination"
destination="$(cd "$destination" && pwd -P)"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
bun scripts/build-amem-executable.ts "$scratch/amem"
asset="amem-v$version-$target"
COPYFILE_DISABLE=1 tar -C "$scratch" -czf "$destination/$asset.tar.gz" amem
(
  cd "$destination"
  shasum -a 256 "$asset.tar.gz" > "$asset.sha256"
  shasum -a 256 -c "$asset.sha256"
  test "$(tar -tzf "$asset.tar.gz")" = amem
)
mkdir "$scratch/relocated"
tar -C "$scratch/relocated" -xzf "$destination/$asset.tar.gz"
test "$(cd "$scratch" && "$scratch/relocated/amem" --version)" = "amem $version"
