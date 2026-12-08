#!/usr/bin/env bash
# 把当前代码 + 本地数据同步到 deploy/ 目录（随后由 agents 调发布工具上线）
#
#   bash scripts/sync-deploy.sh
#
# 只同步运行必需的文件。.env 不进部署包：云端不跑 AI 生成，避免 key 上云。
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

rm -rf deploy
mkdir -p deploy
cp server.js bind-engine.js proto-hints.js proto-map.js package.json deploy/
cp -R public prompts data deploy/

echo "deploy/ 已同步："
du -sh deploy
echo ""
echo "下一步：发布（由 agent 调 workbuddy_sites_deploy），或先跑 pull-cloud-data.sh 把云端批注拉回来"
