#!/usr/bin/env bash
# Analyse SonarQube locale : tests avec couverture, puis scanner Docker (sonar-scanner-cli figé).
# Serveur et jeton lus dans ~/.config/sonar/{host,token} (ou SONAR_HOST_URL / SONAR_TOKEN), jamais écrits dans le dépôt.
set -euo pipefail

cd "$(dirname "$0")/.."
SONAR_HOST_URL="${SONAR_HOST_URL:-$(cat "${HOME}/.config/sonar/host")}"
SONAR_TOKEN="${SONAR_TOKEN:-$(cat "${HOME}/.config/sonar/token")}"
export SONAR_HOST_URL SONAR_TOKEN

npm run test:coverage

docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e SONAR_HOST_URL -e SONAR_TOKEN \
  -e SONAR_USER_HOME=/usr/src/.scannerwork/home \
  -v "${PWD}:/usr/src" \
  sonarsource/sonar-scanner-cli:12.2.0.4256_8.1.0 \
  -Dsonar.scm.disabled=false -Dsonar.qualitygate.wait=true "$@"
