#!/bin/sh
set -eu

model_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
cp "$model_dir/CampaignClosure.tla" "$model_dir/CampaignClosure.cfg" "$work/"
cd "$work"

curl --fail --silent --show-error --location --max-time 60 --proto '=https' --proto-redir '=https' \
  https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar -o tla2tools.jar
printf '%s\n' '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88  tla2tools.jar' | shasum -a 256 -c -
java -cp tla2tools.jar tlc2.TLC -workers 1 -config CampaignClosure.cfg CampaignClosure.tla

awk '/^  CheckRevision = TRUE$/ { sub(/TRUE/, "FALSE"); changes++ } { print }
     END { if (changes != 1) exit 1 }' CampaignClosure.cfg > WithoutRevision.cfg
status=0
java -cp tla2tools.jar tlc2.TLC -workers 1 -config WithoutRevision.cfg CampaignClosure.tla > mutation.log 2>&1 || status=$?
if [ "$status" -ne 12 ] || ! grep -Fxq 'Error: Invariant RevisionBound is violated.' mutation.log; then
  grep '^' mutation.log >&2
  printf 'Expected the stale-revision counterexample, got TLC exit %s.\n' "$status" >&2
  exit 1
fi
printf '%s\n' 'Negative control passed: TLC rejected a stale revision.'
