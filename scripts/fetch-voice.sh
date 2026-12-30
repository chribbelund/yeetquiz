#!/bin/sh
# Downloads the Supertonic 3 voice model (about 130 MB) used to read questions aloud.
# Usage: scripts/fetch-voice.sh [target folder]
set -eu

NAME=sherpa-onnx-supertonic-3-tts-int8-2026-05-11
URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/$NAME.tar.bz2"
SHA256=82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427
DEST=${1:-"$(dirname "$0")/../voice-model"}

if [ -f "$DEST/voice.bin" ]; then
  echo "Voice model already in $DEST"
  exit 0
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
echo "Downloading the voice model..."
curl -fL --retry 3 -o "$TMP/voice.tar.bz2" "$URL"
if command -v sha256sum > /dev/null; then SUM=$(sha256sum "$TMP/voice.tar.bz2"); else SUM=$(shasum -a 256 "$TMP/voice.tar.bz2"); fi
if [ "${SUM%% *}" != "$SHA256" ]; then
  echo "Checksum mismatch, not installing" >&2
  exit 1
fi
# voice.bin goes last: it marks a complete install.
mkdir -p "$DEST" "$TMP/model"
tar -xjf "$TMP/voice.tar.bz2" -C "$TMP/model" --strip-components=1
mv "$TMP/model/voice.bin" "$TMP/voice.bin"
mv "$TMP"/model/* "$DEST/"
mv "$TMP/voice.bin" "$DEST/voice.bin.part"
mv "$DEST/voice.bin.part" "$DEST/voice.bin"
echo "Voice model installed in $DEST"
