#!/usr/bin/env bash
# Helmsman installer for Oracle Linux 9 (native install: no containers).
# Installs: Node.js LTS, PostgreSQL 15, Nginx, systemd services (web + worker), firewalld rules, backups, health checks.
# Safe to run again: it upgrades the code and keeps your settings and database.
set -euo pipefail

usage() {
cat <<USAGE
Usage: sudo ./install.sh --domain services.example.com [options]

Required
  --domain NAME           Host name users will open, for example services.labs.local

Optional
  --no-tls                Serve plain HTTP (testing only)
  --cert FILE --key FILE  Use your own certificate. Without them a self-signed certificate is created.
  --admin-email EMAIL     Create the first platform administrator (password printed once)
  --admin-name "Name"     Display name for that administrator
  --timezone ZONE         Default Africa/Nairobi
  --demo                  Load demo data so you can try every screen (remove it later: node scripts/demo-data.js remove)
  --skip-tests            Do not run the integration tests before starting
  --with-clamav           Install ClamAV (from EPEL) and scan every uploaded and e-mailed file
  --offline-bundle FILE   node_modules.tar.gz built with scripts/make-offline-bundle.sh (no internet needed)
  --videos FILE           The user guide videos (service-operations-videos-<version>.tar.gz), shown under Help > Videos.
                          Found automatically when the file sits next to install.sh or in the folder above it.
USAGE
}

DOMAIN=""; TLS=1; CERT_IN=""; KEY_IN=""; ADMIN_EMAIL=""; ADMIN_NAME=""; TZONE="Africa/Nairobi"; DEMO=0; RUN_TESTS=1; BUNDLE=""; VIDEOS=""; CLAMAV=0
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2;;
    --no-tls) TLS=0; echo "WARNING: --no-tls serves the site over plain HTTP: passwords and sessions cross the network readable. Use it for testing only." >&2; shift;;
    --cert) CERT_IN="${2:-}"; shift 2;;
    --key) KEY_IN="${2:-}"; shift 2;;
    --admin-email) ADMIN_EMAIL="${2:-}"; shift 2;;
    --admin-name) ADMIN_NAME="${2:-}"; shift 2;;
    --timezone) TZONE="${2:-}"; shift 2;;
    --demo) DEMO=1; shift;;
    --skip-tests) RUN_TESTS=0; shift;;
    --with-clamav) CLAMAV=1; shift;;
    --offline-bundle) BUNDLE="${2:-}"; shift 2;;
    --videos) VIDEOS="${2:-}"; shift 2;;
    -h|--help) usage; exit 0;;
    *) echo "Unknown option: $1" >&2; usage; exit 1;;
  esac
done

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run as root (use sudo)."
[ -n "$DOMAIN" ] || { usage; die "--domain is required."; }
DOMAIN="$(echo "$DOMAIN" | tr 'A-Z' 'a-z')"
echo "$DOMAIN" | grep -Eq '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$' || die "Invalid domain: $DOMAIN"
if [ -n "$CERT_IN$KEY_IN" ]; then [ -r "$CERT_IN" ] && [ -r "$KEY_IN" ] || die "--cert and --key must both be readable files."; fi
if [ -n "$ADMIN_EMAIL" ]; then echo "$ADMIN_EMAIL" | grep -Eq '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' || die "Invalid --admin-email"; fi
[ -z "$BUNDLE" ] || [ -r "$BUNDLE" ] || die "Cannot read $BUNDLE"

HERE="$(cd "$(dirname "$0")" && pwd)"
# Work from a directory every service account can enter (otherwise runuser prints "could not change directory" when started from /root).
[ -z "$CERT_IN" ] || CERT_IN="$(readlink -f "$CERT_IN")"; [ -z "$KEY_IN" ] || KEY_IN="$(readlink -f "$KEY_IN")"; [ -z "$BUNDLE" ] || BUNDLE="$(readlink -f "$BUNDLE")"; [ -z "$VIDEOS" ] || VIDEOS="$(readlink -f "$VIDEOS")"
cd /
[ -f "$HERE/src/server.js" ] || die "Run this script from the unpacked itsm folder (src/server.js not found)."
[ -z "$BUNDLE" ] && [ -f "$HERE/node_modules.tar.gz" ] && BUNDLE="$HERE/node_modules.tar.gz"
if [ -z "$VIDEOS" ]; then VIDEOS="$(ls -1 "$HERE"/service-operations-videos-*.tar.gz "$HERE"/../service-operations-videos-*.tar.gz 2>/dev/null | sort -V | tail -1 || true)"; fi
[ -z "$VIDEOS" ] || [ -f "$VIDEOS" ] || die "The videos file $VIDEOS was not found."

. /etc/os-release
[ "${ID:-}" = "ol" ] || echo "WARNING: this is '${ID:-unknown}', not Oracle Linux. Continuing, but it is untested."
case "${VERSION_ID%%.*}" in 9) ;; *) echo "WARNING: written for Oracle Linux 9 (found ${VERSION_ID:-unknown}).";; esac

APP_USER=itsm
APP_DIR=/opt/itsm
CONF_DIR=/etc/itsm
ENV_FILE=$CONF_DIR/itsm.env
DATA_DIR=/var/lib/itsm
PKI_DIR=/etc/pki/itsm
PUBLIC_DIR=$APP_DIR/app/src/public

# ---------------------------------------------------------------- guard: existing PostgreSQL of another version
say "Checking for an existing PostgreSQL database"
if [ -f /var/lib/pgsql/data/PG_VERSION ]; then
  OLDV="$(cat /var/lib/pgsql/data/PG_VERSION)"
  if [ "$OLDV" != "15" ]; then
    die "An existing PostgreSQL $OLDV database was found in /var/lib/pgsql/data. This installer needs PostgreSQL 15 and will not touch your data. Upgrade it first (dnf install postgresql-upgrade; postgresql-setup --upgrade) or move it aside if disposable (mv /var/lib/pgsql/data /var/lib/pgsql/data.old), then re-run."
  fi
fi
if [ -f /etc/nginx/conf.d/itsm.conf ] || ! grep -rqs "server_name[[:space:]]\+$DOMAIN" /etc/nginx/conf.d/ 2>/dev/null; then :; else
  die "Another Nginx site already uses server_name $DOMAIN (see /etc/nginx/conf.d/). Use a different --domain or remove that site first."
fi

# ---------------------------------------------------------------- packages
say "Installing operating-system packages"
dnf -y install nginx rsync openssl curl policycoreutils-python-utils firewalld >/dev/null
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  dnf -y module reset nodejs >/dev/null 2>&1 || true
  dnf -y module enable nodejs:22 >/dev/null 2>&1 || dnf -y module enable nodejs:20 >/dev/null 2>&1 || die "No Node.js 20+ module is available in your dnf repositories."
  dnf -y install nodejs npm >/dev/null
fi
command -v npm >/dev/null || dnf -y install npm >/dev/null
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || die "Node.js 20 or newer is required (found $(node -v))."
dnf -y module reset postgresql >/dev/null 2>&1 || true
dnf -y module enable postgresql:15 >/dev/null 2>&1 || die "Could not enable the PostgreSQL 15 module. Check your dnf repositories."
dnf -y install postgresql-server >/dev/null
echo "Node $(node -v), PostgreSQL $(rpm -q --qf '%{VERSION}' postgresql-server), Nginx $(rpm -q --qf '%{VERSION}' nginx)"

# ---------------------------------------------------------------- PostgreSQL
say "Setting up PostgreSQL"
[ -f /var/lib/pgsql/data/PG_VERSION ] || postgresql-setup --initdb
systemctl enable --now postgresql
for i in $(seq 1 30); do runuser -u postgres -- psql -tAc 'select 1' >/dev/null 2>&1 && break; sleep 1; done
runuser -u postgres -- psql -tAc 'select 1' >/dev/null 2>&1 || die "PostgreSQL did not start. Run: journalctl -u postgresql"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --home-dir "$APP_DIR" --shell /sbin/nologin "$APP_USER"
# The database role has the same name as the system user: unix socket + peer authentication, so there is no database password.
runuser -u postgres -- psql -tAc "select 1 from pg_roles where rolname='$APP_USER'" | grep -q 1 || runuser -u postgres -- psql -c "create role $APP_USER login" >/dev/null
runuser -u postgres -- psql -tAc "select 1 from pg_database where datname='itsm'" | grep -q 1 || runuser -u postgres -- createdb -O "$APP_USER" -E UTF8 itsm

# ---------------------------------------------------------------- application code
say "Installing the application into $APP_DIR/app"
mkdir -p "$APP_DIR/app" "$CONF_DIR" "$DATA_DIR/storage" /var/backups/itsm
rsync -a --delete --exclude node_modules --exclude storage --exclude '*.tar.gz' "$HERE/src" "$HERE/migrations" "$HERE/scripts" "$HERE/test" "$HERE/package.json" "$APP_DIR/app/"
chown -R root:root "$APP_DIR"; chmod -R go-w "$APP_DIR"; chmod -R a+rX "$APP_DIR"

if [ -n "$BUNDLE" ]; then
  say "Installing Node packages from the offline bundle"
  rm -rf "$APP_DIR/app/node_modules"; tar xzf "$BUNDLE" -C "$APP_DIR/app"
else
  say "Installing Node packages from the npm registry"
  (cd "$APP_DIR/app" && npm install --omit=dev --no-audit --no-fund) \
    || die "npm could not download packages. On a server without internet, build node_modules.tar.gz with scripts/make-offline-bundle.sh on another machine, copy it next to install.sh and re-run."
fi
chown -R root:root "$APP_DIR/app/node_modules"; chmod -R go-w "$APP_DIR/app/node_modules"
for m in express ejs pg express-session connect-pg-simple multer nodemailer imapflow mailparser; do
  [ -d "$APP_DIR/app/node_modules/$m" ] || die "Node package '$m' is missing. Installation of dependencies did not complete."
done

# ---------------------------------------------------------------- configuration
say "Writing configuration"
if [ ! -f "$ENV_FILE" ]; then
  install -m 640 -o root -g "$APP_USER" "$HERE/deploy/itsm.env.example" "$ENV_FILE"
  sed -i "s|^SESSION_SECRET=.*|SESSION_SECRET=$(openssl rand -hex 32)|" "$ENV_FILE"
else
  echo "Keeping the existing $ENV_FILE (secret, SMTP and mailbox passwords are not overwritten)."
fi
# Values that contain spaces must be quoted (the file is read by bash and by systemd); repairs files written by an earlier 1.2.0 pre-release.
sed -i -E 's#^(MAIL_FROM|APP_NAME)=([^"].*[ ].*)$#\1="\2"#' "$ENV_FILE"
# 1.29.0: the product is now called Helmsman. A name that was never changed from the old default follows; a name you chose is kept.
sed -i -E 's#^APP_NAME="Service Operations \(Ops\)"$#APP_NAME="Helmsman"#; s#^MAIL_FROM="Service Operations \(Ops\) <#MAIL_FROM="Helmsman <#' "$ENV_FILE"
set_env() { if grep -q "^$1=" "$ENV_FILE"; then sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"; else echo "$1=$2" >> "$ENV_FILE"; fi; }
# A separate key for stored secrets (1.28.1): added once, never overwritten. To rotate it, move the old value to DATA_KEY_PREVIOUS and
# set a new DATA_KEY; the nightly maintenance re-encrypts everything, then DATA_KEY_PREVIOUS can be removed.
grep -q '^DATA_KEY=.\{32,\}' "$ENV_FILE" || set_env DATA_KEY "$(openssl rand -hex 32)"
SCHEME=$([ "$TLS" -eq 1 ] && echo https || echo http)
set_env BASE_URL "$SCHEME://$DOMAIN"
set_env APP_TIMEZONE "$TZONE"
set_env PGHOST /var/run/postgresql; set_env PGUSER "$APP_USER"; set_env PGDATABASE itsm
set_env STORAGE_DIR "$DATA_DIR/storage"
chown root:"$APP_USER" "$ENV_FILE"; chmod 640 "$ENV_FILE"
set_env VIDEO_DIR "$DATA_DIR/videos"; set_env FONT_DIR "$DATA_DIR/fonts"
mkdir -p "$DATA_DIR/storage" "$DATA_DIR/videos" "$DATA_DIR/fonts"; chown -R "$APP_USER":"$APP_USER" "$DATA_DIR"; chmod 750 "$DATA_DIR" "$DATA_DIR/storage"
if [ -n "$VIDEOS" ]; then
  # only the films themselves are taken from the archive (ops-guide-*.mp4), owned by root and readable by the service
  say "Installing the user guide videos from $(basename "$VIDEOS")"
  VTMP="$(mktemp -d)"
  tar xzf "$VIDEOS" -C "$VTMP" --no-same-owner --no-same-permissions --wildcards 'videos/ops-guide-*.mp4' || die "Could not read the videos from $VIDEOS."
  install -m 644 -o root -g "$APP_USER" "$VTMP"/videos/ops-guide-*.mp4 "$DATA_DIR/videos/"; rm -rf "$VTMP"
  chown root:"$APP_USER" "$DATA_DIR/videos"; chmod 755 "$DATA_DIR/videos"
  echo "$(ls -1 "$DATA_DIR/videos"/ops-guide-*.mp4 | wc -l) videos in $DATA_DIR/videos"
else
  echo "No videos file given: Help > Videos lists the videos as not installed (add them later with --videos FILE)."
fi

appnode() { # run a node script as the service user with the production environment
  runuser -u "$APP_USER" -- bash -c 'set -a; . '"$ENV_FILE"'; set +a; cd '"$APP_DIR"'/app; exec node "$@"' _ "$@"
}

# ---------------------------------------------------------------- tests, migrations
if [ "$RUN_TESTS" -eq 1 ]; then
  say "Running the tests (a temporary database is created and dropped; your data is not touched)"
  runuser -u postgres -- dropdb --if-exists itsm_test >/dev/null 2>&1 || true
  runuser -u postgres -- createdb -O "$APP_USER" -E UTF8 itsm_test
  if ! runuser -u "$APP_USER" -- bash -c "set -a; . $ENV_FILE; set +a; export PGDATABASE=itsm_test SESSION_SECRET=test-secret-test-secret-test-secret-1234 BASE_URL=http://localhost STORAGE_DIR=/tmp/itsm-test-storage; cd $APP_DIR/app && node --test test/unit/*.test.js test/integration/*.test.js"; then
    runuser -u postgres -- dropdb --if-exists itsm_test >/dev/null 2>&1 || true
    die "Tests failed. Nothing was started. Fix the problem shown above, or re-run with --skip-tests to override."
  fi
  runuser -u postgres -- dropdb --if-exists itsm_test >/dev/null 2>&1 || true
  rm -rf /tmp/itsm-test-storage
fi
say "Creating or updating database tables"
# Two database accounts (1.28.1): itsm_owner owns the tables and runs the migrations (it cannot sign in); the application's account only
# reads and writes rows, and can only add to the audit log, so a compromised application cannot rewrite history or drop the guards.
# Done here, after the tests, and in one go with the grants (1.28.3): handing the tables over without the grants would lock the
# running application out of its own data.
runuser -u postgres -- psql -tAc "select 1 from pg_roles where rolname='itsm_owner'" | grep -q 1 || runuser -u postgres -- psql -c "create role itsm_owner nologin" >/dev/null
runuser -u postgres -- psql -d itsm -v ON_ERROR_STOP=1 -c "reassign owned by $APP_USER to itsm_owner" >/dev/null || die "Could not hand the tables to itsm_owner."
runuser -u postgres -- psql -d itsm -v ON_ERROR_STOP=1 -c "revoke create on schema public from public" >/dev/null || true
# as the schema owner (through the postgres account); then the application's account gets data rights only
if ! runuser -u postgres -- env PGHOST=/var/run/postgresql PGUSER=postgres PGDATABASE=itsm MIGRATE_ROLE=itsm_owner MIGRATE_APP_ROLE="$APP_USER" \
  node "$APP_DIR/app/scripts/migrate.js"; then
  # never leave the application without rights to its tables: give them back as they were, then stop
  runuser -u postgres -- psql -d itsm -c "reassign owned by itsm_owner to $APP_USER" >/dev/null 2>&1 || true
  die "The database migration failed (see above). The tables were handed back to $APP_USER, so the running version keeps working."
fi


# ---------------------------------------------------------------- TLS, nginx, SELinux, firewall
if [ "$TLS" -eq 1 ]; then
  mkdir -p "$PKI_DIR"; chmod 755 "$PKI_DIR"
  if [ -n "$CERT_IN" ]; then
    say "Installing your certificate"
    install -m 644 "$CERT_IN" "$PKI_DIR/fullchain.pem"; install -m 640 -o root -g nginx "$KEY_IN" "$PKI_DIR/privkey.pem"
  elif [ ! -f "$PKI_DIR/fullchain.pem" ]; then
    say "Creating a self-signed certificate for $DOMAIN (browsers will warn; replace it with a real one later)"
    openssl req -x509 -newkey rsa:3072 -sha256 -days 825 -nodes -keyout "$PKI_DIR/privkey.pem" -out "$PKI_DIR/fullchain.pem" \
      -subj "/CN=$DOMAIN" -addext "subjectAltName=DNS:$DOMAIN" 2>/dev/null
    chmod 644 "$PKI_DIR/fullchain.pem"; chown root:nginx "$PKI_DIR/privkey.pem"; chmod 640 "$PKI_DIR/privkey.pem"
  fi
fi

say "Configuring Nginx"
install -m 644 "$HERE/deploy/itsm-proxy.inc" /etc/nginx/itsm-proxy.inc
if [ "$TLS" -eq 1 ]; then ON=keep; OFF=drop; else ON=drop; OFF=keep; fi
sed -e "s|@@DOMAIN@@|$DOMAIN|g" -e "s|@@CERT@@|$PKI_DIR/fullchain.pem|g" -e "s|@@KEY@@|$PKI_DIR/privkey.pem|g" "$HERE/deploy/nginx-itsm.conf.template" \
  | awk -v on="$ON" -v off="$OFF" '
      /@@TLS_ON@@/  { if (on  == "drop") next; sub(/@@TLS_ON@@/,  "") }
      /@@TLS_OFF@@/ { if (off == "drop") next; sub(/@@TLS_OFF@@/, "") }
      { print }' > /etc/nginx/conf.d/itsm.conf
chmod 644 /etc/nginx/conf.d/itsm.conf
nginx -t

if command -v getenforce >/dev/null && [ "$(getenforce)" != "Disabled" ]; then
  say "Configuring SELinux (staying in enforcing mode)"
  # nginx may connect to the application's port only (1.28.1), not to any address: label port 3000 as a web port.
  # 1.28.4: on Oracle Linux / RHEL 9 the base policy already gives 3000-3001 to ntop_port_t, and that range wins over a local label,
  # so labelling alone left nginx locked out (502). Only rely on the label when no other type claims the port; otherwise allow
  # nginx's network connections (the setting used before 1.28.1). The check after start-up below catches anything else.
  semanage port -a -t http_port_t -p tcp 3000 2>/dev/null || semanage port -m -t http_port_t -p tcp 3000 2>/dev/null || true
  if semanage port -l | awk '$1 != "http_port_t"' | grep -qE '(^|[ ,])3000([,-]|$)'; then
    echo "Port 3000 is also claimed by another SELinux type (for example ntop_port_t); allowing nginx network connections."
    setsebool -P httpd_can_network_connect 1
  elif semanage port -l | awk '$1 == "http_port_t"' | grep -qE '(^|[ ,])3000(,|$)'; then
    setsebool -P httpd_can_network_connect 0
  else
    echo "WARNING: could not label port 3000 for nginx; allowing nginx network connections instead."
    setsebool -P httpd_can_network_connect 1
  fi
  semanage fcontext -a -t httpd_sys_content_t "$PUBLIC_DIR(/.*)?" 2>/dev/null || semanage fcontext -m -t httpd_sys_content_t "$PUBLIC_DIR(/.*)?"
  restorecon -R "$PUBLIC_DIR"
  [ "$TLS" -eq 1 ] && restorecon -R "$PKI_DIR"
fi

if systemctl is-active --quiet firewalld || systemctl enable --now firewalld >/dev/null 2>&1; then
  say "Opening ports 80 and 443"
  firewall-cmd --permanent --add-service=http >/dev/null; firewall-cmd --permanent --add-service=https >/dev/null; firewall-cmd --reload >/dev/null
fi

# ---------------------------------------------------------------- virus scanning (optional, 1.28.1)
if [ "$CLAMAV" -eq 1 ]; then
  say "Installing ClamAV: uploaded and e-mailed files are scanned before they are kept"
  dnf -y install oracle-epel-release-el9 >/dev/null 2>&1 || dnf -y install epel-release >/dev/null 2>&1 || true
  dnf -y install clamav clamd clamav-update >/dev/null || die "Could not install ClamAV (it comes from the EPEL repository)."
  sed -i 's/^Example/#Example/' /etc/freshclam.conf /etc/clamd.d/scan.conf
  grep -q '^LocalSocket ' /etc/clamd.d/scan.conf || echo 'LocalSocket /run/clamd.scan/clamd.sock' >> /etc/clamd.d/scan.conf
  grep -q '^LocalSocketGroup ' /etc/clamd.d/scan.conf || echo 'LocalSocketGroup virusgroup' >> /etc/clamd.d/scan.conf
  grep -q '^LocalSocketMode ' /etc/clamd.d/scan.conf || echo 'LocalSocketMode 660' >> /etc/clamd.d/scan.conf
  getent group virusgroup >/dev/null && usermod -aG virusgroup "$APP_USER"
  command -v setsebool >/dev/null && setsebool -P antivirus_can_scan_system 1 || true
  freshclam >/dev/null 2>&1 || echo "WARNING: the first virus database download failed; clamav-freshclam will retry."
  systemctl enable --now clamav-freshclam >/dev/null 2>&1 || true
  systemctl enable --now clamd@scan || die "ClamAV did not start. Run: journalctl -u clamd@scan"
  # --fdpass: the application hands the open file to the scanner, so ClamAV needs no access to the storage folder
  if grep -q '^AV_COMMAND=' "$ENV_FILE"; then sed -i 's|^AV_COMMAND=.*|AV_COMMAND="clamdscan --no-summary --fdpass"|' "$ENV_FILE"; else echo 'AV_COMMAND="clamdscan --no-summary --fdpass"' >> "$ENV_FILE"; fi
fi

# ---------------------------------------------------------------- services
say "Installing systemd services, backup and health check"
for u in itsm-web.service itsm-worker.service itsm-backup.service itsm-backup.timer itsm-healthcheck.service itsm-healthcheck.timer itsm-restore-test.service itsm-restore-test.timer; do
  install -m 644 "$HERE/deploy/$u" "/etc/systemd/system/$u"
done
install -m 755 "$HERE/deploy/itsm-backup.sh" /usr/local/sbin/itsm-backup
install -m 755 "$HERE/deploy/itsm-healthcheck.sh" /usr/local/sbin/itsm-healthcheck
install -m 755 "$HERE/deploy/itsm-restore-test.sh" /usr/local/sbin/itsm-restore-test
# Backups are encrypted with a passphrase kept in /etc/itsm/backup.pass. It is created once (never replaced) and shown at the end.
NEW_BACKUP_PASS=""
if [ ! -s "$CONF_DIR/backup.pass" ]; then
  umask 077; openssl rand -base64 33 > "$CONF_DIR/backup.pass"; umask 022
  chown root:root "$CONF_DIR/backup.pass"; chmod 600 "$CONF_DIR/backup.pass"
  NEW_BACKUP_PASS="$(cat "$CONF_DIR/backup.pass")"
fi
[ -f "$CONF_DIR/backup.conf" ] || { printf '%s\n' '# Optional settings for the daily backup (/usr/local/sbin/itsm-backup). Uncomment to use.' '#KEEP_DAYS=14' '# Copy every backup off this server: user@host:/path (rsync over ssh, key login) or a folder such as a mounted network share.' '#BACKUP_COPY_TO=backup@files.example.com:/srv/backups/itsm' > "$CONF_DIR/backup.conf"; chown root:root "$CONF_DIR/backup.conf"; chmod 600 "$CONF_DIR/backup.conf"; }
chmod 700 /var/backups/itsm
systemctl daemon-reload
systemctl enable itsm-web.service itsm-worker.service nginx.service >/dev/null 2>&1
systemctl enable --now itsm-backup.timer itsm-healthcheck.timer itsm-restore-test.timer >/dev/null 2>&1
systemctl restart itsm-web.service
systemctl restart itsm-worker.service
systemctl restart nginx.service

say "Waiting for the application"
ok=0
for i in $(seq 1 30); do curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1 && { ok=1; break; }; sleep 1; done
if [ "$ok" -ne 1 ]; then journalctl -u itsm-web -n 40 --no-pager; die "The web application did not start. See the log above."; fi
sleep 2; systemctl is-active --quiet itsm-worker || { journalctl -u itsm-worker -n 30 --no-pager; die "The worker did not start."; }

# 1.28.4: check the way a browser comes in, through nginx. The application answering on its own port is not enough: in 1.28.1-1.28.3
# SELinux could still stop nginx reaching it, and every page showed "502 Bad Gateway".
NGX_PORT=$([ "$TLS" -eq 1 ] && echo 443 || echo 80)
via_nginx() { curl -sk -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:$NGX_PORT:127.0.0.1" "$SCHEME://$DOMAIN/healthz"; }
code="$(via_nginx)"
if [ "$code" != "200" ] && command -v getenforce >/dev/null && [ "$(getenforce)" = "Enforcing" ] \
   && tail -n 20 /var/log/nginx/error.log 2>/dev/null | grep -q '3000 failed (13: Permission denied)'; then
  echo "SELinux stopped nginx reaching the application; allowing nginx network connections."
  setsebool -P httpd_can_network_connect 1
  sleep 1; code="$(via_nginx)"
fi
if [ "$code" != "200" ]; then
  tail -n 15 /var/log/nginx/error.log 2>/dev/null
  die "The application runs, but nginx cannot reach it (answer $code through nginx). See the nginx log above."
fi
echo "Reachable through nginx."

# ---------------------------------------------------------------- first administrator / demo data
SUMMARY=""
if [ -n "$ADMIN_EMAIL" ]; then
  OUT="$(appnode scripts/create-admin.js --email "$ADMIN_EMAIL" --name "${ADMIN_NAME:-Administrator}" --role platform_admin)"
  SUMMARY+=$'\n'"$OUT"$'\n'"Sign in at $SCHEME://$DOMAIN/ . Two-step verification is required for this role: you will be asked to set it up at first sign-in."
fi
if [ "$DEMO" -eq 1 ]; then SUMMARY+=$'\n'"$(appnode scripts/seed-demo.js)"; fi

say "Taking a first backup and testing that it can be restored"
if /usr/local/sbin/itsm-backup >/dev/null 2>&1 && /usr/local/sbin/itsm-restore-test >/dev/null 2>&1; then
  BACKUP_NOTE="A first backup was taken and restored into a scratch database: backups work."
else
  BACKUP_NOTE="The first backup or its restore test did not complete. Run  itsm-backup  then  itsm-restore-test  as root and read the messages (journalctl -t itsm-backup)."
fi
PASSNOTE=""
if [ -n "$NEW_BACKUP_PASS" ]; then
  PASSNOTE=$'\n'"BACKUP PASSPHRASE (shown once): $NEW_BACKUP_PASS"$'\n'"Backups are encrypted with it. Save it in your password vault NOW: if this server is lost, the backups cannot be opened without it."$'\n'
fi

cat <<DONE

Helmsman is installed and running at $SCHEME://$DOMAIN/
$SUMMARY
$PASSNOTE
$BACKUP_NOTE

Next steps
  1. DNS: point $DOMAIN at this server's IP address.
  2. If you did not use --admin-email:  sudo runuser -u $APP_USER -- bash -c 'set -a; . $ENV_FILE; set +a; cd $APP_DIR/app; node scripts/create-admin.js --email you@example.com --name "Your Name"'
  3. E-mail: edit $ENV_FILE (SMTP_*, MAILBOX_*_PASSWORD) then: systemctl restart itsm-web itsm-worker
     and configure the two shared mailboxes on the E-mail page.
  4. SLA targets are placeholders: replace them with your contract values on the SLA page.
  5. Logs: journalctl -u itsm-web -f   journalctl -u itsm-worker -f      Backups: /var/backups/itsm (daily, encrypted; restore test monthly)
  6. Copy backups off this server: set BACKUP_COPY_TO in $CONF_DIR/backup.conf (see README, "Backup and restore").
DONE
