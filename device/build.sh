#!/bin/sh
set -eu

studio=${DEVECO_HOME:-/Applications/DevEco-Studio.app/Contents}
export DEVECO_SDK_HOME=${DEVECO_SDK_HOME:-"$studio/sdk"}
export JAVA_HOME=${JAVA_HOME:-"$studio/jbr/Contents/Home"}
export PATH="$studio/tools/node/bin:$studio/tools/ohpm/bin:$PATH"
cd "$(dirname "$0")"
ohpm install --all
exec "$studio/tools/hvigor/bin/hvigorw" --mode module -p module=entry@default -p product=default -p buildMode=debug --no-daemon assembleHap
