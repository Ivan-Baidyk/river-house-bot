#!/usr/bin/env bash
#
# Установка партнёрского бота ЖК River House (MAX) одной командой.
#
#   curl -fsSL https://raw.githubusercontent.com/Ivan-Baidyk/river-house-bot/main/install.sh | sudo bash
#
# или из клонированного репозитория:
#
#   sudo bash install.sh
#
# Скрипт идемпотентен: повторный запуск обновляет образы и сохраняет текущий .env.
# Неинтерактивный режим: задайте MAX_BOT_TOKEN, PUBLIC_URL, N8N_WEBHOOK_URL и NONINTERACTIVE=1.
#
set -euo pipefail

REPO_SLUG="${REPO_SLUG:-Ivan-Baidyk/river-house-bot}"
BRANCH="${BRANCH:-main}"
INSTALL_DIR="${INSTALL_DIR:-/opt/river-house-bot}"

CA_ROOT_URL="${CA_ROOT_URL:-https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt}"
CA_SUB_URL="${CA_SUB_URL:-https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt}"

# ---------------------------------------------------------------- оформление

if [ -t 1 ]; then
  B=$'\033[1m'; BLUE=$'\033[1;34m'; GREEN=$'\033[1;32m'; YELLOW=$'\033[1;33m'; RED=$'\033[1;31m'; N=$'\033[0m'
else
  B=''; BLUE=''; GREEN=''; YELLOW=''; RED=''; N=''
fi

say()  { printf '%s==>%s %s\n' "$BLUE" "$N" "$*"; }
ok()   { printf '%s ok %s %s\n' "$GREEN" "$N" "$*"; }
warn() { printf '%s  ! %s %s\n' "$YELLOW" "$N" "$*"; }
die()  { printf '%s err%s %s\n' "$RED" "$N" "$*" >&2; exit 1; }

# ---------------------------------------------------------------- утилиты

require_root() {
  [ "$(id -u)" -eq 0 ] || die "нужен root: sudo bash install.sh"
}

have() { command -v "$1" >/dev/null 2>&1; }

# Читаем ответы с терминала, даже если скрипт запущен через curl | bash.
if [ ! -t 0 ] && [ -r /dev/tty ]; then
  exec </dev/tty
fi

ask() {
  local prompt="$1" default="${2:-}" value=""
  if [ ! -t 0 ]; then
    printf '%s' "$default"
    return 0
  fi
  if [ -n "$default" ]; then
    read -r -p "${B}${prompt}${N} [${default}]: " value || true
  else
    read -r -p "${B}${prompt}${N}: " value || true
  fi
  printf '%s' "${value:-$default}"
}

ask_secret() {
  local prompt="$1" value=""
  if [ ! -t 0 ]; then
    printf '%s' ""
    return 0
  fi
  read -r -s -p "${B}${prompt}${N}: " value || true
  printf '\n' >&2
  printf '%s' "$value"
}

ask_yes_no() {
  local prompt="$1" default="${2:-y}" answer
  if [ ! -t 0 ]; then
    [ "$default" = "y" ]
    return
  fi
  read -r -p "${B}${prompt}${N} [$([ "$default" = y ] && echo 'Y/n' || echo 'y/N')]: " answer || true
  answer="${answer:-$default}"
  case "$answer" in [yYдД]*) return 0 ;; *) return 1 ;; esac
}

random_hex() {
  if have openssl; then
    openssl rand -hex "${1:-24}"
  else
    head -c "${1:-24}" /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

normalize_domain() {
  local d="$1"
  d="${d#http://}"; d="${d#https://}"; d="${d%%/*}"; d="${d%.}"
  printf '%s' "$d"
}

# ---------------------------------------------------------------- шаги

step_docker() {
  if have docker; then
    ok "Docker найден: $(docker --version | awk '{print $3}' | tr -d ',')"
  else
    warn "Docker не установлен"
    if ! ask_yes_no "Установить Docker автоматически (get.docker.com)?" y; then
      die "установите Docker вручную и запустите скрипт снова"
    fi
    curl -fsSL https://get.docker.com | sh
    systemctl enable --now docker >/dev/null 2>&1 || true
  fi

  if ! docker compose version >/dev/null 2>&1; then
    warn "Плагин docker compose не найден, пробую установить"
    apt-get update -qq && apt-get install -y docker-compose-plugin >/dev/null 2>&1 || true
  fi
  docker compose version >/dev/null 2>&1 || die "нужен Docker Compose v2 (docker compose version)"
  ok "Docker Compose: $(docker compose version --short 2>/dev/null || echo v2)"
}

step_sources() {
  local script_dir
  script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-/}" 2>/dev/null && pwd || true)"

  if [ -n "$script_dir" ] && [ -f "$script_dir/docker-compose.yml" ]; then
    cd "$script_dir"
    ok "Использую локальные файлы: $script_dir"
    return
  fi

  say "Скачиваю проект из GitHub (${REPO_SLUG}@${BRANCH}) в ${INSTALL_DIR}"
  mkdir -p "$INSTALL_DIR"
  cd "$INSTALL_DIR"
  curl -fsSL "https://codeload.github.com/${REPO_SLUG}/tar.gz/refs/heads/${BRANCH}" \
    | tar -xz --strip-components=1
  ok "Файлы проекта загружены"
}

step_questions() {
  # уже сохранённые значения используем как значения по умолчанию
  if [ -f .env ]; then
    set -a
    # shellcheck disable=SC1091
    . ./.env
    set +a
    say "Найден существующий .env — значения можно оставить прежними"
  fi

  MAX_BOT_TOKEN="${MAX_BOT_TOKEN:-}"
  PUBLIC_URL="${PUBLIC_URL:-}"
  N8N_WEBHOOK_URL="${N8N_WEBHOOK_URL:-}"
  TLS_MODE="${TLS_MODE:-caddy}"

  if [ "${NONINTERACTIVE:-0}" != "1" ]; then
    if [ -n "$MAX_BOT_TOKEN" ] && [ -t 0 ]; then
      if ! ask_yes_no "Оставить текущий токен бота?" y; then
        MAX_BOT_TOKEN=""
      fi
    fi
    if [ -z "$MAX_BOT_TOKEN" ]; then
      MAX_BOT_TOKEN="$(ask_secret "Токен бота MAX (business.max.ru → Чат-боты → ⋮ → Настройки)")"
    fi
    [ -n "$MAX_BOT_TOKEN" ] || die "токен бота обязателен"

    if [ -n "$PUBLIC_URL" ] && [ -t 0 ]; then
      if ! ask_yes_no "Оставить текущий домен ${PUBLIC_URL}?" y; then
        PUBLIC_URL=""
      fi
    fi
    if [ -z "$PUBLIC_URL" ]; then
      local domain
      domain="$(ask "Домен бота (например bot.example.ru; без http)")"
      [ -n "$domain" ] || die "домен обязателен: MAX присылает вебхук только на https://"
      PUBLIC_URL="https://$(normalize_domain "$domain")"
    fi

    if [ -z "$N8N_WEBHOOK_URL" ]; then
      N8N_WEBHOOK_URL="$(ask "Webhook URL n8n (Enter — пропустить)")"
    else
      local n8n_answer
      n8n_answer="$(ask "Webhook n8n (Enter — оставить ${N8N_WEBHOOK_URL}, минус — очистить)" "")"
      if [ "$n8n_answer" = "-" ]; then
        N8N_WEBHOOK_URL=""
      elif [ -n "$n8n_answer" ]; then
        N8N_WEBHOOK_URL="$n8n_answer"
      fi
    fi

    echo
    echo "Как бот будет опубликован?"
    echo "  1) Caddy: встроенный TLS на портах 80/443 (нужны свободные порты и публичный IP)"
    echo "  2) За существующим reverse proxy (бот слушает 127.0.0.1:8080)"
    local mode_choice
    mode_choice="$(ask "Выбор" "1")"
    case "$mode_choice" in
      2) TLS_MODE="proxy" ;;
      *) TLS_MODE="caddy" ;;
    esac
  fi

  [ -n "$MAX_BOT_TOKEN" ] || die "MAX_BOT_TOKEN не задан"
  [ -n "$PUBLIC_URL" ] || die "PUBLIC_URL не задан"

  DOMAIN="$(normalize_domain "$PUBLIC_URL")"
  PUBLIC_URL="https://${DOMAIN}"
  ACME_EMAIL="${ACME_EMAIL:-admin@${DOMAIN}}"

  if [ -z "$N8N_WEBHOOK_URL" ]; then
    warn "n8n не указан — события будут копиться в outbox и уйдут после настройки N8N_WEBHOOK_URL"
  fi
}

step_certs() {
  say "Устанавливаю корневые сертификаты РФ (Минцифры)"
  mkdir -p certs
  local root_pem="certs/russian_trusted_root_ca.pem"
  local sub_pem="certs/russian_trusted_sub_ca.pem"

  fetch_ca() {
    local url="$1" out="$2"
    curl -fsSL --retry 3 --connect-timeout 10 --max-time 60 "$url" -o "$out" 2>/dev/null || return 1
    grep -q 'BEGIN CERTIFICATE' "$out" 2>/dev/null || return 1
    if have openssl; then
      openssl x509 -in "$out" -noout >/dev/null 2>&1 || return 1
    fi
    return 0
  }

  if ! fetch_ca "$CA_ROOT_URL" "$root_pem"; then
    warn "не удалось скачать корневой сертификат с gu-st.ru"
    warn "скачайте вручную и положите в $(pwd)/certs/russian_trusted_root_ca.pem"
    warn "и $(pwd)/certs/russian_trusted_sub_ca.pem, затем запустите скрипт снова"
    die "сертификаты Минцифры обязательны для работы MAX API"
  fi
  fetch_ca "$CA_SUB_URL" "$sub_pem" || warn "суб-сертификат не скачан (обычно не критично)"

  { cat "$root_pem"; echo; } > certs/ca-bundle.pem
  if [ -f "$sub_pem" ]; then
    cat "$sub_pem" >> certs/ca-bundle.pem
    echo >> certs/ca-bundle.pem
  fi
  chmod 644 certs/*.pem
  ok "Сертификаты готовы: certs/ca-bundle.pem"
}

step_env() {
  local pg_pass admin_pass webhook_secret internal_token
  pg_pass="${POSTGRES_PASSWORD:-$(random_hex 16)}"
  admin_pass="${ADMIN_PASSWORD:-$(random_hex 8)}"
  webhook_secret="${MAX_WEBHOOK_SECRET:-$(random_hex 24)}"
  internal_token="${INTERNAL_TOKEN:-$(random_hex 24)}"

  local bind="127.0.0.1:8080"

  umask 077
  cat > .env <<EOF
# Сгенерировано install.sh $(date -u +%Y-%m-%dT%H:%M:%SZ)
MAX_BOT_TOKEN=${MAX_BOT_TOKEN}
PUBLIC_URL=${PUBLIC_URL}
MAX_WEBHOOK_SECRET=${webhook_secret}

POSTGRES_PASSWORD=${pg_pass}

N8N_WEBHOOK_URL=${N8N_WEBHOOK_URL}
N8N_TOKEN=${N8N_TOKEN:-}

ADMIN_USER=${ADMIN_USER:-admin}
ADMIN_PASSWORD=${admin_pass}
INTERNAL_TOKEN=${internal_token}

CRM_MODE=${CRM_MODE:-local}
AMO_BASE_URL=${AMO_BASE_URL:-}
AMO_TOKEN=${AMO_TOKEN:-}
AMO_FIXATION_PIPELINE_ID=${AMO_FIXATION_PIPELINE_ID:-}

MANAGER_MAX_URL=${MANAGER_MAX_URL:-https://max.ru}
MANAGER_PHONE=${MANAGER_PHONE:-}

BOT_BIND=${bind}
LOG_LEVEL=${LOG_LEVEL:-info}
FIXATION_DAYS=${FIXATION_DAYS:-45}
OP_TOUCH_DAYS=${OP_TOUCH_DAYS:-14}

DOMAIN=${DOMAIN}
ACME_EMAIL=${ACME_EMAIL}
TLS_MODE=${TLS_MODE}
EOF
  chmod 600 .env

  cat > .install-summary <<EOF
ADMIN_PASSWORD=${admin_pass}
INTERNAL_TOKEN=${internal_token}
TLS_MODE=${TLS_MODE}
DOMAIN=${DOMAIN}
EOF
  chmod 600 .install-summary
  ok ".env создан (права 600)"
}

step_up() {
  say "Собираю и запускаю контейнеры"
  if [ "$TLS_MODE" = "caddy" ]; then
    docker compose --profile tls up -d --build --remove-orphans
  else
    docker compose --profile tls down --remove-orphans >/dev/null 2>&1 || true
    docker compose up -d --build --remove-orphans
  fi
}

step_wait() {
  say "Жду готовности сервиса"
  local i
  for i in $(seq 1 60); do
    if docker compose exec -T bot node -e \
      "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
      >/dev/null 2>&1; then
      ok "Сервис отвечает"
      return 0
    fi
    sleep 2
  done
  docker compose logs --tail=40 --no-color bot || true
  die "сервис не поднялся за 120 секунд, смотрите логи выше"
}

step_subscribe() {
  say "Подписываю бота на вебхук MAX"
  if docker compose exec -T bot node src/cli.js subscribe; then
    ok "Вебхук подписан: ${PUBLIC_URL}/webhook/max"
  else
    warn "не удалось подписать вебхук автоматически"
    warn "проверьте, что ${PUBLIC_URL} открывается по HTTPS, и выполните:"
    warn "  cd $(pwd) && docker compose exec bot node src/cli.js subscribe"
  fi
}

step_finish() {
  local admin_pass
  admin_pass="$(grep '^ADMIN_PASSWORD=' .env | cut -d= -f2)"

  echo
  printf '%s┌────────────────────────────────────────────────────────────┐%s\n' "$GREEN" "$N"
  printf '%s│  Готово                                                     │%s\n' "$GREEN" "$N"
  printf '%s└────────────────────────────────────────────────────────────┘%s\n' "$GREEN" "$N"
  echo
  echo "  Бот:            ${PUBLIC_URL}"
  echo "  Вебхук:         ${PUBLIC_URL}/webhook/max"
  echo "  Healthcheck:    ${PUBLIC_URL}/healthz"
  echo "  Админ-API:      ${PUBLIC_URL}/admin/api/content (Basic: admin / ${admin_pass})"
  echo "  Каталог:        $(pwd)"
  echo "  Секреты:        $(pwd)/.env (chmod 600)"
  echo
  echo "  Логи:           docker compose logs -f bot"
  echo "  Статус:         docker compose ps"
  echo "  Обновление:     bash install.sh   (повторный запуск)"
  echo "  Стоп:           docker compose down"
  echo
  echo "  Дальше: откройте бота в MAX, нажмите «Начать» и пройдите анкету."
  echo "  Контакты менеджера и тексты разделов меняются через админ-API (docs/CONTENT.md)."
  echo
}

main() {
  require_root
  echo
  printf '%s  Партнёрский бот ЖК River House — установка%s\n' "$B" "$N"
  echo
  step_sources
  step_docker
  step_questions
  step_certs
  step_env
  step_up
  step_wait
  step_subscribe
  step_finish
}

main "$@"
