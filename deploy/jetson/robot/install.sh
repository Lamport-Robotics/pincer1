#!/usr/bin/env bash
# Installs pincer-robot on a Jetson Orin Nano (JetPack 6.x, Ubuntu 22.04, Python 3.10).
# Idempotent: re-run after a `git pull`. Run from anywhere as a sudoer; it cds to the repo root.
#
# What it does
#   1. apt deps: venv, portaudio (sounddevice), espeak-ng (offline TTS), libs for OpenCV/insightface.
#   2. system user `pincer` (the daemon runs as its own user, `pincerd`), /opt/pincer1, /etc/pincer1,
#      /var/lib/pincer1.
#   3. this checkout as a local release under /opt/pincer1/releases, /opt/pincer1/current → it
#      (deploy/jetson/update; signed tarballs take the same path later).
#   4. shared venv /opt/pincer1/robot-venv with --system-site-packages so ROS2 Humble's rclpy and
#      JetPack's OpenCV are visible; releases install their robot package into it.
#   5. CUDA wheels from NVIDIA's Jetson index FIRST (torch, onnxruntime-gpu, ctranslate2) - these are
#      not on PyPI for aarch64/Tegra - then `pip install ".[jetson]"` which fills in the rest from PyPI.
#   6. /etc/pincer1/robot.env (kept if present), the systemd unit, enable + start.
#
# Env knobs
#   PINCER_JETSON_INDEX  wheel index for your JetPack (default: pypi.jetson-ai-lab.dev/jp6/cu126).
#                        Check https://pypi.jetson-ai-lab.dev for the one matching `cat /etc/nv_tegra_release`.
#   PINCER_SKIP_CUDA=1   skip step 5 (CPU-only install, e.g. to test the unit wiring first).
set -euo pipefail
cd "$(dirname "$0")/../../.." || exit 1
REPO="$(pwd)"
ROOT=/opt/pincer1
VENV=$ROOT/robot-venv
INDEX="${PINCER_JETSON_INDEX:-https://pypi.jetson-ai-lab.dev/jp6/cu126}"

if [ ! -f /etc/nv_tegra_release ] && [ -z "${PINCER_SKIP_CUDA:-}" ]; then
  echo "warning: this does not look like a Jetson (/etc/nv_tegra_release missing)." >&2
  echo "         set PINCER_SKIP_CUDA=1 for a CPU-only install, or use pip install -e '.[pi]' by hand." >&2
fi

# 1. apt
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends \
  python3-venv python3-dev python3-pip build-essential rsync \
  portaudio19-dev libsndfile1 espeak-ng alsa-utils \
  libgl1 libglib2.0-0 libgomp1 \
  v4l-utils

# 2. user + dirs (`pincer`; pincerd has its own user, see deploy/jetson/daemon/install.sh; harmless if it exists)
id -u pincer >/dev/null 2>&1 || sudo useradd --system --create-home --home-dir /var/lib/pincer1 pincer
for g in video audio dialout render i2c; do
  getent group "$g" >/dev/null && sudo usermod -aG "$g" pincer || true
done
# never the controller's group: that port is pincerd's alone
getent group pincer-consent >/dev/null && sudo gpasswd -d pincer pincer-consent >/dev/null 2>&1 || true
sudo mkdir -p "$ROOT/releases" /etc/pincer1 /var/lib/pincer1
sudo chown pincer:pincer /var/lib/pincer1
sudo chmod 750 /var/lib/pincer1

# 3. code: this checkout as a local release (pnpm/node for the daemon half come from daemon/install.sh;
#    PINCER_SKIP_DEPS keeps this script to the robot side)
PINCER_SKIP_DEPS=1 "$REPO/deploy/jetson/update/install-local.sh"
APP=$ROOT/current/robot

# 4. venv (system site: rclpy / sensor_msgs / geometry_msgs from ROS2 apt, cv2 from JetPack)
[ -x "$VENV/bin/python" ] || sudo python3 -m venv --system-site-packages "$VENV"
PIP="sudo $VENV/bin/pip"
$PIP install -q --upgrade pip wheel

# 5. CUDA wheels from NVIDIA's index, before the PyPI extras so pip does not pull CPU builds.
if [ -z "${PINCER_SKIP_CUDA:-}" ]; then
  echo "installing CUDA wheels from $INDEX"
  # torch for resemblyzer (CPU torch from PyPI would otherwise satisfy the dependency).
  # one index per step: a package name that exists on both indexes must not be resolvable from either
  $PIP install -q --no-deps --index-url "$INDEX" torch torchaudio
  # onnxruntime-gpu for insightface's CUDAExecutionProvider (PyPI has no Tegra build).
  $PIP install -q --no-deps --index-url "$INDEX" onnxruntime-gpu
  # CUDA ctranslate2 for faster-whisper float16 (PyPI's aarch64 wheel is CPU-only).
  $PIP install -q --no-deps --index-url "$INDEX" ctranslate2 || \
    echo "warning: no CUDA ctranslate2 on $INDEX; faster-whisper will run int8 on CPU" >&2
fi

# 6. the runtime pins first, hash-checked (robot/requirements.lock), then the package + the Jetson
#    extra (everything on PyPI; the extras' pins are exact in pyproject.toml, the big ML wheels have no
#    lock of their own because their CUDA builds come from NVIDIA's index)
(cd "$APP" && $PIP install -q --require-hashes -r requirements.lock && $PIP install -q ".[jetson]")

# config + unit
[ -f /etc/pincer1/robot.env ] || sudo install -m 600 -o pincer -g pincer "$REPO/deploy/jetson/robot/robot.env.example" /etc/pincer1/robot.env
sudo install -m 644 "$REPO/deploy/jetson/robot/pincer-robot.service" /etc/systemd/system/pincer-robot.service
sudo systemctl daemon-reload
sudo systemctl enable --now pincer-robot
systemctl --no-pager --lines=5 status pincer-robot || true

cat <<EOF

pincer-robot installed.
  config   /etc/pincer1/robot.env        (PINCER_DEVICE, PINCER_BRAIN, ELEVENLABS_*, topics)
  enrol    sudo -u pincer -H $VENV/bin/pincer-enroll   (writes /var/lib/pincer1/.pincer1/enrol.json)
  logs     journalctl -u pincer-robot -f
  check    sudo -u pincer -H $VENV/bin/python -c "from pincer_robot.config import Settings; print(Settings().compute_plan().describe())"
  update   sudo pincer-update pincer1-<version>.tar.gz   /   sudo pincer-rollback   (docs/SETUP.md §7)
Performance: sudo nvpmodel -m 0 && sudo jetson_clocks   (MAXN + pinned clocks; see robot/README.md)
EOF
