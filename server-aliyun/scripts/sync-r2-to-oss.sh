#!/usr/bin/env bash
# Sync Cloudflare R2 buckets (PHOTOS and COMICS) to Aliyun OSS using rclone.
#
# Prerequisites:
#   1. Install rclone on the Aliyun VPS: https://rclone.org/install/
#   2. Configure two S3 remotes in rclone (`rclone config`):
#        - `r2`:  Cloudflare R2 S3 endpoint (https://<ACCOUNT_ID>.r2.cloudflarestorage.com)
#        - `oss`: Aliyun OSS S3-compatible endpoint (prefer internal endpoint on same-region VPS,
#                 e.g. https://oss-cn-hangzhou-internal.aliyuncs.com)
#   3. Run:
#        OSS_BUCKET=your-oss-bucket ./scripts/sync-r2-to-oss.sh
#      Add --dry-run to preview without copying:
#        OSS_BUCKET=your-oss-bucket ./scripts/sync-r2-to-oss.sh --dry-run

set -euo pipefail

R2_REMOTE="${R2_REMOTE:-r2}"
OSS_REMOTE="${OSS_REMOTE:-oss}"
R2_PHOTOS_BUCKET="${R2_PHOTOS_BUCKET:-lookme-dev-photos}"
R2_COMICS_BUCKET="${R2_COMICS_BUCKET:-lookme-dev-comics}"
OSS_PHOTOS_DEST="${OSS_PHOTOS_DEST:-${OSS_BUCKET:?Set OSS_BUCKET or OSS_PHOTOS_DEST}/photos}"
OSS_COMICS_DEST="${OSS_COMICS_DEST:-${OSS_BUCKET:?Set OSS_BUCKET or OSS_COMICS_DEST}/comics}"

EXTRA_ARGS=("$@")

echo "[sync] Copying R2 ${R2_PHOTOS_BUCKET} -> OSS ${OSS_PHOTOS_DEST}"
rclone copy "${R2_REMOTE}:${R2_PHOTOS_BUCKET}" "${OSS_REMOTE}:${OSS_PHOTOS_DEST}" \
  --metadata \
  --transfers 8 \
  --checkers 16 \
  --progress \
  "${EXTRA_ARGS[@]}"

echo "[sync] Copying R2 ${R2_COMICS_BUCKET} -> OSS ${OSS_COMICS_DEST}"
rclone copy "${R2_REMOTE}:${R2_COMICS_BUCKET}" "${OSS_REMOTE}:${OSS_COMICS_DEST}" \
  --metadata \
  --transfers 8 \
  --checkers 16 \
  --progress \
  "${EXTRA_ARGS[@]}"

echo "[sync] Done. Verify object counts with 'rclone size'."
