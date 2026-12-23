#!/usr/bin/env bash
# Build and reload SpashtAI on EC2 (run from repo root after .env is configured).
#
# Typical production use:
#   ssh -i spashtai.pem ubuntu@13.219.136.19
#   cd /opt/spashtai && ./infra/ec2/deploy.sh
#
# Env:
#   SKIP_GIT_PULL=1     skip `git pull origin main`
#   SKIP_HEALTH_WAIT=1  skip waiting for /health after PM2 reload
#   CONFIGURE_WORKSPACE_RUNTIME=1 provision restricted runtime after migrations (maintenance required)
#   FORCE_MAINTENANCE=1 stop for pending migrations even if voice sessions look active
#
# Pending migrations run in a maintenance window (API, workers and voice agent
# stopped). Deploys without pending migrations reload processes as before.
#
# Safety: never git reset --hard, git clean, or prisma migrate reset.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "${ROOT}"

# Fail closed BEFORE restoring overlays, installing, migrating, publishing or reloading.
# Trust is provisioned outside this repository. No SKIP_* setting bypasses it.
: "${RELEASE_COMMIT:?Deployment blocked: provide the fully tested release commit}"
: "${RELEASE_REPORT:?Deployment blocked: provide its signed release-pass.json}"
TRUSTED_RELEASE_KEY=/opt/spashtai-release-gate/public-key.pem
[[ "${RELEASE_COMMIT}" =~ ^[a-f0-9]{40}$ ]] || { echo "Deployment blocked: full commit required" >&2; exit 1; }
[[ -r "${TRUSTED_RELEASE_KEY}" && -r "${RELEASE_REPORT}" ]] || { echo "Deployment blocked: missing trusted key or report" >&2; exit 1; }
if [[ "${SKIP_GIT_PULL:-}" != "1" ]]; then
  git fetch origin main
  [[ "$(git rev-parse origin/main)" == "${RELEASE_COMMIT}" ]] || { echo "Deployment blocked: main is not the tested release" >&2; exit 1; }
else
  [[ "$(git rev-parse HEAD)" == "${RELEASE_COMMIT}" ]] || { echo "Deployment blocked: checkout is not the tested release" >&2; exit 1; }
fi
# Serialize deployment changes; the lock does not change application files.
exec 9>"${ROOT}/.deploy-release.lock"
flock -n 9 || { echo "Deployment blocked: another release is in progress" >&2; exit 1; }
verify_release() {
  local changed
  while IFS= read -r changed; do
    case "${changed}" in
      ""|infra/livekit/livekit.yaml|infra/livekit/egress.yaml) ;;
      *) echo "Deployment blocked: untested source change ${changed}" >&2; return 1 ;;
    esac
  done < <(git diff --name-only; git diff --cached --name-only; git ls-files --others --exclude-standard)
  node "${ROOT}/tools/release-regression/verify.mjs" --report "${RELEASE_REPORT}" --key "${TRUSTED_RELEASE_KEY}" --commit "${RELEASE_COMMIT}" --root "${ROOT}"
  # External AWS/IAM policies can change after a signed local test run. Recheck the actual
  # instance role at each existing verification boundary, including immediately before publication.
  node "${ROOT}/tools/release-regression/production-role.mjs" --local --commit "${RELEASE_COMMIT}"
}
verify_release

PROD_FILES=(
  infra/livekit/livekit.yaml
  infra/livekit/egress.yaml
  infra/ec2/env/postgres.env
  apps/server/.env
)

# Tracked files with production secrets/keys. Local copies must win over GitHub.
PROD_TRACKED_OVERLAYS=(
  infra/livekit/livekit.yaml
  infra/livekit/egress.yaml
)

# Last-known production LiveKit yaml. Survives a killed deploy; gitignored.
OVERLAY_BACKUP="${ROOT}/.deploy-overlay-backup"

is_prod_overlay() {
  local path="$1"
  local overlay
  for overlay in "${PROD_TRACKED_OVERLAYS[@]}"; do
    if [[ "${path}" == "${overlay}" ]]; then
      return 0
    fi
  done
  return 1
}

load_env_val() {
  local file="$1" key="$2"
  [[ -f "${file}" ]] || return 0
  local line
  line="$(grep -E "^${key}=" "${file}" | tail -1 || true)"
  [[ -n "${line}" ]] || return 0
  printf '%s' "${line#*=}" | tr -d '\r' | sed -e 's/^["'\'']//' -e 's/["'\'']$//'
}

backup_overlays() {
  mkdir -p "${OVERLAY_BACKUP}"
  local f
  for f in "${PROD_TRACKED_OVERLAYS[@]}"; do
    if [[ -f "${ROOT}/${f}" ]]; then
      cp -p "${ROOT}/${f}" "${OVERLAY_BACKUP}/$(basename "${f}")"
    fi
  done
}

restore_overlays() {
  [[ -d "${OVERLAY_BACKUP}" ]] || return 0
  local f
  for f in "${PROD_TRACKED_OVERLAYS[@]}"; do
    local bak="${OVERLAY_BACKUP}/$(basename "${f}")"
    if [[ -f "${bak}" ]]; then
      cp -p "${bak}" "${ROOT}/${f}"
    fi
  done
}

recover_overlays_if_reset_to_git() {
  [[ -d "${OVERLAY_BACKUP}" ]] || return 0
  local f
  for f in "${PROD_TRACKED_OVERLAYS[@]}"; do
    if git diff --quiet -- "${f}"; then
      local bak="${OVERLAY_BACKUP}/$(basename "${f}")"
      if [[ -f "${bak}" ]]; then
        cp -p "${bak}" "${ROOT}/${f}"
      fi
    fi
  done
}

# Maintenance state for the EXIT trap. A failed migration keeps processes
# stopped (old code may be incompatible); any other failure after the stop
# restarts the newly built release so a late nginx/rsync error is not an outage.
PROCESSES_STOPPED=0
MIGRATION_FAILED=0
PROCESSES_RESTARTED=0

restart_after_maintenance() {
  pm2 restart infra/ec2/pm2/ecosystem.config.cjs --update-env && pm2 save
}

on_exit() {
  local status=$?
  restore_overlays
  if [[ "${PROCESSES_STOPPED}" -eq 1 && "${PROCESSES_RESTARTED}" -ne 1 && "${MIGRATION_FAILED}" -ne 1 ]]; then
    echo "Deploy failed after maintenance stop; restarting the built release." >&2
    restart_after_maintenance || echo "Restart failed; inspect pm2 status." >&2
  fi
  exit "${status}"
}

trap on_exit EXIT

echo "==> Preflight"
# Only restore from backup when the working copy currently matches Git (interrupted checkout --).
# Never overwrite a live production overlay with a stale backup.
recover_overlays_if_reset_to_git
if [[ "$(git rev-parse --abbrev-ref HEAD)" != "main" ]]; then
  echo "Refusing to deploy from branch $(git rev-parse --abbrev-ref HEAD); expected main." >&2
  exit 1
fi

dirty=0
while IFS= read -r path; do
  [[ -z "${path}" ]] && continue
  if ! is_prod_overlay "${path}"; then
    dirty=1
    echo "  unexpected change: ${path}" >&2
  fi
done < <(git diff --name-only ; git diff --cached --name-only)
if [[ "${dirty}" -ne 0 ]]; then
  echo "Working tree has unexpected local modifications. Inspect them before deploying; do not git reset --hard." >&2
  git status --short
  exit 1
fi

missing=0
for f in "${PROD_FILES[@]}"; do
  if [[ ! -f "${ROOT}/${f}" ]]; then
    echo "Missing production file: ${f}" >&2
    missing=1
  fi
done
if [[ ! -f "${ROOT}/apps/agent/.env" && ! -f "${ROOT}/apps/agent/.env.bak" ]]; then
  echo "Missing production file: apps/agent/.env (or .env.bak)" >&2
  missing=1
fi
if [[ "${missing}" -ne 0 ]]; then
  exit 1
fi

backup_overlays

if [[ "${SKIP_GIT_PULL:-}" != "1" ]]; then
  echo "==> git merge --ff-only ${RELEASE_COMMIT}"
  # Match HEAD for overlay files so pull cannot refuse or merge-over production keys.
  local_overlay=""
  for local_overlay in "${PROD_TRACKED_OVERLAYS[@]}"; do
    git checkout -- "${local_overlay}"
  done
  git merge --ff-only "${RELEASE_COMMIT}"
  git log -1 --oneline
  restore_overlays
fi

[[ "$(git rev-parse HEAD)" == "${RELEASE_COMMIT}" ]] || { echo "Deployment blocked: commit changed" >&2; exit 1; }
verify_release

echo "==> Python agent venv"
RESOLVE_PY="${ROOT}/infra/ec2/resolve-python.sh"
chmod +x "${RESOLVE_PY}"
AGENT_PY="$("${RESOLVE_PY}")"
VENV_DIR="${ROOT}/apps/agent/.venv"
if [[ ! -x "${VENV_DIR}/bin/python" ]]; then
  "${AGENT_PY}" -m venv "${VENV_DIR}"
fi
"${VENV_DIR}/bin/pip" install -r apps/agent/requirements.txt
"${VENV_DIR}/bin/python" apps/agent/verify_hush_plugin_wheel.py
echo "    Using ${VENV_DIR} ($("${VENV_DIR}/bin/python" --version))"

mkdir -p logs

echo "==> npm install"
npm ci

echo "==> Prisma"
cd apps/server
npm run prisma:generate
cd "${ROOT}"

echo "==> Build server + web"
export VITE_API_BASE_URL="${VITE_API_BASE_URL:-https://api.spasht.ai}"
if [[ -z "${VITE_GOOGLE_CLIENT_ID:-}" ]]; then
  VITE_GOOGLE_CLIENT_ID="$(load_env_val "${ROOT}/apps/server/.env" GOOGLE_CLIENT_ID)"
  export VITE_GOOGLE_CLIENT_ID
fi
if [[ -z "${VITE_CLARITY_PROJECT_ID:-}" ]]; then
  VITE_CLARITY_PROJECT_ID="$(load_env_val "${ROOT}/apps/server/.env" VITE_CLARITY_PROJECT_ID)"
  export VITE_CLARITY_PROJECT_ID
fi
if [[ -z "${VITE_CLARITY_DASHBOARD_URL:-}" ]]; then
  VITE_CLARITY_DASHBOARD_URL="$(load_env_val "${ROOT}/apps/server/.env" VITE_CLARITY_DASHBOARD_URL)"
  export VITE_CLARITY_DASHBOARD_URL
fi
echo "    VITE_API_BASE_URL=${VITE_API_BASE_URL}"
if [[ -z "${VITE_GOOGLE_CLIENT_ID:-}" ]]; then
  echo "Warning: VITE_GOOGLE_CLIENT_ID not set — Google Sign-In will fail until set." >&2
fi
if [[ -z "${VITE_CLARITY_PROJECT_ID:-}" ]]; then
  echo "Warning: VITE_CLARITY_PROJECT_ID not set — first-party page views remain available, but Clarity tracking is off." >&2
fi
npm run build

if [[ ! -f "${ROOT}/apps/web/dist/index.html" ]]; then
  echo "Frontend build did not produce apps/web/dist/index.html — refusing rsync --delete." >&2
  exit 1
fi

echo "==> Nginx vhosts"
sudo cp infra/ec2/nginx/cloudflare-real-ip.conf /etc/nginx/snippets/cloudflare-real-ip.conf
sudo cp infra/ec2/nginx/spasht.ai.conf infra/ec2/nginx/api.spasht.ai.conf /etc/nginx/sites-available/
sudo ln -sf /etc/nginx/sites-available/spasht.ai.conf /etc/nginx/sites-enabled/spasht.ai.conf
sudo ln -sf /etc/nginx/sites-available/api.spasht.ai.conf /etc/nginx/sites-enabled/api.spasht.ai.conf
# Needs sudo: /etc/letsencrypt/live is 0700 root, so an unprivileged test
# reports the cert missing and silently skips the vhost update.
if sudo test -f /etc/letsencrypt/live/livekit.spasht.ai/fullchain.pem; then
  sudo cp infra/ec2/nginx/livekit.spasht.ai.conf /etc/nginx/sites-available/livekit.spasht.ai.conf
  sudo ln -sf /etc/nginx/sites-available/livekit.spasht.ai.conf /etc/nginx/sites-enabled/livekit.spasht.ai.conf
else
  echo "Warning: livekit TLS cert missing — run ./infra/ec2/setup-livekit-tls.sh (Elevate WSS will fail until then)" >&2
fi
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx

# Runtime uses restricted credentials; DDL uses the separately configured migrator.
# Values are never printed or passed as command arguments.
MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL:-$(load_env_val "${ROOT}/.deploy-migration.env" MIGRATION_DATABASE_URL)}"
run_prisma_migration() {
  if [[ -n "${MIGRATION_DATABASE_URL}" ]]; then
    (cd apps/server && DATABASE_URL="${MIGRATION_DATABASE_URL}" npx prisma migrate "$@")
  else
    (cd apps/server && npx prisma migrate "$@")
  fi
}

echo "==> Migration status"
set +e
MIGRATION_STATUS="$(run_prisma_migration status 2>&1)"
set -e
if grep -q "Database schema is up to date" <<<"${MIGRATION_STATUS}"; then
  PENDING_MIGRATIONS=0
  echo "    No pending migrations; processes reload without maintenance."
elif grep -qE "not yet been applied" <<<"${MIGRATION_STATUS}" && ! grep -qiE "failed" <<<"${MIGRATION_STATUS}"; then
  PENDING_MIGRATIONS=1
  grep -A20 -E "not yet been applied" <<<"${MIGRATION_STATUS}" | sed 's/^/    /'
else
  echo "${MIGRATION_STATUS}" >&2
  echo "Could not determine a safe migration state. Nothing was stopped." >&2
  exit 1
fi

if [[ "${PENDING_MIGRATIONS}" -eq 1 && "${FORCE_MAINTENANCE:-}" != "1" ]]; then
  # Live segments stay open until Leave or Pause; a recent open segment means
  # a learner may be mid-conversation.
  ACTIVE_SEGMENTS="$(cd apps/server && MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL}" node -e '
    const { PrismaClient } = require("@prisma/client");
    // Runtime RLS hides organization rows; release safety must count every active segment.
    const p = new PrismaClient({ datasourceUrl: process.env.MIGRATION_DATABASE_URL || undefined });
    p.$queryRawUnsafe(`SELECT count(*)::int AS c FROM "SessionSegment" WHERE "endedAt" IS NULL AND "startedAt" > now() - interval \x273 hours\x27`)
      .then(r => { console.log(r[0].c); return p.$disconnect() })
      .catch(e => { console.error(e.message); process.exit(1) })
  ')"
  if [[ "${ACTIVE_SEGMENTS}" != "0" ]]; then
    echo "${ACTIVE_SEGMENTS} voice segment(s) started in the last 3 hours are still open." >&2
    echo "Wait for them to finish, or rerun with FORCE_MAINTENANCE=1." >&2
    exit 1
  fi
fi

if [[ "${PENDING_MIGRATIONS}" -eq 1 ]]; then
  echo "==> Migration maintenance: stop API, workers and voice agent"
  PROCESSES_STOPPED=1
  for app in spashtai-api spashtai-agent; do
    if pm2 describe "$app" >/dev/null 2>&1; then
      pm2 stop "$app"
    fi
  done
  if ! run_prisma_migration deploy; then
    MIGRATION_FAILED=1
    echo "Migration failed. API and agent remain stopped. Inspect and resolve the migration before restarting." >&2
    exit 1
  fi
fi

if [[ "${CONFIGURE_WORKSPACE_RUNTIME:-}" == "1" ]]; then
  if [[ "${PROCESSES_STOPPED}" -ne 1 ]]; then
    echo "Runtime credential transition requires migration maintenance; no configuration changed." >&2
    exit 1
  fi
  echo "==> Configure restricted workspace runtime"
  node apps/server/scripts/configure-workspace-runtime.mjs apps/server/.env --migration-env "${ROOT}/.deploy-migration.env" --apply
fi

[[ "$(git rev-parse HEAD)" == "${RELEASE_COMMIT}" ]] || { echo "Deployment blocked: commit changed" >&2; exit 1; }
verify_release

echo "==> Sync web dist to /var/www/spashtai"
# Build files can inherit a restrictive shell umask. Public assets must remain
# readable by nginx regardless of the deploy user's file-creation permissions.
sudo rsync -a --delete --chmod=D755,F644 apps/web/dist/ /var/www/spashtai/

echo "==> PM2 reload"
if [[ "${PROCESSES_STOPPED}" -eq 1 ]]; then
  restart_after_maintenance
  PROCESSES_RESTARTED=1
elif pm2 describe spashtai-api >/dev/null 2>&1; then
  pm2 reload infra/ec2/pm2/ecosystem.config.cjs
  pm2 save
else
  pm2 start infra/ec2/pm2/ecosystem.config.cjs
  pm2 save
fi

if [[ "${SKIP_HEALTH_WAIT:-}" != "1" ]]; then
  echo "==> Wait for API health"
  healthy=0
  for _ in $(seq 1 30); do
    if curl -sf http://127.0.0.1:4000/health >/dev/null; then
      healthy=1
      break
    fi
    sleep 1
  done
  if [[ "${healthy}" -ne 1 ]]; then
    echo "API did not become healthy on http://127.0.0.1:4000/health" >&2
    pm2 status
    exit 1
  fi
  curl -sS http://127.0.0.1:4000/health
  echo
fi

pm2 status
echo "Deploy complete."
