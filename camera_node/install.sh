#!/usr/bin/env bash
# SecurityLux camera_node installer.
#
# What it does (idempotent — safe to re-run for upgrades):
#   1. Sanity-checks: Linux + systemd
#   2. Installs apt deps from apt-requirements.txt
#   3. Adds the running user to the `video` group (for /dev/video0)
#   4. Creates a Python venv and installs requirements.txt
#   5. Bootstraps /etc/camera-node/config.yml from config.example.yml (only if absent)
#   6. Renders a systemd unit (camera-node.service) with this user + this path
#   7. systemctl daemon-reload + enable + restart
#   8. Verifies the service came up; prints next steps
#
# Usage (from the cloned repo on the camera Pi):
#     ./camera_node/install.sh
# It will re-exec itself under sudo if you didn't start it that way.

set -euo pipefail

#--- pre-flight ----------------------------------------------------------------

case "$(uname -s)" in
    Linux*) ;;
    *)
        echo "ERROR: this installer targets Linux (Raspberry Pi OS). Detected: $(uname -s)" >&2
        exit 1
        ;;
esac

if ! command -v systemctl >/dev/null 2>&1; then
    echo "ERROR: systemctl not found. This installer requires systemd." >&2
    echo "Run the publisher manually instead:" >&2
    echo "    cd \"$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)\" && .venv/bin/python -m camera_node" >&2
    exit 1
fi

# Self-elevate. Preserves the original user via $SUDO_USER.
if [[ $EUID -ne 0 ]]; then
    echo "==> Elevating with sudo..."
    exec sudo -E bash "$0" "$@"
fi

TARGET_USER="${SUDO_USER:-}"
if [[ -z "$TARGET_USER" || "$TARGET_USER" == "root" ]]; then
    echo "ERROR: must be invoked via sudo from a regular user account." >&2
    echo "Try: ./camera_node/install.sh   (don't sudo it directly as root)" >&2
    exit 1
fi
TARGET_GROUP=$(id -gn "$TARGET_USER")
TARGET_HOME=$(getent passwd "$TARGET_USER" | cut -d: -f6)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$SCRIPT_DIR"
VENV_DIR="$INSTALL_DIR/.venv"

if [[ ! -f "$INSTALL_DIR/requirements.txt" ]]; then
    echo "ERROR: $INSTALL_DIR doesn't look like a camera_node checkout (no requirements.txt)" >&2
    exit 1
fi

# Make sure the install dir is readable by the target user. If they cloned
# under their own home dir, this is automatic. If somebody put it under /opt
# owned by root, fix ownership of just the venv-relevant pieces.
if ! sudo -u "$TARGET_USER" test -r "$INSTALL_DIR/requirements.txt"; then
    echo "ERROR: $TARGET_USER cannot read $INSTALL_DIR/requirements.txt" >&2
    echo "       Re-clone the repo into a directory owned by $TARGET_USER, or chown it." >&2
    exit 1
fi

cat <<EOF
==============================================
 SecurityLux camera_node installer
----------------------------------------------
 Install dir:  $INSTALL_DIR
 Service user: $TARGET_USER ($TARGET_GROUP)
 Venv:         $VENV_DIR
==============================================

EOF

#--- 1. apt deps ---------------------------------------------------------------

APT_REQ="$INSTALL_DIR/apt-requirements.txt"
if [[ -f "$APT_REQ" ]]; then
    echo "==> Installing apt dependencies..."
    # shellcheck disable=SC2046
    APT_PACKAGES=$(grep -v '^[[:space:]]*#' "$APT_REQ" | grep -v '^[[:space:]]*$' | tr '\n' ' ')
    # libgl1 is optional insurance (see apt-requirements.txt): it drags in
    # Mesa + LLVM, by far the heaviest download in the set, and the headless
    # OpenCV wheel does not need it. Split it out and install it last,
    # best-effort, so a slow or failed libgl1 can never block the required
    # packages or fail the install.
    OPTIONAL_PACKAGES=""
    REQUIRED_PACKAGES=""
    for pkg in $APT_PACKAGES; do
        if [[ "$pkg" == "libgl1" ]]; then
            OPTIONAL_PACKAGES="$OPTIONAL_PACKAGES $pkg"
        else
            REQUIRED_PACKAGES="$REQUIRED_PACKAGES $pkg"
        fi
    done
    if [[ -n "$REQUIRED_PACKAGES" || -n "$OPTIONAL_PACKAGES" ]]; then
        # No -qq on purpose: on a Pi Zero this step can take a long while,
        # and silent apt looks identical to hung apt. Show the progress.
        apt-get update
    fi
    if [[ -n "$REQUIRED_PACKAGES" ]]; then
        # shellcheck disable=SC2086
        DEBIAN_FRONTEND=noninteractive apt-get install -y $REQUIRED_PACKAGES
    fi
    if [[ -n "$OPTIONAL_PACKAGES" ]]; then
        echo "==> Installing optional packages (best-effort):$OPTIONAL_PACKAGES"
        # shellcheck disable=SC2086
        DEBIAN_FRONTEND=noninteractive apt-get install -y $OPTIONAL_PACKAGES || \
            echo "    WARNING: optional package(s) did not install:$OPTIONAL_PACKAGES - continuing without them."
    fi
else
    echo "==> No apt-requirements.txt — skipping apt step."
fi

#--- 2. video group ------------------------------------------------------------

if id -nG "$TARGET_USER" | tr ' ' '\n' | grep -qx video; then
    echo "==> $TARGET_USER already in 'video' group."
else
    echo "==> Adding $TARGET_USER to 'video' group (for /dev/video0 access)..."
    usermod -aG video "$TARGET_USER"
    echo "    NOTE: $TARGET_USER may need to log out/in for the group change to take effect"
    echo "          in interactive shells. The systemd service picks it up immediately."
fi

#--- 3. python venv + pip deps -------------------------------------------------

if [[ ! -d "$VENV_DIR" ]]; then
    echo "==> Creating Python venv at $VENV_DIR..."
    sudo -u "$TARGET_USER" python3 -m venv "$VENV_DIR"
else
    echo "==> Reusing existing venv at $VENV_DIR."
fi

echo "==> Installing pip dependencies (slow on Pi Zero — give it a few minutes)..."
sudo -u "$TARGET_USER" "$VENV_DIR/bin/pip" install --upgrade pip --quiet
sudo -u "$TARGET_USER" "$VENV_DIR/bin/pip" install -r "$INSTALL_DIR/requirements.txt" --quiet

#--- 4. config bootstrap -------------------------------------------------------

SYSTEM_CONFIG_DIR=/etc/camera-node
SYSTEM_CONFIG_FILE="$SYSTEM_CONFIG_DIR/config.yml"
if [[ -f "$SYSTEM_CONFIG_FILE" ]]; then
    echo "==> Existing config at $SYSTEM_CONFIG_FILE — left untouched."
else
    echo "==> Bootstrapping $SYSTEM_CONFIG_FILE from config.example.yml..."
    mkdir -p "$SYSTEM_CONFIG_DIR"
    cp "$INSTALL_DIR/config.example.yml" "$SYSTEM_CONFIG_FILE"
    chmod 644 "$SYSTEM_CONFIG_FILE"
    echo "    If your hub isn't at ws://meer.local:5000, edit it:"
    echo "        sudoedit $SYSTEM_CONFIG_FILE"
fi

#--- 5. systemd unit -----------------------------------------------------------

SERVICE_FILE=/etc/systemd/system/camera-node.service
echo "==> Writing systemd unit to $SERVICE_FILE..."
cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=SecurityLux camera_node — WebSocket publisher to the SecurityLuxHub
Documentation=https://github.com/JaredLodwick/SecurityLux
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$TARGET_USER
Group=$TARGET_GROUP
WorkingDirectory=$INSTALL_DIR
ExecStart=$VENV_DIR/bin/python -m camera_node
Environment=CAMERA_NODE_CONFIG=$SYSTEM_CONFIG_FILE

# Restart=always, not on-failure: the hub's "restart camera" button works by
# asking the publisher to exit cleanly (code 0), and on-failure would leave it
# stopped. StartLimit* keeps a fundamentally broken install (webcam unplugged,
# bad config) from hot-looping forever.
Restart=always
RestartSec=3
StartLimitIntervalSec=60
StartLimitBurst=10

# Light hardening. Two deliberate exceptions:
#
#   ProtectHome is off so installs under the user's home dir keep working
#   (the venv may live in $TARGET_HOME).
#
#   NoNewPrivileges is off because it blocks sudo outright, which would break
#   the hub's remote-reboot command. The privilege granted is exactly two
#   commands via /etc/sudoers.d/securitylux-camera-node — see below.
NoNewPrivileges=false
PrivateTmp=true
ProtectSystem=full

# SPI access for the optional NeoPixel door light. Harmless when no strip is
# attached; without it the light silently fails to initialise.
SupplementaryGroups=spi gpio

StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

#--- 5b. sudoers rule for remote reboot ----------------------------------------
#
# The hub's "reboot camera" button needs the service to be able to reboot the
# Pi. Rather than blanket NOPASSWD, this grants exactly two commands and
# nothing else. `visudo -c` validates before install, because a malformed
# sudoers file can lock you out of sudo entirely.

SUDOERS_FILE=/etc/sudoers.d/securitylux-camera-node
echo "==> Installing scoped sudoers rule for remote reboot..."
SUDOERS_TMP="$(mktemp)"
cat > "$SUDOERS_TMP" <<EOF
# Installed by SecurityLux camera_node/install.sh
# Allows the camera node to reboot this Pi when the hub asks, and nothing else.
$TARGET_USER ALL=(root) NOPASSWD: /usr/bin/systemctl reboot
$TARGET_USER ALL=(root) NOPASSWD: /sbin/reboot
EOF
chmod 440 "$SUDOERS_TMP"
if visudo -c -f "$SUDOERS_TMP" >/dev/null 2>&1; then
    install -m 440 -o root -g root "$SUDOERS_TMP" "$SUDOERS_FILE"
    echo "    Installed $SUDOERS_FILE"
else
    echo "    WARNING: generated sudoers rule failed validation; skipping." >&2
    echo "             Remote reboot will not work. Remote restart still will." >&2
fi
rm -f "$SUDOERS_TMP"

#--- 5c. SPI for the optional door light ---------------------------------------

if [[ -e /dev/spidev0.0 ]]; then
    echo "==> SPI is enabled (/dev/spidev0.0 present) — the door light can be used."
else
    echo "==> NOTE: SPI is not enabled, so the NeoPixel door light won't work."
    echo "          Enable it with: sudo raspi-config > Interface Options > SPI"
    echo "          Then add 'core_freq_min=500' to /boot/firmware/config.txt so"
    echo "          CPU scaling can't drift the SPI clock and corrupt LED timing."
    echo "          Finally: pip install -r requirements-led.txt"
    echo "          (Skip all of this if you have no LED strip.)"
fi

#--- 6. enable + start ---------------------------------------------------------

echo "==> Reloading systemd and (re)starting camera-node.service..."
systemctl daemon-reload
systemctl enable -q camera-node
systemctl restart camera-node

#--- 7. verify -----------------------------------------------------------------

# Give the publisher a moment to either connect or fail.
sleep 3

echo
if systemctl is-active --quiet camera-node; then
    echo "[OK] camera-node.service is running."
    echo
    echo "Live status:"
    systemctl status camera-node --no-pager --lines=5 || true
    echo
    cat <<EOF
----------------------------------------------
 Useful commands
----------------------------------------------
 Live logs:        journalctl -fu camera-node
 Recent logs:      journalctl -u camera-node -n 100 --no-pager
 Service status:   systemctl status camera-node
 Restart:          sudo systemctl restart camera-node
 Stop / disable:   sudo systemctl disable --now camera-node
 Edit config:      sudoedit $SYSTEM_CONFIG_FILE   (then restart)
EOF
else
    echo "[FAIL] camera-node.service is not running. Recent logs:" >&2
    journalctl -u camera-node -n 50 --no-pager >&2
    exit 1
fi
