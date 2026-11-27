# ArduPilot SITL copters + the one MAVProxy relay the bridge needs (see scripts/sitl-up.sh
# for why it's one relay with N masters). ArduPilot only publishes x86_64 SITL builds, so
# on Apple Silicon this runs emulated — compose pins the platform. MAVProxy goes in
# without its GUI dependencies (OpenCV, VTK, matplotlib: ~1 GB); the relay needs none.
FROM python:3.12-slim-bookworm
ARG ARDUPILOT_CHANNEL=stable
RUN apt-get update && apt-get install -y --no-install-recommends curl procps libxml2 libxslt1.1 \
 && rm -rf /var/lib/apt/lists/* \
 && pip install --no-cache-dir pymavlink pyserial \
 && pip install --no-cache-dir --no-deps MAVProxy \
 && mkdir -p /sitl \
 && curl -fsSLo /sitl/arducopter https://firmware.ardupilot.org/Copter/${ARDUPILOT_CHANNEL}/SITL_x86_64_linux_gnu/arducopter \
 && chmod +x /sitl/arducopter \
 && curl -fsSLo /sitl/copter.parm https://raw.githubusercontent.com/ArduPilot/ardupilot/master/Tools/autotest/default_params/copter.parm
COPY docker/sitl-entrypoint.sh /sitl/entrypoint.sh
ENTRYPOINT ["/sitl/entrypoint.sh"]
