#!/bin/sh
# Vercel's "Ignored Build Step" for the API: exit 0 skips the build, 1 builds,
# anything else fails the deployment. Builds only when the API's files changed
# since the last deployment.
#
# Vercel's clone is shallow, so the last deployment's commit may not be in it
# (git diff then dies with "bad object"). Fetch it; if that fails, build.
base="${VERCEL_GIT_PREVIOUS_SHA:-HEAD^}"
if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  git fetch --quiet --depth=1 origin "$base" 2>/dev/null || { echo "Can't find $base to compare with: building."; exit 1; }
fi
if git diff --quiet "$base" HEAD -- src prisma api scripts/vercel-build.sh scripts/vercel-ignore.sh vercel.json package.json pnpm-lock.yaml pnpm-workspace.yaml; then
  echo "No API changes since $base: skipping the build."
  exit 0
fi
echo "API changed since $base: building."
exit 1
