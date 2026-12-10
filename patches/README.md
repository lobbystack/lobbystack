# Dependency patches

pnpm applies the patches listed under `patchedDependencies` in `pnpm-workspace.yaml`. The Dockerfiles and `.github/build/prepare-image-workspace.test.mjs` copy this directory before installing, so keep it even when it holds no patches.
