#!/usr/bin/env bash
# Stage ONLY the public site assets for `wrangler pages deploy`.
# wrangler does not respect .gitignore, so deploying the repo root would
# upload node_modules and any local files (.env, config.json, server.py...).
# This allowlist makes leaks impossible by construction.
#
# Layout: the viewer app lives at /app/, the service home at /,
# docs at /docs/, the dashboard at /dashboard/.
set -euo pipefail
cd "$(dirname "$0")/.."

rm -rf .deploy-stage
mkdir -p .deploy-stage/functions/api .deploy-stage/app/vendor/trust \
   .deploy-stage/dashboard .deploy-stage/docs .deploy-stage/integrate \
   .deploy-stage/embed .deploy-stage/packages/core/src

cp dashboard/index.html dashboard/dashboard.js dashboard/dashboard.css .deploy-stage/dashboard/
cp docs-site/index.html docs-site/embed.html docs-site/terms.html docs-site/dpa.html docs-site/retention.html .deploy-stage/docs/
cp integrate/index.html integrate/integrate.js integrate/integrate.css .deploy-stage/integrate/
cp landing/index.html .deploy-stage/index.html
cp -R samples .deploy-stage/samples
cp theme.js landing/landing.js .deploy-stage/
cp site.css favicon.svg .deploy-stage/
cp _headers .deploy-stage/
cp llms.txt .deploy-stage/
cp embed/v1.js .deploy-stage/embed/v1.js
# styles.css is shared: the app loads it relatively at /app/styles.css,
# while the dashboard links it absolutely at /styles.css.
cp styles.css .deploy-stage/styles.css
cp styles.css .deploy-stage/app/styles.css
cp index.html script.js c2pa-compute.js content_credentials_logo.svg .deploy-stage/app/
cp theme.js favicon.svg .deploy-stage/app/
cp functions/_middleware.js .deploy-stage/functions/_middleware.js
cp functions/api/img.js .deploy-stage/functions/api/img.js
# img.js imports ../../packages/core/src/ssrf.js — the same relative path must
# resolve inside the staged tree (verified with `wrangler pages dev`).
cp packages/core/src/ssrf.js .deploy-stage/packages/core/src/ssrf.js
cp vendor/c2pa_bg.wasm .deploy-stage/app/vendor/c2pa_bg.wasm
cp trust/C2PA-TRUST-LIST.pem trust/C2PA-TSA-TRUST-LIST.pem trust/ITL-anchors.pem trust/store.cfg trust/meta.json \
   trust/conforming-products.json trust/softbinding-algorithms.json \
   .deploy-stage/app/vendor/trust/

echo "Staged $(find .deploy-stage -type f | wc -l | tr -d ' ') files in .deploy-stage/"
